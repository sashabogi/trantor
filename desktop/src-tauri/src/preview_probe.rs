// #14755: a preview chip outlives its server unless something asks whether the origin still answers.
// The webview CSP blocks fetch to arbitrary dev ports, so the probe is a TCP connect done here, and only
// to loopback: the chip names a server on this Mac, and the command must not become a port scanner.
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;

const CONNECT_TIMEOUT: Duration = Duration::from_millis(750);

fn bare(host: &str) -> String {
    host.trim().trim_start_matches('[').trim_end_matches(']').trim_end_matches('.').to_ascii_lowercase()
}

/// Whether a host is a name or address for this Mac only. Names are resolved before any connect.
pub(crate) fn loopback_host(host: &str) -> bool {
    let host = bare(host);
    host == "localhost" || host.ends_with(".localhost")
        || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_unspecified() || ip.to_canonical().is_loopback())
}

/// #17679: a *.localhost name is used only when every address it resolves to is loopback. A name
/// that doesn't resolve has no addresses, so it never answers.
pub(crate) fn loopback_addrs(host: &str, port: u16) -> Option<Vec<SocketAddr>> {
    let host = bare(host);
    if !loopback_host(&host) { return None; }
    if let Ok(ip) = host.parse::<IpAddr>() {
        if !ip.is_unspecified() { return Some(vec![SocketAddr::new(ip.to_canonical(), port)]); }
    } else if host != "localhost" {
        let found: Vec<SocketAddr> = (host.as_str(), port).to_socket_addrs().map(Iterator::collect).unwrap_or_default();
        return found.iter().all(|addr| addr.ip().to_canonical().is_loopback()).then_some(found);
    }
    Some(vec![SocketAddr::from(([127, 0, 0, 1], port)), SocketAddr::from(([0u16, 0, 0, 0, 0, 0, 0, 1], port))])
}

pub(crate) fn plain_host(host: &str) -> bool {
    matches!(bare(host).as_str(), "localhost" | "127.0.0.1" | "::1" | "0.0.0.0" | "::")
}

/// Whether a page's address is on the server at `url`. "localhost" is every loopback address, but
/// 127.0.0.1 and ::1 can be two programs on one port (#17679).
pub(crate) fn served_by(page: &str, url: &str) -> bool {
    let host = |raw: &str| tauri::Url::parse(raw).ok().and_then(|u| u.host_str().map(bare)).unwrap_or_default();
    let (page_host, url_host) = (host(page), host(url));
    server_key(page).is_some_and(|key| server_key(url) == Some(key)) && (url_host == "localhost" || page_host == url_host)
}

/// The front page of an address. Trantor opens and captures only this on its own, never an announced
/// path or query, which may be a one-time link (#17679).
pub(crate) fn front_page(url: &str) -> Option<String> {
    tauri::Url::parse(url).ok()?.join("/").ok().map(String::from)
}

/// One key per server: the usual names for loopback share a port, any other host is its own.
pub(crate) fn server_key(url: &str) -> Option<String> {
    let url = tauri::Url::parse(url).ok()?;
    let (host, port) = (bare(url.host_str()?), url.port_or_known_default()?);
    Some(if plain_host(&host) { format!(":{port}") } else { format!("{host}:{port}") })
}

pub(crate) fn any_answers(addrs: &[SocketAddr]) -> bool {
    addrs.iter().any(|addr| TcpStream::connect_timeout(addr, CONNECT_TIMEOUT).is_ok())
}

fn origin_answers(host: &str, port: u16) -> Result<bool, String> {
    let addrs = loopback_addrs(host, port).ok_or_else(|| format!("{host} is not a loopback host"))?;
    Ok(any_answers(&addrs))
}

/// False only for a page on this Mac whose port nobody answers.
pub(crate) fn url_answers(url: &str) -> bool {
    let Ok(url) = tauri::Url::parse(url) else { return true };
    match (url.host_str(), url.port_or_known_default()) {
        (Some(host), Some(port)) => origin_answers(host, port).unwrap_or(true),
        _ => true,
    }
}

pub(crate) fn local_url(url: &str) -> bool {
    tauri::Url::parse(url).is_ok_and(|url| url.host_str().is_some_and(loopback_host))
}

#[tauri::command]
pub async fn preview_origin_alive(host: String, port: u16) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || origin_answers(&host, port))
        .await
        .map_err(|error| format!("preview probe task failed: {error}"))?
}

// #16522: opening a second terminal viewer would evict the first. Read only the local seat map's pane.
const READ_INTERVAL: Duration = Duration::from_secs(15);
const READ_TIMEOUT: Duration = Duration::from_secs(2);
type Reads = HashMap<(String, String), Instant>;

fn allow_read(reads: &mut Reads, project: &str, seat: &str, now: Instant) -> bool {
    reads.retain(|_, previous| now.duration_since(*previous) < READ_INTERVAL);
    let key = (project.to_owned(), seat.to_owned());
    if reads.contains_key(&key) {
        return false;
    }
    reads.insert(key, now);
    true
}

fn project_pane(rows: &str, project: &str, seat: &str) -> Option<String> {
    crate::local_sessions::parse_herdr_seats(rows)
        .into_iter()
        .find(|row| row.project == project && row.agent == seat && row.kind != "helper")
        .map(|row| row.surface)
        .filter(|pane| {
            pane.split_once(':').is_some_and(|(w, p)| {
                w.starts_with('w')
                    && p.starts_with('p')
                    && w.len() > 1
                    && p.len() > 1
                    && pane.chars().all(|c| c.is_ascii_alphanumeric() || c == ':')
            })
        })
}

fn read_args(pane: &str) -> [&str; 9] {
    [
        "pane", "read", pane, "--source", "recent", "--lines", "80", "--format", "text",
    ]
}

// Only candidate URLs leave the native side. B4's previewScanner does final parsing and deduplication.
fn announcements(output: &str) -> Vec<String> {
    static ANNOUNCED: LazyLock<Result<regex::Regex, regex::Error>> = LazyLock::new(|| {
        regex::Regex::new(
            r"(?i)\b(?:local|ready|listening|running|started|serving|server|available)\b",
        )
    });
    static URL: LazyLock<Result<regex::Regex, regex::Error>> = LazyLock::new(|| {
        regex::Regex::new(
            r#"(?i)https?://(?:(?:[a-z0-9-]+\.)*localhost|127(?:\.[0-9]{1,3}){3}|0\.0\.0\.0|\[::1?\])(?::([0-9]{1,5}))?(?:/[^\s\x1b<>"']*)?"#,
        )
    });
    let (Ok(prefix), Ok(url)) = (&*ANNOUNCED, &*URL) else {
        return vec![];
    };
    let mut urls = Vec::new();
    for line in output.lines().rev().take(80) {
        for hit in url.captures_iter(line) {
            let Some(found) = hit.get(0) else {
                continue;
            };
            if !prefix.is_match(&line[..found.start()]) || hit.get(1).is_some_and(|port| port.as_str().parse::<u16>().is_err()) {
                continue;
            }
            // A sentence may end right after the address, so its full stop is not part of a longer host.
            let rest = line[found.end()..].strip_prefix('.').unwrap_or(&line[found.end()..]);
            if rest.starts_with(|c: char| !c.is_whitespace() && !"\x1b\">'),;".contains(c)) {
                continue;
            }
            // A wildcard bind is an address to listen on, not one to open.
            urls.push(["0.0.0.0", "[::]"].iter().fold(found.as_str().trim_end_matches([')', ',', '.', ';']).to_owned(), |url, any| {
                url.replacen(&format!("//{any}"), "//localhost", 1)
            }));
        }
    }
    urls.reverse();
    urls
}

/// Discovery only runs for the project whose window can be seen.
pub(crate) fn on_screen(window: &tauri::Window, project: &str) -> bool {
    crate::project_window::owns(window.app_handle(), project, window)
        && window.is_visible().unwrap_or(false)
        && !window.is_minimized().unwrap_or(true)
}

#[tauri::command]
pub(crate) async fn preview_announcements(
    window: tauri::Window,
    project: String,
    seat: String,
) -> Vec<String> {
    if !on_screen(&window, &project) {
        return vec![];
    }
    background_announcements(&project, &seat).await
}

pub(crate) async fn background_announcements(project: &str, seat: &str) -> Vec<String> {
    static READS: LazyLock<Mutex<Reads>> = LazyLock::new(|| Mutex::new(Reads::new()));
    let Ok(rows) = std::fs::read_to_string(crate::desktop_bus_dir().join("crew-windows.txt"))
    else {
        return vec![];
    };
    let Some(pane) = project_pane(&rows, &project, &seat) else {
        return vec![];
    };
    if !READS
        .lock()
        .is_ok_and(|mut reads| allow_read(&mut reads, &project, &seat, Instant::now()))
    {
        return vec![];
    }
    tauri::async_runtime::spawn_blocking(move || {
        use crate::bounded::Bounded as _;
        let gate = crate::pane_access::gate(&pane);
        let Ok(_held) = gate.try_lock() else { return vec![] };
        let mut cmd = crate::identity_env::command("herdr");
        cmd.args(read_args(&pane)).env("PATH", crate::terminal_path());
        match cmd.output_within(READ_TIMEOUT) {
            Ok(out) if out.status.success() => announcements(&String::from_utf8_lossy(&out.stdout)),
            _ => vec![],
        }
    }).await.unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn only_announced_loopback_urls_leave_the_pane() {
        let raw = "curl http://localhost:4000/\nready http://localhost:65536\nserver http://localhost:42x\n\
                   Local: http://localhost:5174/pricing secret\nlistening at https://127.0.0.1:3333\nLocal: http://example.org:3000";
        assert_eq!(
            announcements(raw),
            ["http://localhost:5174/pricing", "https://127.0.0.1:3333"]
        );
        assert!(announcements(&format!(
            "Local: http://localhost:42/\n{}",
            "x\n".repeat(80)
        ))
        .is_empty());
    }

    #[test]
    fn reads_only_the_named_project_seat_with_fixed_limits() {
        let rows = "one\therdr\ta\tw1:p1\ntwo\therdr\ta\tw2:p1\none\therdr\tb\t--bad";
        assert_eq!(project_pane(rows, "one", "a").as_deref(), Some("w1:p1"));
        assert_eq!(project_pane(rows, "three", "a"), None);
        assert_eq!(project_pane(rows, "one", "b"), None);
        assert_eq!(
            read_args("w1:p1"),
            ["pane", "read", "w1:p1", "--source", "recent", "--lines", "80", "--format", "text"]
        );
        assert_eq!(READ_TIMEOUT, Duration::from_secs(2));
        let mut reads = Reads::new();
        let now = Instant::now();
        assert!(allow_read(&mut reads, "one", "a", now));
        assert!(allow_read(&mut reads, "one", "b", now));
        assert!(!allow_read(
            &mut reads,
            "one",
            "a",
            now + Duration::from_millis(14999)
        ));
        assert!(allow_read(
            &mut reads,
            "one",
            "a",
            now + Duration::from_secs(15)
        ));
    }

    #[test]
    fn answers_while_listening_and_not_when_bound_only() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        assert_eq!(origin_answers("127.0.0.1", port), Ok(true));
        assert_eq!(origin_answers("localhost", port), Ok(true));
        // #14849: reserve the non-listening port so parallel tests cannot bind and answer it.
        let reserved = tokio::net::TcpSocket::new_v4().expect("socket");
        reserved.bind("127.0.0.1:0".parse().expect("loopback addr")).expect("bind without listen");
        let reserved_port = reserved.local_addr().expect("reserved addr").port();
        assert_eq!(origin_answers("127.0.0.1", reserved_port), Ok(false));
        drop(reserved);
    }

    #[test]
    fn every_loopback_form_is_announced_and_wildcards_become_openable() {
        let raw = "Serving HTTP on 0.0.0.0 port 8000 (http://0.0.0.0:8000/) ...\nServing HTTP on :: port 8001 (http://[::]:8001/) ...\n\
                   ready on http://my-shop.localhost:1355\nLocal: https://localhost\nlistening on http://127.0.0.2:9000 now\n\
                   Local: http://[::1]:4321/\nServer running at http://localhost:3000.\nLocal: http://localhost.example.com:80/\nLocal: http://evil-localhost:80/";
        assert_eq!(announcements(raw), ["http://localhost:8000/", "http://localhost:8001/", "http://my-shop.localhost:1355",
            "https://localhost", "http://127.0.0.2:9000", "http://[::1]:4321/", "http://localhost:3000"]);
    }

    #[test]
    fn local_names_must_resolve_to_loopback() {
        assert!(loopback_host("my-shop.localhost") && loopback_host("[::1]") && loopback_host("127.9.9.9") && loopback_host("0.0.0.0"));
        assert!(!loopback_host("localhost.example.com") && !loopback_host("192.168.1.4") && !loopback_host("203.0.113.7"));
        assert!(loopback_addrs("anything.localhost", 80).is_some_and(|addrs| addrs.iter().all(|a| a.ip().is_loopback())));
        assert_eq!(server_key("http://127.0.0.1:3000/a"), server_key("http://localhost:3000/"));
        assert_ne!(server_key("http://a.localhost:1355/"), server_key("http://b.localhost:1355/"));
        assert!(url_answers("https://example.com/"), "a page elsewhere is never judged");
    }

    #[test]
    fn an_ipv6_only_server_answers_as_localhost() {
        let listener = TcpListener::bind("[::1]:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        assert_eq!(origin_answers("localhost", port), Ok(true));
        assert_eq!(origin_answers("[::1]", port), Ok(true));
    }

    #[test]
    fn refuses_non_loopback_hosts() {
        assert!(origin_answers("example.com", 80).is_err());
        assert!(origin_answers("10.0.0.1", 80).is_err());
    }
}

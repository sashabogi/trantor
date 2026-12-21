// #14755: a preview chip outlives its server unless something asks whether the origin still answers.
// The webview CSP blocks fetch to arbitrary dev ports, so the probe is a TCP connect done here, and only
// to loopback: the chip names a server on this Mac, and the command must not become a port scanner.
use std::collections::HashMap;
use std::net::{SocketAddr, TcpStream};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;

const CONNECT_TIMEOUT: Duration = Duration::from_millis(750);

fn loopback_addrs(host: &str, port: u16) -> Option<Vec<SocketAddr>> {
    let host = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    match host.as_str() {
        "localhost" => Some(vec![SocketAddr::from(([127, 0, 0, 1], port)), SocketAddr::from(([0u16, 0, 0, 0, 0, 0, 0, 1], port))]),
        "127.0.0.1" => Some(vec![SocketAddr::from(([127, 0, 0, 1], port))]),
        "::1" => Some(vec![SocketAddr::from(([0u16, 0, 0, 0, 0, 0, 0, 1], port))]),
        _ => None,
    }
}

fn origin_answers(host: &str, port: u16) -> Result<bool, String> {
    let addrs = loopback_addrs(host, port).ok_or_else(|| format!("{host} is not a loopback host"))?;
    Ok(addrs.iter().any(|addr| TcpStream::connect_timeout(addr, CONNECT_TIMEOUT).is_ok()))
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
            r#"(?i)https?://(?:localhost|127\.0\.0\.1):([0-9]{1,5})(?:/[^\s\x1b<>"']*)?"#,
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
            if !prefix.is_match(&line[..found.start()]) || hit[1].parse::<u16>().is_err() {
                continue;
            }
            if line[found.end()..]
                .starts_with(|c: char| !c.is_whitespace() && !"\x1b\">'),;".contains(c))
            {
                continue;
            }
            urls.push(found.as_str().to_owned());
        }
    }
    urls.reverse();
    urls
}

#[tauri::command]
pub(crate) async fn preview_announcements(
    window: tauri::Window,
    project: String,
    seat: String,
) -> Vec<String> {
    if !crate::project_window::owns(window.app_handle(), &project, &window)
        || !window.is_visible().unwrap_or(false)
        || window.is_minimized().unwrap_or(true)
    {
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
    let mut cmd = crate::identity_env::async_command("herdr");
    cmd.args(read_args(&pane))
        .env("PATH", crate::terminal_path())
        .kill_on_drop(true);
    match tokio::time::timeout(READ_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => announcements(&String::from_utf8_lossy(&out.stdout)),
        _ => vec![],
    }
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
    fn refuses_non_loopback_hosts() {
        assert!(origin_answers("example.com", 80).is_err());
        assert!(origin_answers("10.0.0.1", 80).is_err());
    }
}

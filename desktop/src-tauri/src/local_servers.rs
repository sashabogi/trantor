//! #17679: finds a project's web servers by the process that listens, not by what a terminal printed.
//! An agent's "next start > start.log &" prints nothing, and nobody should need a proxy to see it.
use crate::preview_probe::{loopback_addrs, loopback_host, server_key};
use serde::Serialize;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;

/// The seat name the workspace uses for the main checkout.
const CHECKOUT_SEAT: &str = "orchestrator";
const ASK_TIMEOUT: Duration = Duration::from_secs(3);
const BODY_CAP: usize = 16 * 1024;
/// A dev server can spend several scans compiling its first page before it answers.
const MAX_TRIES: u8 = 6;
/// Databases, agents and Trantor's own processes listen inside checkouts too, and are never pages.
const NOT_PAGES: &[&str] = &["claude", "codex", "kimi", "opencode", "herdr", "trantor", "postgres", "mysqld", "mariadbd",
    "redis-server", "mongod", "memcached", "ssh"];

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Listener {
    pid: u32,
    command: String,
    bind: IpAddr,
    port: u16,
}

/// Field output of "lsof -F pctn": one p and c line per process, then t and n lines per socket.
fn parse_lsof(out: &str) -> Vec<Listener> {
    let (mut pid, mut command, mut v6) = (None, String::new(), false);
    let mut found: Vec<Listener> = Vec::new();
    for line in out.lines() {
        let Some((kind, rest)) = line.split_at_checked(1) else { continue };
        match kind {
            "p" => { pid = rest.parse().ok(); command.clear(); }
            "c" => command = rest.to_owned(),
            "t" => v6 = rest == "IPv6",
            "n" => {
                let Some((host, port)) = rest.rsplit_once(':') else { continue };
                let (Some(pid), Ok(port)) = (pid, port.parse()) else { continue };
                let bind = match host {
                    "*" if v6 => IpAddr::V6(Ipv6Addr::UNSPECIFIED),
                    "*" => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
                    _ => match host.trim_matches(['[', ']']).parse::<IpAddr>() { Ok(ip) => ip.to_canonical(), Err(_) => continue },
                };
                let row = Listener { pid, command: command.clone(), bind, port };
                if !found.contains(&row) { found.push(row); }
            }
            _ => {}
        }
    }
    found
}

const V4: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
const V6: IpAddr = IpAddr::V6(Ipv6Addr::LOCALHOST);

/// The loopback addresses that reach this socket, and the host a browser should use for it.
/// None when it only listens on a network address, which is never asked.
fn reach(l: &Listener, all: &[Listener]) -> Option<(Vec<IpAddr>, String)> {
    let mut ips = match l.bind {
        IpAddr::V4(ip) if ip.is_unspecified() => vec![V4],
        IpAddr::V6(ip) if ip.is_unspecified() => vec![V4, V6],
        ip if ip.is_loopback() => vec![ip],
        _ => return None,
    };
    let mut others = all.iter().filter(|o| o.port == l.port && o.pid != l.pid && o.bind != l.bind).peekable();
    // Another program on the same port makes "localhost" ambiguous, so name the address itself.
    let shared = others.peek().is_some();
    let taken: Vec<IpAddr> = others.map(|o| o.bind).collect();
    ips.retain(|ip| *ip == l.bind || !taken.contains(ip));
    let first = *ips.first()?;
    let host = if !shared && (first == V4 || first == V6) { "localhost".into() }
        else if first.is_ipv6() { format!("[{first}]") } else { first.to_string() };
    Some((ips, host))
}

/// Where a project's servers can run from. Paths are real paths, as the kernel reports them.
pub(crate) struct Places {
    project: String,
    checkout: Option<PathBuf>,
    seats: Option<PathBuf>,
    /// The checkout is itself the folder that holds the other projects.
    holds_projects: bool,
}

impl Places {
    fn at(project: &str, checkout: Option<PathBuf>, seats: PathBuf, root: &Path) -> Self {
        let checkout = checkout.and_then(|p| std::fs::canonicalize(p).ok());
        let holds_projects = checkout.is_some() && std::fs::canonicalize(root).ok() == checkout;
        Places { project: project.into(), checkout, seats: std::fs::canonicalize(seats).ok(), holds_projects }
    }

    fn of(project: &str) -> Option<Self> {
        if project.is_empty() || project.contains("..") || project.contains('/') { return None; }
        let seats = crate::desktop_bus_dir().join("worktrees").join(project);
        Some(Self::at(project, crate::project_dir(project), seats, &crate::projects_folder::resolved_root().path))
    }

    /// The seat whose worktree holds this folder, or the main checkout. Compares whole path parts.
    fn seat_of(&self, cwd: &Path) -> Option<String> {
        if let Some(rest) = self.seats.as_ref().and_then(|dir| cwd.strip_prefix(dir).ok()) {
            return rest.components().next().map(|part| part.as_os_str().to_string_lossy().into_owned());
        }
        let checkout = self.checkout.as_deref()?;
        let inside = cwd.strip_prefix(checkout).ok()?;
        if self.holds_projects && inside.components().next().is_some() { return None; }
        let another = cwd.ancestors().take_while(|dir| *dir != checkout)
            .any(|dir| crate::identity::project_id_of(dir).is_some_and(|id| id != self.project));
        (!another).then(|| CHECKOUT_SEAT.to_owned())
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Answer {
    Page(&'static str),
    NotPage,
    Silent,
}

enum Reply { Page, NotPage, NotSpoken, Silent }

/// Whether a reply is something a person would open. An error counts only when it carries an app's
/// own script: frameworks answer 404 in bare HTML for an API that has nothing at "/".
fn is_page(status: u16, content_type: &str, redirect: Option<&str>, body: &str, asked: &tauri::Url) -> bool {
    if (300..400).contains(&status) {
        return redirect.and_then(|to| asked.join(to).ok())
            .is_some_and(|to| matches!(to.scheme(), "http" | "https") && to.host_str().is_some_and(loopback_host));
    }
    let body = body.to_ascii_lowercase();
    let start = body.trim_start();
    let html = content_type.contains("html")
        || (content_type.is_empty() && (start.starts_with("<!doctype html") || start.starts_with("<html")));
    let shown = (200..300).contains(&status) || (matches!(status, 401 | 403 | 404 | 500..=599) && body.contains("<script"));
    html && shown
}

async fn ask(url: &tauri::Url, addr: SocketAddr) -> Reply {
    if !addr.ip().to_canonical().is_loopback() { return Reply::NotPage; }
    let Some(host) = url.host_str() else { return Reply::NotPage };
    // The address is pinned, so a name can't send this anywhere but loopback.
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .timeout(ASK_TIMEOUT).danger_accept_invalid_certs(true).resolve(host, addr).build();
    let Ok(client) = client else { return Reply::Silent };
    let mut reply = match client.get(url.as_str()).header("accept", "text/html,*/*;q=0.8").send().await {
        Ok(reply) => reply,
        Err(error) if error.is_timeout() || (error.is_connect() && url.scheme() == "http") => return Reply::Silent,
        Err(_) => return Reply::NotSpoken,
    };
    let status = reply.status().as_u16();
    // A TLS server often explains a plain request with a 400.
    if status == 400 && url.scheme() == "http" { return Reply::NotSpoken; }
    let header = |name: &str| reply.headers().get(name).and_then(|v| v.to_str().ok()).unwrap_or_default().to_ascii_lowercase();
    let (kind, to) = (header("content-type"), header("location"));
    let mut body = Vec::new();
    while body.len() < BODY_CAP {
        match reply.chunk().await { Ok(Some(part)) => body.extend_from_slice(&part), _ => break }
    }
    body.truncate(BODY_CAP);
    if is_page(status, &kind, (!to.is_empty()).then_some(to.as_str()), &String::from_utf8_lossy(&body), url) { return Reply::Page; }
    // A server that is still starting may say so with a 5xx, so ask again on a later scan.
    if status >= 500 { Reply::Silent } else { Reply::NotPage }
}

/// One short GET per address until one answers; https only when the port doesn't speak http.
async fn look(host: &str, port: u16, ips: &[IpAddr]) -> Answer {
    for ip in ips {
        let addr = SocketAddr::new(*ip, port);
        for scheme in ["http", "https"] {
            let Ok(url) = tauri::Url::parse(&format!("{scheme}://{host}:{port}/")) else { return Answer::NotPage };
            match ask(&url, addr).await {
                Reply::Page => return Answer::Page(scheme),
                Reply::NotPage => return Answer::NotPage,
                Reply::Silent => break,
                Reply::NotSpoken if scheme == "https" => return Answer::NotPage,
                Reply::NotSpoken => {}
            }
        }
    }
    Answer::Silent
}

/// Names a local proxy gives to ports. A missing or malformed file is normal and means no names.
#[derive(Default)]
struct Names {
    proxy: Option<u16>,
    by_port: HashMap<u16, String>,
}

impl Names {
    fn read(dir: &Path) -> Self {
        let text = |name: &str| std::fs::read_to_string(dir.join(name)).unwrap_or_default();
        let rows: serde_json::Value = serde_json::from_str(&text("routes.json")).unwrap_or_default();
        let mut by_port = HashMap::new();
        for row in rows.as_array().into_iter().flatten() {
            let port = row["port"].as_u64().and_then(|p| u16::try_from(p).ok());
            if let (Some(port), Some(name)) = (port, row["hostname"].as_str().filter(|n| n.ends_with(".localhost"))) {
                by_port.entry(port).or_insert_with(|| name.to_owned());
            }
        }
        Names { proxy: text("proxy.port").trim().parse().ok(), by_port }
    }
}

#[derive(Debug, Serialize)]
pub(crate) struct Server {
    seat: String,
    port: u16,
    url: String,
    tool: String,
}

#[derive(Debug, Default, Serialize)]
pub(crate) struct Scan {
    servers: Vec<Server>,
    /// Ports that listen but have not answered yet, so a slow restart is not read as a stop.
    waiting: Vec<u16>,
}

#[derive(Default)]
struct Seen {
    answer: Option<Answer>,
    tries: u8,
    /// The proxy name last asked for, how often, and its address once it answered.
    named: Option<(String, u8, Option<String>)>,
}

/// Remembers each answer per process and port, so a server at rest costs one lsof per scan.
#[derive(Default)]
struct Finder(HashMap<(u32, u16), Seen>);

fn tool_name(command: &str) -> String {
    let name = command.to_ascii_lowercase();
    if ["node", "bun", "deno", "next-server"].iter().any(|n| name.starts_with(n)) { return "dev server".into(); }
    name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.').to_owned()
}

impl Finder {
    async fn scan(&mut self, all: &[Listener], places: &Places, names: &Names, own: &[u16], cwd: impl Fn(u32) -> Option<PathBuf>) -> Scan {
        self.0.retain(|(pid, port), _| all.iter().any(|l| l.pid == *pid && l.port == *port));
        let mut picked: Vec<(&Listener, String, Vec<IpAddr>, String)> = Vec::new();
        for l in all {
            let command = l.command.to_ascii_lowercase();
            if own.contains(&l.port) || names.proxy == Some(l.port) || l.pid == std::process::id()
                || NOT_PAGES.iter().any(|name| command.starts_with(name)) { continue; }
            // Workers share their parent's socket: one port is one server.
            if picked.iter().any(|(p, ..)| p.port == l.port) { continue; }
            let Some((ips, host)) = reach(l, all) else { continue };
            let Some(seat) = cwd(l.pid).and_then(|dir| places.seat_of(&dir)) else { continue };
            picked.push((l, seat, ips, host));
        }
        let fresh = picked.iter().filter(|(l, ..)| self.0.get(&(l.pid, l.port)).is_none_or(|s| s.answer.is_none() && s.tries < MAX_TRIES));
        let answers = futures_util::future::join_all(fresh.map(|(l, _, ips, host)| async move { ((l.pid, l.port), look(host, l.port, ips).await) })).await;
        for (key, answer) in answers {
            let seen = self.0.entry(key).or_default();
            seen.tries += 1;
            if answer != Answer::Silent { seen.answer = Some(answer); }
        }
        let mut scan = Scan::default();
        for (l, seat, _, host) in picked {
            let Some(seen) = self.0.get_mut(&(l.pid, l.port)) else { continue };
            match seen.answer {
                Some(Answer::Page(scheme)) => {
                    let url = match named_url(seen, names, l.port).await { Some(url) => url, None => format!("{scheme}://{host}:{}/", l.port) };
                    scan.servers.push(Server { seat, port: l.port, url, tool: tool_name(&l.command) });
                }
                None if seen.tries < MAX_TRIES => scan.waiting.push(l.port),
                _ => {}
            }
        }
        scan
    }
}

/// The proxy's name for a port, only while the proxy answers with the page.
async fn named_url(seen: &mut Seen, names: &Names, port: u16) -> Option<String> {
    let (proxy, name) = (names.proxy?, names.by_port.get(&port)?.clone());
    let lookup = name.clone();
    let addrs = tauri::async_runtime::spawn_blocking(move || {
        let addrs = loopback_addrs(&lookup, proxy)?;
        crate::preview_probe::any_answers(&addrs).then_some(addrs)
    }).await.ok()??;
    if seen.named.as_ref().is_none_or(|(asked, ..)| *asked != name) { seen.named = Some((name.clone(), 0, None)); }
    let (_, tries, url) = seen.named.as_mut()?;
    if url.is_none() && *tries < MAX_TRIES {
        *tries += 1;
        let ips: Vec<IpAddr> = addrs.iter().map(SocketAddr::ip).collect();
        if let Answer::Page(scheme) = look(&name, proxy, &ips).await { *url = Some(format!("{scheme}://{name}:{proxy}/")); }
    }
    url.clone()
}

/// The platform seam. None means this system can't list sockets, and announcements still work.
#[cfg(target_os = "macos")]
mod platform {
    use super::{parse_lsof, Listener};
    use std::{ffi::CStr, os::unix::ffi::OsStrExt, path::PathBuf, time::Duration};

    pub(super) async fn listeners() -> Option<Vec<Listener>> {
        let mut cmd = crate::identity_env::async_command("/usr/sbin/lsof");
        // SAFETY: getuid has no preconditions and cannot fail.
        let uid = unsafe { libc::getuid() }.to_string();
        cmd.args(["-nP", "-w", "-a", "-u", &uid, "-iTCP", "-sTCP:LISTEN", "-F", "pctn"]).stdin(std::process::Stdio::null()).kill_on_drop(true);
        let out = tokio::time::timeout(Duration::from_secs(4), cmd.output()).await.ok()?.ok()?;
        // lsof exits 1 when nothing listens; any other failure must not look like stopped servers.
        if !out.status.success() && !(out.status.code() == Some(1) && out.stdout.is_empty() && out.stderr.is_empty()) { return None; }
        Some(parse_lsof(&String::from_utf8_lossy(&out.stdout)))
    }

    pub(super) fn cwd(pid: u32) -> Option<PathBuf> {
        // SAFETY: the struct is plain data, the call writes at most its size, and the path is
        // NUL terminated inside its fixed array.
        unsafe {
            let mut info: libc::proc_vnodepathinfo = std::mem::zeroed();
            let size = std::mem::size_of_val(&info) as libc::c_int;
            let got = libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDVNODEPATHINFO, 0, (&raw mut info).cast(), size);
            if got != size { return None; }
            let path = CStr::from_ptr(info.pvi_cdir.vip_path.as_ptr().cast());
            (!path.is_empty()).then(|| PathBuf::from(std::ffi::OsStr::from_bytes(path.to_bytes())))
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    pub(super) async fn listeners() -> Option<Vec<super::Listener>> { None }
    pub(super) fn cwd(_: u32) -> Option<std::path::PathBuf> { None }
}

/// Loopback ports of the hubs this Mac uses. The hub serves HTML but is not a project's page.
fn hub_ports() -> Vec<u16> {
    let mut urls = crate::local_hub::read_pinned();
    urls.push(crate::local_hub::LOCAL_HUB_URL.into());
    urls.iter().filter_map(|url| tauri::Url::parse(url).ok())
        .filter(|url| url.host_str().is_some_and(loopback_host)).filter_map(|url| url.port_or_known_default()).collect()
}

/// None means nothing was learned (hidden window, other system, lsof failed): keep what is shown.
#[tauri::command]
pub(crate) async fn preview_servers(window: tauri::Window, project: String) -> Option<Scan> {
    static FINDER: LazyLock<tokio::sync::Mutex<Finder>> = LazyLock::new(Default::default);
    if !crate::preview_probe::on_screen(&window, &project) { return None; }
    let home = window.path().home_dir().ok()?;
    let mut finder = FINDER.lock().await;
    let all = platform::listeners().await?;
    let (places, names, own) = tauri::async_runtime::spawn_blocking(move || {
        Some((Places::of(&project)?, Names::read(&home.join(".portless")), hub_ports()))
    }).await.ok()??;
    Some(finder.scan(&all, &places, &names, &own, platform::cwd).await)
}

/// Whether an announced address may be offered. Only a clear "not a page" says no: a server that is
/// still compiling was announced, so it gets the benefit of the doubt.
pub(crate) async fn announced_page(raw: &str) -> bool {
    static REFUSED: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Default::default);
    let Some(key) = server_key(raw) else { return false };
    {
        let mut refused = crate::lock_or_recover(&REFUSED);
        refused.retain(|_, at| at.elapsed() < Duration::from_secs(60));
        if refused.contains_key(&key) { return false; }
    }
    let Ok(url) = tauri::Url::parse(raw) else { return false };
    let (Some(host), Some(port)) = (url.host_str().map(str::to_owned), url.port_or_known_default()) else { return false };
    let page = !(loopback_host(&host) && key.starts_with(':') && hub_ports().contains(&port)) && {
        let addrs = tauri::async_runtime::spawn_blocking(move || loopback_addrs(&host, port)).await.ok().flatten();
        let mut verdict = addrs.is_some();
        for addr in addrs.unwrap_or_default() {
            match ask(&url, addr).await {
                Reply::Page | Reply::NotSpoken => break,
                Reply::NotPage => { verdict = false; break; }
                Reply::Silent => {}
            }
        }
        verdict
    };
    if !page { crate::lock_or_recover(&REFUSED).insert(key, Instant::now()); }
    page
}

#[tauri::command]
pub(crate) async fn preview_is_page(url: String) -> bool {
    announced_page(&url).await
}

#[cfg(test)]
#[path = "local_servers_tests.rs"]
mod tests;

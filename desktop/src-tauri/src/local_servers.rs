//! #17679: finds a project's web servers by the process that listens, not by what a terminal printed.
//! An agent's "next start > start.log &" prints nothing, and nobody should need a proxy to see it.
use crate::preview_probe::{loopback_addrs, loopback_host};
use serde::Serialize;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use tauri::Manager;

/// The seat name the workspace uses for the main checkout.
const CHECKOUT_SEAT: &str = "orchestrator";
/// Long enough for a dev server to compile its first page, since it is asked only once a minute at most.
const ASK_TIMEOUT: Duration = Duration::from_secs(8);
const BODY_CAP: usize = 16 * 1024;
/// A listener must live this long, over two scans, before it is asked: a login callback is gone by then.
const SETTLE: Duration = Duration::from_secs(5);
/// When to ask again after no answer or "not a page". After the last one, only an announcement counts.
const BACKOFF: [Duration; 3] = [Duration::from_secs(60), Duration::from_secs(180), Duration::from_secs(600)];
/// Where macOS puts "any free port" listeners: login callbacks, debuggers and test servers.
const EPHEMERAL: u16 = 49152;
/// Databases, agents and Trantor's own processes listen inside checkouts too, and are never pages.
const NOT_PAGES: &[&str] = &["claude", "codex", "kimi", "opencode", "herdr", "trantor", "postgres", "mysqld", "mariadbd",
    "redis-server", "mongod", "memcached", "ssh", "dlv", "__debug_bin", "lldb", "debugserver", "gdbserver", "rdbg", "gh", "gcloud",
    "google chrome", "chromium", "chrome", "microsoft edge", "brave browser"];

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
    // A forked worker holds its parent's sockets too, and those are not another program.
    let mine = |bind: IpAddr| all.iter().any(|o| o.pid == l.pid && o.port == l.port && o.bind == bind);
    let mut others = all.iter().filter(|o| o.port == l.port && o.pid != l.pid && !mine(o.bind)).peekable();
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
    /// The repository's other worktrees, wherever they are.
    trees: Vec<PathBuf>,
}

impl Places {
    fn at(project: &str, checkout: Option<PathBuf>, seats: PathBuf, root: &Path) -> Self {
        let checkout = checkout.and_then(|p| std::fs::canonicalize(p).ok());
        let holds_projects = checkout.is_some() && std::fs::canonicalize(root).ok() == checkout;
        Places { project: project.into(), checkout, seats: std::fs::canonicalize(seats).ok(), holds_projects, trees: vec![] }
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
        let checkout = self.checkout.as_ref()?;
        let root = std::iter::once(checkout).chain(&self.trees).filter(|dir| cwd.starts_with(dir)).max_by_key(|dir| dir.components().count())?;
        if self.holds_projects && root == checkout && cwd != checkout { return None; }
        let another = cwd.ancestors().take_while(|dir| *dir != root)
            .any(|dir| crate::identity::project_id_of(dir).is_some_and(|id| id != self.project));
        (!another).then(|| CHECKOUT_SEAT.to_owned())
    }
}

/// The other worktrees "git worktree list" reports for a checkout, kept for a minute.
async fn worktrees(checkout: &Path) -> Vec<PathBuf> {
    static KNOWN: LazyLock<tokio::sync::Mutex<HashMap<PathBuf, (Instant, Vec<PathBuf>)>>> = LazyLock::new(Default::default);
    let mut known = KNOWN.lock().await;
    if let Some((_, trees)) = known.get(checkout).filter(|(at, _)| at.elapsed() < Duration::from_secs(60)) { return trees.clone(); }
    let list = tokio::time::timeout(Duration::from_secs(3), crate::git_panel::run_git_text_io(checkout, &["worktree", "list", "--porcelain"])).await;
    let trees: Vec<PathBuf> = crate::git_worktrees::parse_worktree_porcelain(&list.ok().and_then(Result::ok).unwrap_or_default())
        .into_iter().filter_map(|tree| std::fs::canonicalize(tree.path).ok()).collect();
    // A project that is only a folder of a larger repository must not claim the rest of it.
    let trees = if trees.iter().any(|tree| tree == checkout) { trees } else { vec![] };
    known.insert(checkout.to_owned(), (Instant::now(), trees.clone()));
    trees
}

/// How a process was started: its arguments, and the environment that can open a debug port.
#[derive(Debug, Default, PartialEq)]
struct Started {
    args: Vec<String>,
    debug_env: Vec<String>,
}

/// The kernel's layout: argument count, program path, padding, arguments, environment.
fn parse_procargs(raw: &[u8]) -> Option<Started> {
    let (count, rest) = raw.split_first_chunk::<4>()?;
    let count = usize::try_from(i32::from_ne_bytes(*count)).ok()?;
    let rest = &rest[rest.iter().position(|b| *b == 0)?..];
    let rest = &rest[rest.iter().position(|b| *b != 0)?..];
    let mut words = rest.split(|b| *b == 0).map(|word| String::from_utf8_lossy(word).into_owned());
    let args = words.by_ref().take(count).collect();
    let debug_env = words.take_while(|word| !word.is_empty())
        .filter(|word| word.starts_with("NODE_OPTIONS=") || word.starts_with("BUN_INSPECT")).collect();
    Some(Started { args, debug_env })
}

/// Sockets that a stray request can break: a debugger's port, or a login waiting for its callback.
fn leave_alone(l: &Listener, started: &Started) -> bool {
    let name = l.command.to_ascii_lowercase();
    let script = ["node", "bun", "deno"].iter().any(|n| name.starts_with(n));
    if l.port == 9222 || (script && (matches!(l.port, 9229..=9240) || l.port == 6499)) { return true; }
    // Whether an option's value names this port. No port, or 0, could be any of them.
    let named = |value: &str| {
        let port = value.split("://").last().and_then(|v| v.split(['/', '?']).next()).and_then(|v| v.rsplit(':').next()).and_then(|p| p.parse::<u16>().ok());
        port.is_none_or(|port| port == 0 || port == l.port)
    };
    let mut words = started.args.iter().chain(&started.debug_env).flat_map(|word| word.split_whitespace())
        .map(|word| word.trim_start_matches("NODE_OPTIONS=")).peekable();
    let python_debug = started.args.iter().any(|arg| arg.contains("debugpy"));
    while let Some(word) = words.next() {
        let (key, value) = word.split_once('=').map_or((word, None), |(key, value)| (key, Some(value)));
        let debugs = match key {
            "--inspect-port" | "--debug-port" | "--remote-debugging-port" => named(value.or(words.peek().copied()).unwrap_or("0")),
            // On its own this is the default port, which is always left alone.
            "--inspect" | "--inspect-brk" | "--inspect-wait" => value.is_some_and(named),
            "BUN_INSPECT" => value.is_some_and(named),
            "--listen" if python_debug => named(value.or(words.peek().copied()).unwrap_or("0")),
            _ => word.contains("jdwp") && word.contains(&l.port.to_string()) || word.contains("debugpy/adapter") || word.contains("pydevd"),
        };
        if debugs { return true; }
    }
    started.args.iter().skip(1).any(|arg| {
        let file = arg.rsplit('/').next().unwrap_or(arg);
        matches!(arg.as_str(), "login" | "signin" | "sso") || file.contains("oauth") || file.contains("mcp-remote")
    })
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Answer {
    Page,
    NotPage,
    Silent,
}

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

async fn ask(url: &tauri::Url, addr: SocketAddr) -> Answer {
    if !addr.ip().to_canonical().is_loopback() { return Answer::NotPage; }
    let Some(host) = url.host_str() else { return Answer::NotPage };
    // The address is pinned, so a name can't send this anywhere but loopback.
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .timeout(ASK_TIMEOUT).resolve(host, addr).build();
    let Ok(client) = client else { return Answer::Silent };
    let mut reply = match client.get(url.as_str()).header("accept", "text/html,*/*;q=0.8").send().await {
        Ok(reply) => reply,
        Err(error) if error.is_timeout() || error.is_connect() => return Answer::Silent,
        Err(_) => return Answer::NotPage,
    };
    let status = reply.status().as_u16();
    let header = |name: &str| reply.headers().get(name).and_then(|v| v.to_str().ok()).unwrap_or_default().to_ascii_lowercase();
    let (kind, to) = (header("content-type"), header("location"));
    let mut body = Vec::new();
    while body.len() < BODY_CAP {
        match reply.chunk().await { Ok(Some(part)) => body.extend_from_slice(&part), _ => break }
    }
    body.truncate(BODY_CAP);
    if is_page(status, &kind, (!to.is_empty()).then_some(to.as_str()), &String::from_utf8_lossy(&body), url) { return Answer::Page; }
    // A server that is still starting may say so with a 5xx.
    if status >= 500 { Answer::Silent } else { Answer::NotPage }
}

/// One GET for "/" at the first address that takes it. Only http: WebKit refuses a self-signed
/// certificate, so an https server is offered when it is announced or typed, never found.
async fn look(host: &str, port: u16, ips: &[IpAddr]) -> Answer {
    let Ok(url) = tauri::Url::parse(&format!("http://{host}:{port}/")) else { return Answer::NotPage };
    for ip in ips {
        let answer = ask(&url, SocketAddr::new(*ip, port)).await;
        if answer != Answer::Silent { return answer; }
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
    /// The loopback address it answers on. Two programs can share a port on 127.0.0.1 and ::1.
    address: String,
    shared: bool,
}

#[derive(Debug, Default, Serialize)]
pub(crate) struct Scan {
    servers: Vec<Server>,
    /// Ports that listen but have not answered yet, so a slow restart is not read as a stop.
    waiting: Vec<u16>,
}

/// One question and when it may be asked again.
#[derive(Default)]
struct Check {
    answer: Option<Answer>,
    tries: usize,
    next: Option<Instant>,
}

impl Check {
    fn due(&self, now: Instant) -> bool {
        self.answer != Some(Answer::Page) && (self.tries == 0 || self.next.is_some_and(|at| now >= at))
    }

    fn record(&mut self, answer: Answer, now: Instant) {
        self.answer = Some(answer);
        self.next = BACKOFF.get(self.tries).map(|wait| now + *wait);
        self.tries += 1;
    }

    fn undecided(&self) -> bool {
        self.answer.is_none() || (self.answer == Some(Answer::Silent) && self.next.is_some())
    }
}

struct Seen {
    first: Instant,
    scans: u32,
    /// Whether it must never be asked, read once from how the process was started.
    private: Option<bool>,
    page: Check,
    named: Option<(String, Check)>,
}

/// Remembers each answer per process and port, so a server at rest costs one lsof per scan.
#[derive(Default)]
struct Finder(HashMap<(u32, u16), Seen>);

/// What a scan needs to know besides the sockets.
struct Around<'a> {
    places: &'a Places,
    names: &'a Names,
    /// Trantor's own ports.
    own: &'a [u16],
    /// Ports a terminal announced or the operator typed. They are offered without being asked.
    trusted: &'a [u16],
}

fn tool_name(command: &str) -> String {
    let name = command.to_ascii_lowercase();
    if ["node", "bun", "deno", "next-server"].iter().any(|n| name.starts_with(n)) { return "dev server".into(); }
    name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.').to_owned()
}

impl Finder {
    async fn scan(&mut self, all: &[Listener], around: &Around<'_>, now: Instant, cwd: impl Fn(u32) -> Option<PathBuf>, started: impl Fn(u32) -> Option<Started>) -> Scan {
        let Around { places, names, own, trusted } = around;
        self.0.retain(|(pid, port), _| all.iter().any(|l| l.pid == *pid && l.port == *port));
        let keys: std::collections::HashSet<(u32, u16)> = all.iter().map(|l| (l.pid, l.port)).collect();
        for key in keys {
            self.0.entry(key).or_insert(Seen { first: now, scans: 0, private: None, page: Check::default(), named: None }).scans += 1;
        }
        let mut picked: Vec<(&Listener, String, Vec<IpAddr>, String)> = Vec::new();
        for l in all {
            let command = l.command.to_ascii_lowercase();
            if own.contains(&l.port) || names.proxy == Some(l.port) || l.pid == std::process::id()
                || NOT_PAGES.iter().any(|name| command == *name || command.starts_with(name) && name.len() > 3) { continue; }
            let Some((ips, host)) = reach(l, all) else { continue };
            // Workers share their parent's socket, and one program may bind both loopback addresses.
            if picked.iter().any(|(p, _, _, taken)| p.port == l.port && (p.pid == l.pid || p.bind == l.bind || *taken == host)) { continue; }
            let Some(seat) = cwd(l.pid).and_then(|dir| places.seat_of(&dir)) else { continue };
            if !trusted.contains(&l.port) {
                if l.port >= EPHEMERAL && !names.by_port.contains_key(&l.port) { continue; }
                let Some(seen) = self.0.get_mut(&(l.pid, l.port)) else { continue };
                if *seen.private.get_or_insert_with(|| started(l.pid).is_none_or(|how| leave_alone(l, &how))) { continue; }
            }
            picked.push((l, seat, ips, host));
        }
        let due = picked.iter().filter(|(l, ..)| !trusted.contains(&l.port) && self.0.get(&(l.pid, l.port))
            .is_some_and(|s| s.scans >= 2 && now.duration_since(s.first) >= SETTLE && s.page.due(now)));
        let answers = futures_util::future::join_all(due.map(|(l, _, ips, host)| async move { ((l.pid, l.port), look(host, l.port, ips).await) })).await;
        for (key, answer) in answers {
            if let Some(seen) = self.0.get_mut(&key) { seen.page.record(answer, now); }
        }
        let mut scan = Scan::default();
        for (l, seat, ips, host) in picked {
            let Some(seen) = self.0.get_mut(&(l.pid, l.port)) else { continue };
            let page = seen.page.answer == Some(Answer::Page);
            if !page && !trusted.contains(&l.port) {
                if seen.page.undecided() { scan.waiting.push(l.port); }
                continue;
            }
            let shared = host != "localhost";
            // A proxy forwards to 127.0.0.1, so its name can't mean the program on ::1.
            let named = if page && ips.first() == Some(&V4) { named_url(seen, names, l.port, now).await } else { None };
            let url = named.unwrap_or_else(|| format!("http://{host}:{}/", l.port));
            let address = ips.first().map(IpAddr::to_string).unwrap_or_default();
            scan.servers.push(Server { seat, port: l.port, url, tool: tool_name(&l.command), address, shared });
        }
        scan
    }
}

/// The proxy's name for a port, only while the proxy answers with the page.
async fn named_url(seen: &mut Seen, names: &Names, port: u16, now: Instant) -> Option<String> {
    let (proxy, name) = (names.proxy?, names.by_port.get(&port)?.clone());
    let lookup = name.clone();
    let addrs = tauri::async_runtime::spawn_blocking(move || {
        let addrs = loopback_addrs(&lookup, proxy)?;
        crate::preview_probe::any_answers(&addrs).then_some(addrs)
    }).await.ok()??;
    if seen.named.as_ref().is_none_or(|(asked, _)| *asked != name) { seen.named = Some((name.clone(), Check::default())); }
    let (_, check) = seen.named.as_mut()?;
    if check.due(now) {
        let ips: Vec<IpAddr> = addrs.iter().map(SocketAddr::ip).collect();
        check.record(look(&name, proxy, &ips).await, now);
    }
    (check.answer == Some(Answer::Page)).then(|| format!("http://{name}:{proxy}/"))
}

/// The platform seam. None means this system can't list sockets, and announcements still work.
#[cfg(target_os = "macos")]
mod platform {
    use super::{parse_lsof, parse_procargs, Listener, Started};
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

    pub(super) fn started(pid: u32) -> Option<Started> {
        let mut name = [libc::CTL_KERN, libc::KERN_PROCARGS2, libc::c_int::try_from(pid).ok()?];
        // SAFETY: sysconf only reads a system constant.
        let mut size = usize::try_from(unsafe { libc::sysconf(libc::_SC_ARG_MAX) }).ok()?;
        let mut raw = vec![0u8; size];
        // SAFETY: the kernel writes at most "size" bytes into the buffer and reports how many.
        let failed = unsafe { libc::sysctl(name.as_mut_ptr(), 3, raw.as_mut_ptr().cast(), &mut size, std::ptr::null_mut(), 0) };
        if failed != 0 { return None; }
        parse_procargs(raw.get(..size)?)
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
    pub(super) fn started(_: u32) -> Option<super::Started> { None }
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
pub(crate) async fn preview_servers(window: tauri::Window, project: String, trusted: Vec<u16>) -> Option<Scan> {
    static FINDER: LazyLock<tokio::sync::Mutex<Finder>> = LazyLock::new(Default::default);
    if !crate::preview_probe::on_screen(&window, &project) { return None; }
    let home = window.path().home_dir().ok()?;
    let mut finder = FINDER.lock().await;
    let all = platform::listeners().await?;
    let (mut places, names, own) = tauri::async_runtime::spawn_blocking(move || {
        Some((Places::of(&project)?, Names::read(&home.join(".portless")), hub_ports()))
    }).await.ok()??;
    if let Some(checkout) = &places.checkout { places.trees = worktrees(checkout).await; }
    let around = Around { places: &places, names: &names, own: &own, trusted: &trusted };
    Some(finder.scan(&all, &around, Instant::now(), platform::cwd, platform::started).await)
}

/// Whether an address is one of Trantor's hubs. An announced address is otherwise taken at its word
/// and never asked: a login link or a seeding url must not be fetched by Trantor on its own.
pub(crate) fn own_address(url: &str) -> bool {
    tauri::Url::parse(url).is_ok_and(|url| url.host_str().is_some_and(crate::preview_probe::plain_host)
        && url.port_or_known_default().is_some_and(|port| hub_ports().contains(&port)))
}

#[tauri::command]
pub(crate) async fn preview_own_address(url: String) -> bool {
    own_address(&url)
}

#[cfg(test)]
#[path = "local_servers_tests.rs"]
mod tests;

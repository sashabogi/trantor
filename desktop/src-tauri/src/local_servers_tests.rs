use super::*;

/// Captured on macOS with the arguments platform::listeners uses: Python on a wildcard, on ::1 and
/// on 127.0.0.1, and node --inspect with its debug port.
const LSOF: &str = "p1493\ncAirPlay Receiver\nf6\ntIPv4\nn*:7000\nf7\ntIPv6\nn*:7000\nf8\ntIPv4\nn*:5000\nf9\ntIPv6\nn*:5000\n\
p2178\ncnode\nf13\ntIPv6\nn*:1355\np3536\ncpostgres\nf5\ntIPv4\nn127.0.0.1:55440\np3629\ncnode\nf12\ntIPv4\nn127.0.0.1:4088\n\
p8254\ncclaude.exe\nf69\ntIPv4\nn127.0.0.1:54448\np19956\ncPython\nf4\ntIPv6\nn*:48101\np19958\ncPython\nf3\ntIPv6\nn[::1]:48102\n\
p19960\ncPython\nf3\ntIPv4\nn127.0.0.1:48103\np19962\ncnode\nf14\ntIPv4\nn127.0.0.1:48105\nf16\ntIPv6\nn*:48104\n";

fn row(pid: u32, bind: &str, port: u16) -> Listener {
    Listener { pid, command: "node".into(), bind: bind.parse().unwrap(), port }
}

struct Temp(PathBuf);
impl Temp {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("trantor-servers-{name}-{}-{:x}", std::process::id(), rand::random::<u32>()));
        std::fs::create_dir_all(&dir).unwrap();
        Temp(std::fs::canonicalize(dir).unwrap())
    }
    fn dir(&self, name: &str) -> PathBuf {
        let dir = self.0.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}
impl Drop for Temp {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
}

#[test]
fn real_lsof_output_gives_process_address_and_port() {
    let all = parse_lsof(LSOF);
    assert_eq!(all.len(), 13);
    assert_eq!(all[0], Listener { pid: 1493, command: "AirPlay Receiver".into(), bind: "0.0.0.0".parse().unwrap(), port: 7000 });
    let of = |port: u16| all.iter().find(|l| l.port == port).unwrap();
    assert_eq!(of(48101).bind, "::".parse::<IpAddr>().unwrap());
    assert_eq!(of(48102).bind, V6);
    assert_eq!((of(48103).pid, of(48103).bind), (19960, V4));
    assert_eq!((of(48104).pid, of(48105).pid), (19962, 19962));
    assert!(parse_lsof("").is_empty() && parse_lsof("p1\ncx\nf3\ntIPv4\nn*:*\n").is_empty());
}

#[test]
fn servers_are_reached_through_loopback_only() {
    let all = parse_lsof(LSOF);
    let at = |port: u16| reach(all.iter().find(|l| l.port == port).unwrap(), &all).unwrap();
    assert_eq!(at(48101), (vec![V4, V6], "localhost".into()));
    assert_eq!(at(48102), (vec![V6], "localhost".into()));
    assert_eq!(at(48103), (vec![V4], "localhost".into()));
    assert_eq!(reach(&row(1, "192.168.1.4", 3000), &[]), None);
    assert_eq!(reach(&row(1, "127.0.0.2", 3000), &[]).unwrap().1, "127.0.0.2");
}

#[test]
fn two_programs_on_one_port_get_their_own_addresses() {
    let all = [row(1, "127.0.0.1", 3000), row(2, "::", 3000)];
    assert_eq!(reach(&all[0], &all), Some((vec![V4], "127.0.0.1".into())));
    assert_eq!(reach(&all[1], &all), Some((vec![V6], "[::1]".into())));
    let workers = [row(1, "::", 3000), row(2, "::", 3000)];
    assert_eq!(reach(&workers[1], &workers).unwrap().1, "localhost");
}

#[tokio::test]
async fn worktrees_outside_the_checkout_belong_to_the_project() {
    let t = Temp::new("trees");
    let repo = t.dir("dev/shop");
    let git = |args: &[&str]| assert!(std::process::Command::new("git").arg("-C").arg(&repo)
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"]).args(args).output().unwrap().status.success());
    git(&["init", "-q"]);
    git(&["commit", "-q", "--allow-empty", "-m", "one"]);
    git(&["worktree", "add", "-q", "../../elsewhere/fix"]);
    let mut places = Places::at("shop", Some(repo.clone()), t.0.join("wt/shop"), &t.0.join("dev"));
    let web = t.0.join("elsewhere/fix/web");
    assert_eq!(places.seat_of(&web), None);
    places.trees = worktrees(&repo).await;
    assert_eq!(places.seat_of(&web).as_deref(), Some("orchestrator"));
    assert_eq!(places.seat_of(&t.0.join("elsewhere/fixture")), None);
    // A project that is a folder of a larger repository doesn't claim the rest of it.
    assert!(worktrees(&t.dir("dev/shop/packages/a")).await.is_empty());
}

fn how(args: &[&str], env: &[&str]) -> Started {
    Started { args: args.iter().map(|a| a.to_string()).collect(), debug_env: env.iter().map(|e| e.to_string()).collect() }
}

#[test]
fn debuggers_and_login_callbacks_are_left_alone() {
    let at = |command: &str, port: u16| Listener { command: command.into(), ..row(1, "127.0.0.1", port) };
    let plain = how(&["node", "server.js"], &[]);
    assert!(!leave_alone(&at("node", 3000), &plain));
    assert!(leave_alone(&at("node", 9229), &plain) && leave_alone(&at("bun", 6499), &plain) && leave_alone(&at("Electron", 9222), &plain));
    // The debug port is left alone, and the page the same program serves is not.
    for how in [how(&["node", "--inspect=127.0.0.1:4555", "server.js"], &[]), how(&["next-server"], &["NODE_OPTIONS=--max-old-space-size=4096 --inspect-brk=4555"]),
        how(&["bun", "x.ts"], &["BUN_INSPECT=ws://localhost:4555/abc"]), how(&["python3", "-m", "debugpy", "--listen", "127.0.0.1:4555", "manage.py"], &[]),
        how(&["Electron", "--remote-debugging-port=4555", "."], &[]), how(&["java", "-agentlib:jdwp=transport=dt_socket,server=y,address=*:4555"], &[])] {
        assert!(leave_alone(&at("node", 4555), &how), "{how:?}");
        assert!(!leave_alone(&at("node", 3000), &how), "{how:?}");
    }
    assert!(leave_alone(&at("node", 3000), &how(&["node", "--inspect=0", "server.js"], &[])), "any port could be the debugger's");
    assert!(leave_alone(&at("Python", 3000), &how(&["python3", "/x/debugpy/adapter", "--port", "1"], &[])));
    assert!(leave_alone(&at("node", 8976), &how(&["node", "/x/bin/wrangler", "login"], &[])));
    assert!(leave_alone(&at("node", 3334), &how(&["node", "/x/bin/mcp-remote", "https://example.com"], &[])));
    assert!(!leave_alone(&at("node", 3000), &how(&["node", "/x/apps/login/server.js"], &[])));
}

#[test]
fn process_arguments_are_read_from_the_kernel_layout() {
    let mut raw = 2i32.to_ne_bytes().to_vec();
    raw.extend_from_slice(b"/opt/bin/node\0\0\0\0node\0server.js\0HOME=/x\0TOKEN=secret\0NODE_OPTIONS=--inspect=4555\0\0junk");
    assert_eq!(parse_procargs(&raw), Some(how(&["node", "server.js"], &["NODE_OPTIONS=--inspect=4555"])));
    assert_eq!(parse_procargs(&[1, 0]), None);
}

#[test]
fn a_refusal_is_asked_again_at_one_three_and_ten_minutes_then_never() {
    let start = Instant::now();
    let minutes = |n: u64| start + Duration::from_secs(n * 60);
    let mut check = Check::default();
    assert!(check.due(start) && check.undecided());
    check.record(Answer::NotPage, start);
    assert!(!check.due(start + Duration::from_secs(59)) && check.due(minutes(1)) && !check.undecided());
    check.record(Answer::Silent, minutes(1));
    assert!(!check.due(minutes(3)) && check.due(minutes(4)) && check.undecided());
    check.record(Answer::NotPage, minutes(4));
    assert!(!check.due(minutes(13)) && check.due(minutes(14)));
    check.record(Answer::Silent, minutes(14));
    assert!(!check.due(minutes(100_000)) && !check.undecided());
}

#[test]
fn a_server_belongs_to_the_checkout_or_worktree_it_runs_in() {
    let t = Temp::new("places");
    let (foo, seats) = (t.dir("dev/foo"), t.dir("bus/worktrees/foo"));
    let places = Places::at("foo", Some(foo.clone()), seats.clone(), &t.0.join("dev"));
    assert_eq!(places.seat_of(&foo).as_deref(), Some("orchestrator"));
    assert_eq!(places.seat_of(&foo.join("apps/web")).as_deref(), Some("orchestrator"));
    assert_eq!(places.seat_of(&foo.join(".claude/worktrees/agent-1")).as_deref(), Some("orchestrator"));
    assert_eq!(places.seat_of(&seats.join("codex-8/web")).as_deref(), Some("codex-8"));
    assert_eq!(places.seat_of(&seats), None);
    assert_eq!(places.seat_of(&t.0.join("dev/foobar")), None);
    assert_eq!(places.seat_of(&t.0.join("bus/worktrees/foobar/codex-8")), None);
    // Another project kept inside this one is not this one.
    let inner = t.dir("dev/foo/vendor/other/.trantor");
    std::fs::write(inner.join("project.json"), r#"{"id":"other"}"#).unwrap();
    assert_eq!(places.seat_of(&foo.join("vendor/other/web")), None);
    let holder = Places::at("dev", Some(t.0.join("dev")), seats, &t.0.join("dev"));
    assert_eq!(holder.seat_of(&foo), None);
    assert!(Places::of("../x").is_none());
}

#[test]
fn only_pages_are_offered() {
    let url = tauri::Url::parse("http://localhost:3000/").unwrap();
    let page = |status, kind, to, body| is_page(status, kind, to, body, &url);
    assert!(page(200, "text/html; charset=utf-8", None, "hi"));
    assert!(page(200, "", None, "\n<!DOCTYPE html><html>"));
    assert!(page(307, "", Some("/sign-in"), ""));
    assert!(page(302, "", Some("http://my-shop.localhost:1355/sign-in"), ""));
    assert!(!page(302, "", Some("https://accounts.example.com/"), ""));
    assert!(!page(200, "application/json", None, "{}"));
    // An app that has no "/" still loads its own script; a bare framework error is an API.
    assert!(page(404, "text/html", None, "<html><head><script src=\"/_next/x.js\"></script>"));
    assert!(!page(404, "text/html; charset=utf-8", None, "<pre>Cannot GET /</pre>"));
    // What node --inspect answers.
    assert!(!page(400, "text/html; charset=utf-8", None, "WebSockets request was expected"));
}

#[test]
fn proxy_names_are_read_and_bad_files_mean_none() {
    let t = Temp::new("names");
    let names = Names::read(&t.0);
    assert!(names.proxy.is_none() && names.by_port.is_empty());
    std::fs::write(t.0.join("proxy.port"), "1355").unwrap();
    std::fs::write(t.0.join("routes.json"), "[\n  {\n    \"hostname\": \"my-shop.localhost\",\n    \"port\": 4088,\n    \"pid\": 1494\n  }\n]").unwrap();
    let names = Names::read(&t.0);
    assert_eq!((names.proxy, names.by_port.get(&4088).map(String::as_str)), (Some(1355), Some("my-shop.localhost")));
    for bad in ["{", "{}", "null", "[1,{\"port\":\"x\"}]", "[{\"hostname\":\"example.com\",\"port\":4088}]"] {
        std::fs::write(t.0.join("routes.json"), bad).unwrap();
        std::fs::write(t.0.join("proxy.port"), "soon").unwrap();
        let names = Names::read(&t.0);
        assert!(names.proxy.is_none() && names.by_port.is_empty(), "{bad}");
    }
}

/// Real processes with their output in a file, as an agent starts them.
#[cfg(target_os = "macos")]
mod live {
    use super::*;
    use std::process::{Child, Command, Stdio};

    struct Running(Child);
    impl Drop for Running {
        fn drop(&mut self) { let _ = self.0.kill(); let _ = self.0.wait(); }
    }

    /// Below the range macOS hands out for "any port", which discovery leaves alone.
    fn free_port() -> u16 {
        loop {
            let port = rand::random_range(20_000..40_000);
            if ["127.0.0.1", "::1", "0.0.0.0"].iter().all(|ip| std::net::TcpListener::bind((*ip, port)).is_ok()) { return port; }
        }
    }

    /// Scans as the app does, at pretend times.
    struct Looking { finder: Finder, places: Places, names: Names, own: Vec<u16>, trusted: Vec<u16>, start: Instant }
    impl Looking {
        fn at(places: Places) -> Self {
            Looking { finder: Finder::default(), places, names: Names::default(), own: vec![], trusted: vec![], start: Instant::now() }
        }
        async fn after(&mut self, seconds: u64, all: &[Listener]) -> Scan {
            let around = Around { places: &self.places, names: &self.names, own: &self.own, trusted: &self.trusted };
            self.finder.scan(all, &around, self.start + Duration::from_secs(seconds), platform::cwd, platform::started).await
        }
    }
    fn gets(dir: &Path) -> usize { std::fs::read_to_string(dir.join("start.log")).unwrap().matches("\"GET /").count() }
    fn urls(scan: &Scan) -> Vec<String> { scan.servers.iter().map(|s| s.url.clone()).collect() }

    /// http.server looks up its own host name between bind and listen. On a machine
    /// with slow DNS (CI) that outlasts the wait below, so the lookup is stubbed.
    fn python(dir: &Path, args: &[&str]) -> Running {
        let log = std::fs::File::create(dir.join("start.log")).unwrap();
        let quick = dir.join(".quick");
        std::fs::create_dir_all(&quick).unwrap();
        std::fs::write(quick.join("sitecustomize.py"), "import socket\nsocket.getfqdn = lambda name='': name or 'localhost'\n").unwrap();
        Running(Command::new("python3").args(args).current_dir(dir).env("PYTHONPATH", &quick).stdin(Stdio::null())
            .stdout(log.try_clone().unwrap()).stderr(log).spawn().unwrap())
    }

    const API: &str = "import http.server,sys\nclass H(http.server.BaseHTTPRequestHandler):\n  def do_GET(s):\n    s.send_response(200);s.send_header('content-type',sys.argv[2]);s.end_headers();s.wfile.write(sys.argv[3].encode())\n\
http.server.HTTPServer(('127.0.0.1',int(sys.argv[1])),H).serve_forever()";

    async fn listening(ports: &[u16]) -> Vec<Listener> {
        for _ in 0..100 {
            let all = platform::listeners().await.expect("lsof runs");
            if ports.iter().all(|port| all.iter().any(|l| l.port == *port)) { return all; }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("servers did not start on {ports:?}");
    }

    #[tokio::test]
    async fn background_servers_are_found_and_only_pages_are_offered() {
        let t = Temp::new("live");
        let (checkout, seat, elsewhere) = (t.dir("dev/shop"), t.dir("wt/shop/codex-8/web"), t.dir("dev/shopping"));
        let places = Places::at("shop", Some(checkout.clone()), t.0.join("wt/shop"), &t.0.join("dev"));
        let ports: Vec<u16> = (0..4).map(|_| free_port()).collect();
        let text: Vec<String> = ports.iter().map(u16::to_string).collect();
        let web = python(&checkout, &["-m", "http.server", &text[0]]);
        let _six = python(&seat, &["-m", "http.server", &text[1], "--bind", "::1"]);
        let _api = python(&checkout, &["-c", API, &text[2], "application/json", "{}"]);
        let _other = python(&elsewhere, &["-m", "http.server", &text[3]]);
        let all = listening(&ports).await;
        let mut looking = Looking::at(places);
        // One look proves nothing: a login callback may be gone by the next one.
        let first = looking.after(0, &all).await;
        assert!(first.servers.is_empty() && first.waiting.contains(&ports[0]));
        looking.after(1, &all).await;
        assert_eq!(gets(&checkout), 0);
        let scan = looking.after(12, &all).await;
        let mut found: Vec<_> = scan.servers.iter().map(|s| (s.port, s.seat.as_str(), s.url.clone())).collect();
        found.sort();
        let mut wanted = vec![(ports[0], "orchestrator", format!("http://localhost:{}/", ports[0])), (ports[1], "codex-8", format!("http://localhost:{}/", ports[1]))];
        wanted.sort();
        assert_eq!(found, wanted);
        // One GET per process and port: a second scan asks nothing, and a stop is seen at once.
        looking.after(24, &all).await;
        assert_eq!(gets(&elsewhere), 0);
        assert_eq!(gets(&seat), 1);
        drop(web);
        let after = platform::listeners().await.unwrap();
        let scan = looking.after(36, &after).await;
        assert!(!scan.servers.iter().any(|s| s.port == ports[0]) && !scan.waiting.contains(&ports[0]));
        // The hub's port is never offered, even from inside the checkout.
        looking.own = vec![ports[1]];
        assert!(looking.after(48, &after).await.servers.is_empty());
    }

    #[tokio::test]
    async fn a_proxy_name_is_used_only_while_the_proxy_answers() {
        let t = Temp::new("proxy");
        let checkout = t.dir("dev/shop");
        let places = Places::at("shop", Some(checkout.clone()), t.0.join("wt/shop"), &t.0.join("dev"));
        let (port, proxy) = (free_port(), free_port());
        let _web = python(&checkout, &["-m", "http.server", &port.to_string()]);
        let front = python(&t.dir("proxy"), &["-c", API, &proxy.to_string(), "text/html", "<html>"]);
        let all = listening(&[port, proxy]).await;
        let mut looking = Looking::at(places);
        looking.names = Names { proxy: Some(proxy), by_port: HashMap::from([(port, "shop.localhost".to_owned())]) };
        looking.after(0, &all).await;
        assert_eq!(urls(&looking.after(12, &all).await), [format!("http://shop.localhost:{proxy}/")]);
        drop(front);
        assert_eq!(urls(&looking.after(24, &all).await), [format!("http://localhost:{port}/")]);
    }

    fn shop(t: &Temp) -> (PathBuf, Looking) {
        let checkout = t.dir("dev/shop");
        let places = Places::at("shop", Some(checkout.clone()), t.0.join("wt/shop"), &t.0.join("dev"));
        (checkout, Looking::at(places))
    }

    #[tokio::test]
    async fn an_early_refusal_is_not_final_and_an_announcement_needs_no_question() {
        let t = Temp::new("again");
        let (checkout, mut looking) = shop(&t);
        // Starts as an API and turns into a page once the file exists.
        let port = free_port();
        let code = API.replace("sys.argv[2]", "('text/html' if __import__('os').path.exists('ready') else 'application/json')");
        let _web = python(&checkout, &["-c", &code, &port.to_string(), "", "{}"]);
        let all = listening(&[port]).await;
        looking.after(0, &all).await;
        assert!(looking.after(12, &all).await.servers.is_empty());
        looking.trusted = vec![port];
        assert_eq!(urls(&looking.after(24, &all).await), [format!("http://localhost:{port}/")]);
        assert_eq!(gets(&checkout), 1, "an announced address is never fetched");
        looking.trusted = vec![];
        std::fs::write(checkout.join("ready"), "").unwrap();
        assert!(looking.after(36, &all).await.servers.is_empty());
        assert_eq!(urls(&looking.after(73, &all).await), [format!("http://localhost:{port}/")]);
        assert_eq!(gets(&checkout), 2);
    }

    #[tokio::test]
    async fn a_live_inspector_and_an_any_port_listener_are_never_connected_to() {
        let t = Temp::new("debug");
        let (checkout, mut looking) = shop(&t);
        // This listener would record a connection, as a one-shot login callback would.
        let trap = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        trap.set_nonblocking(true).unwrap();
        let debug = free_port();
        let _web = python(&checkout, &["-c", &format!("{API}\n"), &debug.to_string(), "text/html", "<html>", &format!("--inspect-port={debug}")]);
        let mut all = listening(&[debug]).await;
        let pid = all.iter().find(|l| l.port == debug).unwrap().pid;
        all.push(Listener { pid, command: "Python".into(), bind: V4, port: trap.local_addr().unwrap().port() });
        for seconds in [0, 12, 100, 1000] {
            let scan = looking.after(seconds, &all).await;
            assert!(scan.servers.is_empty() && scan.waiting.is_empty());
        }
        assert_eq!(gets(&checkout), 0);
        assert!(trap.accept().is_err(), "nobody connected");
    }

    #[tokio::test]
    async fn one_port_held_by_two_programs_is_two_servers() {
        let t = Temp::new("two");
        let (checkout, mut looking) = shop(&t);
        let port = free_port();
        let _four = python(&checkout, &["-m", "http.server", &port.to_string(), "--bind", "127.0.0.1"]);
        let _six = python(&t.dir("dev/shop/six"), &["-m", "http.server", &port.to_string(), "--bind", "::1"]);
        let mut all = listening(&[port]).await;
        for _ in 0..100 {
            if all.iter().filter(|l| l.port == port).count() == 2 { break; }
            tokio::time::sleep(Duration::from_millis(100)).await;
            all = listening(&[port]).await;
        }
        looking.after(0, &all).await;
        let scan = looking.after(12, &all).await;
        let mut found: Vec<_> = scan.servers.iter().map(|s| (s.url.as_str(), s.address.as_str(), s.shared)).collect();
        found.sort();
        assert_eq!(found, [(format!("http://127.0.0.1:{port}/").as_str(), "127.0.0.1", true), (format!("http://[::1]:{port}/").as_str(), "::1", true)]);
    }

    #[tokio::test]
    async fn an_https_server_is_not_offered_until_it_is_announced() {
        let t = Temp::new("tls");
        let (checkout, mut looking) = shop(&t);
        assert!(Command::new("openssl").args(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "k.pem", "-out", "c.pem", "-days", "2", "-subj", "/CN=localhost"])
            .current_dir(&checkout).output().unwrap().status.success());
        let port = free_port();
        let _web = python(&checkout, &["-c", "import http.server,ssl,sys\ns=http.server.HTTPServer(('127.0.0.1',int(sys.argv[1])),http.server.SimpleHTTPRequestHandler)\n\
c=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER);c.load_cert_chain('c.pem','k.pem')\ns.socket=c.wrap_socket(s.socket,server_side=True);s.serve_forever()", &port.to_string()]);
        let all = listening(&[port]).await;
        looking.after(0, &all).await;
        assert!(looking.after(12, &all).await.servers.is_empty());
    }
}

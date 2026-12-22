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

    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
    }

    fn python(dir: &Path, args: &[&str]) -> Running {
        let log = std::fs::File::create(dir.join("start.log")).unwrap();
        Running(Command::new("python3").args(args).current_dir(dir).stdin(Stdio::null())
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
        panic!("servers did not start");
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
        let mut finder = Finder::default();
        let mut scan = Scan::default();
        for _ in 0..3 {
            scan = finder.scan(&all, &places, &Names::default(), &[], platform::cwd).await;
            if scan.waiting.is_empty() { break; }
        }
        let mut found: Vec<_> = scan.servers.iter().map(|s| (s.port, s.seat.as_str(), s.url.clone())).collect();
        found.sort();
        let mut wanted = vec![(ports[0], "orchestrator", format!("http://localhost:{}/", ports[0])), (ports[1], "codex-8", format!("http://localhost:{}/", ports[1]))];
        wanted.sort();
        assert_eq!(found, wanted);
        // One GET per process and port: a second scan asks nothing, and a stop is seen at once.
        let asked = std::fs::read_to_string(checkout.join("start.log")).unwrap().matches("GET /").count();
        finder.scan(&all, &places, &Names::default(), &[], platform::cwd).await;
        assert_eq!(std::fs::read_to_string(checkout.join("start.log")).unwrap().matches("GET /").count(), asked);
        drop(web);
        let after = platform::listeners().await.unwrap();
        let scan = finder.scan(&after, &places, &Names::default(), &[], platform::cwd).await;
        assert!(!scan.servers.iter().any(|s| s.port == ports[0]) && !scan.waiting.contains(&ports[0]));
        // The hub's port is never offered, even from inside the checkout.
        let own = finder.scan(&after, &places, &Names::default(), &[ports[1]], platform::cwd).await;
        assert!(own.servers.is_empty());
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
        let names = Names { proxy: Some(proxy), by_port: HashMap::from([(port, "shop.localhost".to_owned())]) };
        let mut finder = Finder::default();
        let named = finder.scan(&all, &places, &names, &[], platform::cwd).await;
        assert_eq!(named.servers.iter().map(|s| s.url.clone()).collect::<Vec<_>>(), [format!("http://shop.localhost:{proxy}/")]);
        drop(front);
        let plain = finder.scan(&all, &places, &names, &[], platform::cwd).await;
        assert_eq!(plain.servers.iter().map(|s| s.url.clone()).collect::<Vec<_>>(), [format!("http://localhost:{port}/")]);
    }

    #[tokio::test]
    async fn an_announced_api_is_refused_and_a_page_is_not() {
        let t = Temp::new("announced");
        let (api, web) = (free_port(), free_port());
        let _api = python(&t.dir("a"), &["-c", API, &api.to_string(), "application/json", "{}"]);
        let _web = python(&t.dir("b"), &["-m", "http.server", &web.to_string()]);
        listening(&[api, web]).await;
        assert!(!announced_page(&format!("http://localhost:{api}/")).await);
        assert!(announced_page(&format!("http://127.0.0.1:{web}/")).await);
        assert!(!announced_page("http://example.com/").await);
    }
}

use super::*;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;

fn screenshot_rig() -> Rig {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let bus = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.agent-bus-out")
        .join(format!("app-shot-{}-{n}", std::process::id()));
    let fake = Arc::new(Fake::default());
    let rec = Arc::new(Rec::default());
    let core = BrowserCore::new(fake.clone(), rec.clone(), HostRules::in_memory(), FrameStore::in_memory(), CoreConfig::new(bus.clone()));
    Rig { core, fake, rec, bus }
}

#[test]
fn app_screenshot_main_ignores_project_and_browser_control() {
    let r = screenshot_rig();
    r.core.take_over("p");
    let a = r.core.handle_request(&json!({"id": 7, "op": "app_screenshot"}));
    let b = r.core.handle_request(&req("app_screenshot", json!({"window": "main"})));
    assert_eq!(a["ok"], true);
    assert_eq!(a["id"], 7);
    assert_eq!(b["ok"], true);
    assert_ne!(a["path"], b["path"]);
    assert_eq!(r.fake.last("app_snapshot").as_deref(), Some("app_snapshot main "));
    let path = PathBuf::from(a["path"].as_str().unwrap());
    assert!(path.starts_with(r.bus.join("app-shots")));
    assert_eq!(std::fs::read(&path).unwrap(), vec![0x89, b'P', b'N', b'G']);
    assert_eq!(std::fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
    std::fs::remove_dir_all(r.bus).unwrap();
}

#[test]
fn app_screenshot_validates_window_and_reports_missing_project_window() {
    let r = screenshot_rig();
    for window in [json!("wrong"), json!(2), Value::Null] {
        assert_eq!(r.core.handle_request(&req("app_screenshot", json!({"window": window})))["error"], "bad_request");
    }
    let missing = r.core.handle_request(&json!({"op": "app_screenshot", "window": "popout"}));
    assert_eq!(missing["error"], "bad_request");
    assert!(r.fake.calls().is_empty());
    let missing = r.core.handle_request(&req("app_screenshot", json!({"window": "popout", "project": "other"})));
    assert_eq!(missing["error"], "window_not_open");
    assert!(missing["message"].as_str().unwrap().contains("other"));
    let ok = r.core.handle_request(&req("app_screenshot", json!({"window": "popout"})));
    assert_eq!(ok["ok"], true);
    assert_eq!(r.fake.last("app_snapshot").as_deref(), Some("app_snapshot popout p"));
    std::fs::remove_dir_all(r.bus).unwrap();
}

#[test]
fn app_screenshot_socket_round_trip() {
    let r = screenshot_rig();
    let (mut client, server) = UnixStream::pair().unwrap();
    let core = r.core.clone();
    let worker = std::thread::spawn(move || super::super::super::socket::serve_connection(&core, server));
    client.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    client.write_all(b"{\"id\":\"snap\",\"op\":\"app_screenshot\",\"window\":\"popout\",\"project\":\"p\"}\n").unwrap();
    let mut reader = BufReader::new(client);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let response: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(response["id"], "snap");
    assert_eq!(response["ok"], true);
    assert_eq!(std::fs::read(response["path"].as_str().unwrap()).unwrap(), vec![0x89, b'P', b'N', b'G']);
    drop(reader);
    worker.join().unwrap();
    std::fs::remove_dir_all(r.bus).unwrap();
}

#[test]
fn app_screenshot_reports_write_failure() {
    let r = screenshot_rig();
    std::fs::create_dir_all(&r.bus).unwrap();
    std::fs::write(r.bus.join("app-shots"), "occupied").unwrap();
    let response = r.core.handle_request(&req("app_screenshot", json!({})));
    assert_eq!(response["error"], "write_failed");
    std::fs::remove_dir_all(r.bus).unwrap();
}

fn set_app_eval(r: &Rig, f: impl Fn(&str) -> String + Send + Sync + 'static) {
    *lock(&r.fake.app_eval) = Some(Box::new(f));
}

#[test]
fn app_window_validates_then_reaches_the_backend() {
    let r = screenshot_rig();
    for window in [json!("wrong"), json!(2), Value::Null] {
        assert_eq!(r.core.handle_request(&req("app_window", json!({"action": "fullscreen", "window": window})))["error"], "bad_request");
    }
    let missing = r.core.handle_request(&json!({"op": "app_window", "action": "focus", "window": "popout"}));
    assert_eq!(missing["error"], "bad_request");
    let bad = r.core.handle_request(&req("app_window", json!({"action": "minimize"})));
    assert_eq!(bad["error"], "bad_request");
    assert!(bad["message"].as_str().unwrap().contains("fullscreen"));
    let ok = r.core.handle_request(&json!({"id": 9, "op": "app_window", "action": "focus"}));
    assert_eq!(ok["ok"], true);
    assert_eq!(ok["id"], 9);
    assert_eq!(ok["window"], "main");
    assert_eq!(ok["action"], "focus");
    // the project a main-window verb was given is ignored, as app_screenshot's always was
    assert_eq!(r.fake.last("app_window").as_deref(), Some("app_window main  focus"));
    let full = r.core.handle_request(&req("app_window", json!({"action": "unfullscreen"})));
    assert_eq!(full["fullscreen"], false);
    let missing = r.core.handle_request(&req("app_window", json!({"action": "fullscreen", "window": "popout", "project": "other"})));
    assert_eq!(missing["error"], "window_not_open");
    let _ = std::fs::remove_dir_all(&r.bus);
}

#[test]
fn app_navigate_validates_the_screen_then_emits() {
    let r = screenshot_rig();
    let bad = r.core.handle_request(&req("app_navigate", json!({"screen": "bogus"})));
    assert_eq!(bad["error"], "bad_request");
    assert!(bad["message"].as_str().unwrap().contains("dashboard"));
    assert_eq!(r.core.handle_request(&req("app_navigate", json!({})))["error"], "bad_request");
    let ok = r.core.handle_request(&req("app_navigate", json!({"screen": "code", "project": "trantor"})));
    assert_eq!(ok["ok"], true);
    assert_eq!(ok["screen"], "code");
    assert_eq!(ok["project"], "trantor");
    assert_eq!(r.fake.last("app_navigate").as_deref(), Some("app_navigate code trantor"));
    // a lens without a project keeps the shell's active project
    let lens = r.core.handle_request(&json!({"id": 4, "op": "app_navigate", "lens": "board"}));
    assert_eq!(lens["ok"], true);
    assert_eq!(lens["screen"], "board");
    assert_eq!(r.fake.last("app_navigate").as_deref(), Some("app_navigate board "));
    let _ = std::fs::remove_dir_all(&r.bus);
}

#[test]
fn app_click_and_app_read_eval_in_the_window_webview() {
    let r = screenshot_rig();
    let both = r.core.handle_request(&req("app_click", json!({"name": "Side by side", "selector": "#x"})));
    assert_eq!(both["error"], "bad_request");
    assert_eq!(r.core.handle_request(&req("app_click", json!({})))["error"], "bad_request");
    let missing = r.core.handle_request(&req("app_read", json!({"window": "popout", "project": "other"})));
    assert_eq!(missing["error"], "window_not_open");
    let click = r.core.handle_request(&req("app_click", json!({"name": "Side by side"})));
    assert_eq!(click["ok"], true);
    assert_eq!(click["name"], "Side by side");
    let last_eval = r.fake.last("app_eval").unwrap();
    assert!(last_eval.starts_with("app_eval main "), "{last_eval}");
    assert!(last_eval.contains(r#"({"name":"Side by side","selector":null})"#), "{last_eval}");
    let read = r.core.handle_request(&req("app_read", json!({})));
    assert_eq!(read["ok"], true);
    assert_eq!(read["screen"], "code");
    assert_eq!(read["text"], "Trantor");
    assert!(r.fake.last("app_eval").unwrap().contains("data-screen"));
    // a popout click goes to the popout's own webview
    let pop = r.core.handle_request(&req("app_click", json!({"selector": "#back", "window": "popout"})));
    assert_eq!(pop["ok"], true);
    assert!(r.fake.last("app_eval").unwrap().starts_with("app_eval popout p "), "{:?}", r.fake.last("app_eval"));
    let _ = std::fs::remove_dir_all(&r.bus);
}

#[test]
fn app_click_reports_a_missing_element_and_read_a_missing_selector() {
    let r = screenshot_rig();
    set_app_eval(&r, |js| {
        if js.contains("data-screen") {
            r#"{"ok":false,"error":"not_found","message":"no element matches #gone in this window"}"#.into()
        } else {
            r#"{"ok":false,"error":"not_found","message":"no element is named \"Nope\" in this window"}"#.into()
        }
    });
    let click = r.core.handle_request(&req("app_click", json!({"name": "Nope"})));
    assert_eq!(click["error"], "not_found");
    assert!(click["message"].as_str().unwrap().contains("Nope"));
    let read = r.core.handle_request(&req("app_read", json!({"selector": "#gone"})));
    assert_eq!(read["error"], "not_found");
    assert!(read["message"].as_str().unwrap().contains("#gone"));
    // a script the webview never answers, or one that refuses, is explicit too
    set_app_eval(&r, |_| r#"not json"#.into());
    assert_eq!(r.core.handle_request(&req("app_click", json!({"name": "x"})))["error"], "timeout");
    set_app_eval(&r, |_| r#"{"ok":false,"error":"script_error","message":"boom"}"#.into());
    assert_eq!(r.core.handle_request(&req("app_read", json!({})))["error"], "bad_request");
    let _ = std::fs::remove_dir_all(&r.bus);
}

#[test]
fn app_click_ambiguity_names_the_candidates_and_fails_fast() {
    let r = screenshot_rig();
    let evals = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = evals.clone();
    set_app_eval(&r, move |_| {
        counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        r#"{"ok":false,"error":"ambiguous","message":"\"README.md\" matches 2 elements in this window: treeitem \"README.md\", tab \"README.md\""}"#.into()
    });
    let click = r.core.handle_request(&req("app_click", json!({"name": "README.md"})));
    // several equal matches keep their own error code and never ride the not-found retry window
    assert_eq!(click["error"], "ambiguous");
    assert!(click["message"].as_str().unwrap().contains("treeitem \"README.md\""));
    assert!(click["message"].as_str().unwrap().contains("tab \"README.md\""));
    assert_eq!(evals.load(std::sync::atomic::Ordering::SeqCst), 1, "ambiguity must fail on the first eval, not retry");
    let _ = std::fs::remove_dir_all(&r.bus);
}

#[test]
fn app_click_retries_while_the_shell_renders_what_navigate_asked_for() {
    let r = screenshot_rig();
    let tries = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = tries.clone();
    set_app_eval(&r, move |_| {
        let n = counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if n < 2 {
            r#"{"ok":false,"error":"not_found","message":"no element is named \"Side by side\" in this window"}"#.into()
        } else {
            r#"{"ok":true,"name":"Side by side"}"#.into()
        }
    });
    let click = r.core.handle_request(&req("app_click", json!({"name": "Side by side"})));
    assert_eq!(click["ok"], true);
    assert_eq!(click["name"], "Side by side");
    assert!(tries.load(std::sync::atomic::Ordering::SeqCst) >= 3);
    let _ = std::fs::remove_dir_all(&r.bus);
}

#[test]
fn app_control_round_trips_over_the_socket() {
    let r = screenshot_rig();
    let (mut client, server) = UnixStream::pair().unwrap();
    let core = r.core.clone();
    let worker = std::thread::spawn(move || super::super::super::socket::serve_connection(&core, server));
    client.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    client.write_all(b"{\"id\":\"nav\",\"op\":\"app_navigate\",\"screen\":\"code\",\"project\":\"p\"}\n").unwrap();
    let mut reader = BufReader::new(client);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let response: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(response["id"], "nav");
    assert_eq!(response["ok"], true);
    assert_eq!(response["screen"], "code");
    drop(reader);
    worker.join().unwrap();
    let _ = std::fs::remove_dir_all(&r.bus);
}

#[test]
fn app_screenshot_reports_webviews_left_out_of_a_partial_picture() {
    let r = screenshot_rig();
    let whole = r.core.handle_request(&req("app_screenshot", json!({"window": "main"})));
    assert_eq!(whole["ok"], true);
    assert!(whole.get("skipped").is_none() && whole.get("warning").is_none(), "{whole}");
    let partial = r.core.handle_request(&json!({"op": "app_screenshot", "window": "popout", "project": "partial"}));
    assert_eq!(partial["ok"], true, "{partial}");
    assert!(partial["skipped"][0].as_str().unwrap().contains("did not answer in time"));
    assert!(partial["warning"].as_str().unwrap().contains("see skipped"));
    assert_eq!(std::fs::read(partial["path"].as_str().unwrap()).unwrap(), vec![0x89, b'P', b'N', b'G']);
    std::fs::remove_dir_all(r.bus).unwrap();
}


#[test]
fn app_window_size_validates_dimensions_and_routes_restore() {
    let r = screenshot_rig();
    for size in [json!(""), json!("0x800"), json!("1100x0"), json!("-1x800"), json!("1.5x800"),
        json!("1100X800"), json!("01x800"), json!("4294967296x800"), json!("1x2x3"), json!(42), Value::Null] {
        let result = r.core.handle_request(&req("app_window", json!({"action": "size", "size": size})));
        assert_eq!(result["error"], "bad_request", "{size}");
    }
    assert!(r.fake.last("app_window_size").is_none());
    let result = r.core.handle_request(&req("app_window", json!({"action": "size", "size": "1100x800"})));
    assert_eq!(result["size"], json!([1100, 800]));
    assert_eq!(r.fake.last("app_window_size").as_deref(), Some("app_window_size main  Some((1100, 800))"));
    let result = r.core.handle_request(&req("app_window", json!({"action": "size", "size": "restore", "window": "popout"})));
    assert_eq!(result["window"], "popout");
    assert_eq!(r.fake.last("app_window_size").as_deref(), Some("app_window_size popout p None"));
    let missing = r.core.handle_request(&req("app_window", json!({"action": "size", "size": "1100x800", "window": "popout", "project": "absent"})));
    assert_eq!(missing["error"], "window_not_open");
    let bad = r.core.handle_request(&req("app_window", json!({"action": "focus", "size": "1100x800"})));
    assert_eq!(bad["error"], "bad_request");
}

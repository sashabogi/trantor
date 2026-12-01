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

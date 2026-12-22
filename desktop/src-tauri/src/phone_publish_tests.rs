use super::*;
use std::collections::VecDeque;
struct Mock {
    replies: Mutex<VecDeque<u16>>,
    calls: Mutex<Vec<(String, Value)>>,
}
impl Mock {
    fn new(codes: &[u16]) -> Self { Self { replies: Mutex::new(codes.iter().copied().collect()), calls: Mutex::default() } }
}
impl Publisher for Mock {
    async fn request(&self, _: &str, path: &str, body: Option<Value>) -> Result<(u16, Value), String> {
        self.calls.lock().unwrap().push((path.into(), body.unwrap_or(Value::Null)));
        Ok((self.replies.lock().unwrap().pop_front().unwrap_or(200), json!({"sequence":900,"snapshot":{"sequence":900}})))
    }
}
fn preview() -> Preview { Preview { seat: "codex-14".into(), url: "http://localhost:3000/".into(), title: "App".into(), port: None } }
#[test]
fn targets_are_local_and_keep_the_source() {
    let p = preview();
    assert!(valid_preview(&p));
    for url in ["https://example.com/", "file:///etc/passwd", "http://user:pass@localhost:3000/"] {
        assert!(!valid_preview(&Preview { url: url.into(), ..preview() }));
    }
    for url in ["http://my-shop.localhost:1355/", "http://[::1]:3000/", "https://127.0.0.2:3000/"] {
        assert!(valid_preview(&Preview { url: url.into(), ..preview() }), "{url}");
    }
    // The desktop sends the named address with its port; a terminal announces the plain one.
    let named: Preview = serde_json::from_value(json!({"seat":"orchestrator","url":"http://my-shop.localhost:1355/","title":"App","port":3000})).unwrap();
    assert!(same_server(&named, &p));
    assert!(!same_server(&named, &Preview { url: "http://localhost:3001/".into(), ..preview() }));
    phone_preview_targets("front-page-test".into(), vec![Preview { url: "http://localhost:3000/login?token=once#x".into(), ..preview() }]).unwrap();
    assert_eq!(crate::lock_or_recover(&INPUTS).remove("front-page-test").unwrap()[0].url, "http://localhost:3000/", "a one-time link is never captured");
    let body = target_body("demo", "phone-1", &p, "Mac").unwrap();
    assert_eq!(body["port"], 3000);
    assert_eq!(body["seat"], "codex-14");
    assert_eq!(body["project"], "demo");
}
#[tokio::test]
async fn snapshot_re_registers_after_hub_restart_and_preserves_capture_time() {
    let hub = Mock::new(&[404, 200, 200]);
    let target = target_body("demo", "phone-1", &preview(), "Mac").unwrap();
    publish_frame(&hub, &target, 7, 123, b"\x89PNG\r\n\x1a\nframe".to_vec()).await.unwrap();
    let calls = hub.calls.lock().unwrap();
    assert_eq!(calls.iter().map(|c| c.0.as_str()).collect::<Vec<_>>(), ["/phone/preview/snapshot", "/phone/preview/target", "/phone/preview/snapshot"]);
    assert_eq!(calls[0].1, calls[2].1);
    assert_eq!(calls[2].1["sequence"], 7);
    assert_eq!(calls[2].1["capturedAt"], 123);
}
#[tokio::test]
async fn oversized_frames_and_non_png_never_leave_the_desktop() {
    let hub = Mock::new(&[]);
    for bytes in [vec![0; IMAGE_CAP + 1], b"not png".to_vec()] {
        assert!(publish_frame(&hub, &json!({}), 1, 123, bytes).await.is_err());
    }
    assert!(hub.calls.lock().unwrap().is_empty());
}
#[tokio::test]
async fn rejection_is_not_retried_unchanged() {
    for code in [400, 403, 413, 429] {
        let hub = Mock::new(&[code]);
        assert!(publish_frame(&hub, &json!({}), 1, 123, b"\x89PNG\r\n\x1a\nframe".to_vec()).await.is_err());
        assert_eq!(hub.calls.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn changes_retry_a_conflict_from_the_hub_sequence_and_publish_empty_views() {
    let hub = Mock::new(&[409, 200, 200]);
    let body = json!({"project":"demo","machine":"Mac","worktree":"/demo","scopeId":"project","sequence":2,"capturedAt":123,"files":[]});
    assert_eq!(publish_changes(&hub, body).await.unwrap(), 901);
    let calls = hub.calls.lock().unwrap();
    assert_eq!(calls[1].0, "/phone/changes?project=demo");
    assert_eq!(calls[2].1["sequence"], 901);
    assert_eq!(calls[2].1["files"], json!([]));
    assert_eq!(calls[2].1["capturedAt"], 123);
}

#[tokio::test]
async fn snapshot_recovers_sequence_conflicts_without_restamping_old_bytes() {
    let hub = Mock::new(&[409, 200, 200]);
    let target = target_body("demo", "phone-1", &preview(), "Mac").unwrap();
    assert_eq!(publish_frame(&hub, &target, 1, 123, b"\x89PNG\r\n\x1a\nframe".to_vec()).await.unwrap(), 901);
    let calls = hub.calls.lock().unwrap();
    assert_eq!(calls[1].0, "/phone/preview/snapshot?project=demo&id=phone-1");
    assert_eq!(calls[2].1["capturedAt"], 123);
    assert_eq!(calls[2].1["sequence"], 901);
}

#[test]
fn projects_at_work_are_published_first_and_the_list_fits_the_hub() {
    let projects: Vec<String> = (0..40).map(|n| format!("a{n:02}")).chain(["zebra".into(), "yak".into()]).collect();
    let rows = "zebra\torch\t__orch__\tw1:p1\nyak\thelper\tlogs\tw2:p1\n";
    let order = changes_order(projects, rows);
    assert_eq!(order.len(), CHANGES_PROJECTS);
    assert_eq!(order[0], "zebra");
    assert_eq!(order[1], "a00");
    assert!(!order.contains(&"yak".to_string()));
}

use super::*;

struct TestHub {
    replies: Mutex<VecDeque<Result<(u16, Value), String>>>,
    calls: Mutex<Vec<(String, Option<Value>)>>,
}
impl TestHub {
    fn new(replies: Vec<Value>) -> Self {
        Self { replies: Mutex::new(replies.into_iter().map(|v| Ok((200, v))).collect()), calls: Mutex::new(Vec::new()) }
    }
}
impl Hub for TestHub {
    async fn request(&self, _method: &str, path: &str, body: Option<Value>) -> Result<(u16, Value), String> {
        self.calls.lock().unwrap().push((path.into(), body));
        self.replies.lock().unwrap().pop_front().expect("unexpected request")
    }
}
fn turn(idx: usize, text: &str) -> Value {
    json!({"idx":idx, "role":"assistant", "blocks":[{"text":text}]})
}
fn mirror() -> Mirror {
    Mirror { session: "s".into(), total: 3, turns: vec![turn(0, "a"), turn(1, "b"), turn(2, "c")], dirty: true, ..Mirror::default() }
}

#[tokio::test]
async fn reconnect_preserves_acknowledged_window() {
    let hub = TestHub::new(vec![json!({"have":3}), json!({"session":"s","have":3}), json!({"have":3})]);
    let mut m = mirror();
    m.publish("p", &hub, &AtomicBool::new(true)).await.unwrap();
    m.reconnected(2);
    m.publish("p", &hub, &AtomicBool::new(true)).await.unwrap();
    let calls = hub.calls.lock().unwrap();
    assert!(calls[1].0.contains("cursor=1"));
    assert_eq!(calls[2].1.as_ref().unwrap()["turns"], json!([]));
    assert!(!m.dirty);
}

#[tokio::test]
async fn hub_restart_recovers_the_window() {
    let hub = TestHub::new(vec![json!({"have":3}), json!({"session":"","have":0}), json!({"have":3})]);
    let mut m = mirror();
    m.publish("p", &hub, &AtomicBool::new(true)).await.unwrap();
    m.reconnected(2);
    m.publish("p", &hub, &AtomicBool::new(true)).await.unwrap();
    assert_eq!(hub.calls.lock().unwrap()[2].1.as_ref().unwrap()["turns"], json!(m.turns));
    assert!(!m.dirty);
}

#[tokio::test]
async fn changing_an_old_turn_does_not_resend_the_unchanged_suffix() {
    let hub = TestHub::new(vec![json!({"have":3}), json!({"have":3})]);
    let mut m = mirror();
    m.publish("p", &hub, &AtomicBool::new(true)).await.unwrap();
    m.turns[0] = turn(0, "answered");
    m.dirty = true;
    m.publish("p", &hub, &AtomicBool::new(true)).await.unwrap();
    assert_eq!(hub.calls.lock().unwrap()[1].1.as_ref().unwrap()["turns"], json!([turn(0, "answered")]));
}

#[tokio::test]
async fn initial_window_is_bounded_and_only_successful_chunks_are_acknowledged() {
    let hub = TestHub::new(vec![json!({"have":1}), json!({"have":2}), json!({"have":3})]);
    let mut m = mirror();
    m.turns = (0..3).map(|idx| turn(idx, &"x".repeat(40_000))).collect();
    for expected in 1..=3 {
        m.publish("p", &hub, &AtomicBool::new(true)).await.unwrap();
        assert_eq!(m.published.len(), expected);
        assert_eq!(m.dirty, expected < 3);
    }
    for (_, payload) in hub.calls.lock().unwrap().iter() {
        let payload = payload.as_ref().unwrap();
        assert_eq!(payload["turns"].as_array().unwrap().len(), 1);
        assert!(payload.to_string().len() < PUBLISH_BYTES);
    }
}

#[tokio::test]
async fn failed_upload_retries_the_same_delta() {
    let hub = TestHub::new(vec![json!({"have":3})]);
    hub.replies.lock().unwrap().push_front(Err("timeout".into()));
    let mut m = mirror();
    assert!(m.publish("p", &hub, &AtomicBool::new(true)).await.is_err());
    assert!(m.published.is_empty());
    assert!(m.dirty);
    m.publish("p", &hub, &AtomicBool::new(true)).await.unwrap();
    let calls = hub.calls.lock().unwrap();
    assert_eq!(calls[0].1, calls[1].1);
}

#[tokio::test]
async fn failed_cursor_probe_keeps_the_acknowledged_state_for_retry() {
    let hub = TestHub::new(vec![json!({"have":3})]);
    let mut m = mirror();
    m.publish("p", &hub, &AtomicBool::new(true)).await.unwrap();
    hub.replies.lock().unwrap().push_back(Err("offline".into()));
    m.reconnected(2);
    assert!(m.publish("p", &hub, &AtomicBool::new(true)).await.is_err());
    assert_eq!(m.have, 3);
    assert_eq!(m.published.len(), 3);
    assert!(m.verify_have && m.dirty);
}

#[tokio::test]
async fn one_oversized_turn_still_makes_progress() {
    let hub = TestHub::new(vec![json!({"have":1}), json!({"have":2})]);
    let mut m = mirror();
    m.total = 2;
    m.turns = vec![turn(0, &"x".repeat(PUBLISH_BYTES * 2)), turn(1, "small")];
    m.publish("p", &hub, &AtomicBool::new(true)).await.unwrap();
    assert_eq!(m.have, 1);
    assert!(m.dirty);
    m.publish("p", &hub, &AtomicBool::new(true)).await.unwrap();
    assert!(!m.dirty);
    assert_eq!(hub.calls.lock().unwrap()[1].1.as_ref().unwrap()["turns"], json!([turn(1, "small")]));
}

#[tokio::test]
async fn rebind_publishes_new_session_before_transcript_exists() {
    let hub = TestHub::new(vec![json!({"have":3}), json!({"have":0})]);
    let mut m = mirror();
    m.publish("demo", &hub, &AtomicBool::new(true)).await.unwrap();
    let missing = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../.agent-bus-out")
        .join(format!("missing-transcript-{}-{}", std::process::id(), epoch_millis()));
    assert!(!missing.exists());
    assert!(m.read("next-session", &missing).is_err());
    m.observe_agent("next-session", "codex");
    m.publish("demo", &hub, &AtomicBool::new(true)).await.unwrap();
    let calls = hub.calls.lock().unwrap();
    let payload = calls[1].1.as_ref().unwrap();
    assert_eq!(payload["session"], "next-session");
    assert_eq!(payload["meta"]["agent"], "codex");
    assert_eq!(payload["turns"], json!([]));
    assert_eq!(payload["total"], 0);
    assert!(m.published.is_empty());
}

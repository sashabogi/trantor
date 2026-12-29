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


// The phone receives only these result facts on each ordinary tool block:
// {"kind":"tool","tool":"Bash","tool_id":"b","text":"check",
//  "say":"Checking the app file","done":true,"failed":true,"error":"Permission denied"}

// Pending calls omit done/failed/error; successful calls omit error. AskUserQuestion
// additionally keeps its existing answer field. No preview or full output is sent.
#[tokio::test]
async fn late_tool_result_republishes_its_turn_with_only_completion_facts() {
    use std::io::Write;
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.agent-bus-out")
        .join(format!("chat-result-{}-{}", std::process::id(), epoch_millis()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("transcript.jsonl");
    let call = json!({"type":"assistant", "message":{"role":"assistant", "content":[
        {"type":"tool_use", "id":"b", "name":"Bash", "input":{"command":"check", "description":"Checking the app file"}}
    ]}});
    std::fs::write(&path, format!("{call}\n")).unwrap();
    let hub = TestHub::new(vec![json!({"have":1}), json!({"have":1})]);
    let mut m = Mirror::default();
    let on = AtomicBool::new(true);
    m.read("sid", &path).unwrap();
    m.publish("demo", &hub, &on).await.unwrap();
    assert!(m.turns[0]["blocks"][0].get("done").is_none());
    let result = json!({"type":"user", "message":{"role":"user", "content":[
        {"type":"tool_result", "tool_use_id":"b", "is_error":false, "content":"Exit code 1\n\nPermission denied\nprivate output stays here"}
    ]}});
    writeln!(std::fs::OpenOptions::new().append(true).open(&path).unwrap(), "{result}").unwrap();
    m.read("sid", &path).unwrap();
    m.publish("demo", &hub, &on).await.unwrap();
    let calls = hub.calls.lock().unwrap();
    let sent = &calls[1].1.as_ref().unwrap()["turns"];
    assert_eq!(sent.as_array().unwrap().len(), 1);
    assert_eq!(sent[0]["idx"], 0);
    assert_eq!(sent[0]["blocks"][0], json!({"kind":"tool", "tool":"Bash", "tool_id":"b", "text":"check",
        "tool_kind":"command", "say":"Checking the app file", "done":true, "failed":true, "error":"Permission denied"}));
    assert!(!sent.to_string().contains("private output"));
    assert!(!m.dirty);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn completion_facts_cover_success_failure_limits_and_redaction() {
    let mut block = json!({"kind":"tool", "tool":"REPL", "tool_id":"r"});
    let mut result = chat::ChatToolResult { tool_id:"r".into(), ok:false,
        preview:format!("\nExit code 1\n  {}\nmore output", "界".repeat(350)), exit_code:None, duration_ms:None };
    attach_result(&mut block, &result);
    assert_eq!(block["error"].as_str().unwrap().chars().count(), 300);
    result.preview = format!("Access refused: {}{}", "sk-", "a".repeat(30));
    attach_result(&mut block, &result);
    assert!(block["error"].as_str().unwrap().contains("[REDACTED:"));
    assert!(!block.to_string().contains(&"a".repeat(30)));
    result.ok = true;
    result.exit_code = Some(7);
    attach_result(&mut block, &result);
    assert_eq!(block["failed"], true);
    result.exit_code = Some(0);
    attach_result(&mut block, &result);
    assert_eq!(block["failed"], false);
    assert_eq!(block["done"], true);
    assert!(block.get("error").is_none());
    assert!(block.get("preview").is_none());
    result.ok = false;
    result.preview = "\n Exit code 1\n".into();
    attach_result(&mut block, &result);
    assert!(block.get("error").is_none());
    block["tool"] = json!("AskUserQuestion");
    result.preview = "Option A".into();
    attach_result(&mut block, &result);
    assert_eq!(block["answer"], "Option A");
}


#[test]
fn mirrored_descriptions_and_nested_inputs_use_the_existing_secret_check() {
    let secret = format!("{}{}", "ghp_", "b".repeat(30));
    let mut turn = json!({"blocks":[{"kind":"tool", "say": format!("Checking {secret}"),
        "text": format!("curl {secret}"), "ask":[{"question": format!("Use {secret}?")}]}]});
    redact_mirror_text(&mut turn);
    assert!(!turn.to_string().contains(&secret));
    assert!(turn["blocks"][0]["say"].as_str().unwrap().contains("[REDACTED:"));
}

// #18754: what a working Claude session waits for is a state of its own.
#[tokio::test]
async fn a_retry_is_sent_when_it_changes_and_goes_when_the_session_moves_on() {
    use crate::api_retry::{Cause, Retry};
    let at = |attempt| Some(Retry { cause: Cause::Connection, attempt, of: 10 });
    let hub = TestHub::new(vec![json!({"have":3}); 6]);
    let on = AtomicBool::new(true);
    let mut m = mirror();
    m.agent = "claude".into();
    m.working = Some(true);
    for found in [None, at(1), at(1), at(2), at(2), None, None, at(3)] {
        m.observe_retry(|| found);
        m.publish("p", &hub, &on).await.unwrap();
    }
    // It stopped working: nothing is read, and what was said is taken back.
    m.working = Some(false);
    m.observe_retry(|| panic!("a session that does not work is not read"));
    m.publish("p", &hub, &on).await.unwrap();
    let calls = hub.calls.lock().unwrap();
    let sent: Vec<&Value> = calls.iter().map(|(_, body)| body.as_ref().unwrap()).collect();
    let line = |attempt: u32| json!({"cause":"connection", "attempt":attempt, "of":10});
    assert_eq!(sent.iter().map(|body| body["meta"]["retry"].clone()).collect::<Vec<_>>(),
        [Value::Null, line(1), line(2), Value::Null, line(3), Value::Null]);
    assert!(sent[1..].iter().all(|body| body["turns"] == json!([])), "no turn is sent again for it");
    assert_eq!(sent[4]["meta"]["working"], true);
    assert_eq!(sent[5]["meta"]["working"], false);
}

#[test]
fn only_a_working_claude_session_is_read_for_a_retry() {
    for (agent, working) in [("codex", Some(true)), ("", Some(true)), ("claude", None), ("claude", Some(false))] {
        let mut m = Mirror { agent: agent.into(), working, ..Mirror::default() };
        m.observe_retry(|| panic!("{agent} {working:?} was read"));
        assert!(!m.dirty && m.retry.is_none());
    }
}

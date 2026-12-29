use super::*;
use std::sync::Arc;

type Replies = VecDeque<Result<(u16, Value), String>>;
struct FakeHub {
    replies: Mutex<Replies>,
    requests: Mutex<Vec<(String, String, Option<Value>)>>,
    order: Arc<Mutex<Vec<String>>>,
}
impl FakeHub {
    fn new(replies: Vec<(u16, Value)>) -> Self {
        Self {
            replies: Mutex::new(replies.into_iter().map(Ok).collect()),
            requests: Mutex::new(Vec::new()),
            order: Arc::new(Mutex::new(Vec::new())),
        }
    }
}
impl Hub for FakeHub {
    async fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Result<(u16, Value), String> {
        self.order.lock().unwrap().push(path.into());
        self.requests
            .lock()
            .unwrap()
            .push((method.into(), path.into(), body));
        self.replies
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected hub request")
    }
}

fn turn(idx: usize, text: &str) -> Value {
    json!({"idx": idx, "role": "assistant", "blocks": [{"kind": "text", "text": text, "tool": null}]})
}
fn mirror() -> Mirror {
    Mirror {
        session: "sid".into(),
        total: 2,
        turns: vec![turn(0, "first"), turn(1, "second")],
        dirty: true,
        ..Mirror::default()
    }
}
fn claim() -> Value {
    json!({"ok": true, "prompt": {"id": "prompt-1", "project": "trantor", "text": "full claimed text"}})
}

#[tokio::test]
async fn publishes_whole_then_delta_and_replaces_growing_turn() {
    let hub = FakeHub::new(vec![
        (200, json!({"have":2})),
        (200, json!({"have":3})),
        (200, json!({"have":3})),
    ]);
    let mut mirror = mirror();
    let on = AtomicBool::new(true);
    mirror.publish("trantor", &hub, &on).await.unwrap();
    mirror.turns.push(turn(2, "third"));
    mirror.total = 3;
    mirror.dirty = true;
    mirror.publish("trantor", &hub, &on).await.unwrap();
    mirror.turns[2] = turn(2, "third continued");
    mirror.dirty = true;
    mirror.publish("trantor", &hub, &on).await.unwrap();
    let requests = hub.requests.lock().unwrap();
    assert_eq!(
        requests[0].2.as_ref().unwrap()["turns"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        requests[1].2.as_ref().unwrap()["turns"],
        json!([turn(2, "third")])
    );
    assert_eq!(
        requests[2].2.as_ref().unwrap()["turns"],
        json!([turn(2, "third continued")])
    );
}

#[tokio::test]
async fn have_zero_resends_window_and_failed_publish_remains_dirty() {
    let hub = FakeHub::new(vec![(200, json!({"have":0})), (200, json!({"have":2}))]);
    let mut mirror = mirror();
    mirror.have = 1;
    mirror.published = vec![turn(0, "first")];
    mirror
        .publish("trantor", &hub, &AtomicBool::new(true))
        .await
        .unwrap();
    let requests = hub.requests.lock().unwrap();
    assert_eq!(
        requests[0].2.as_ref().unwrap()["turns"],
        json!([turn(1, "second")])
    );
    assert_eq!(
        requests[1].2.as_ref().unwrap()["turns"],
        json!(mirror.turns)
    );
    drop(requests);
    let failing = FakeHub::new(vec![(503, json!({"error":"offline"}))]);
    mirror.dirty = true;
    assert!(mirror
        .publish("trantor", &failing, &AtomicBool::new(true))
        .await
        .is_err());
    assert!(mirror.dirty);
}

#[tokio::test]
async fn claim_precedes_delivery_and_ack_uses_claim_text() {
    let hub = FakeHub::new(vec![(200, claim()), (200, json!({"ok":true}))]);
    let order = hub.order.clone();
    let body = claim_and_deliver(
        &hub,
        "host",
        "trantor",
        json!("prompt-1"),
        &AtomicBool::new(true),
        move |text| async move {
            assert_eq!(text["text"], "full claimed text");
            order.lock().unwrap().push("herdr".into());
            panes::prompt_delivery(Ok(herdr::PromptOutcome::Delivered))
        },
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        body,
        json!({"id":"prompt-1", "host":"host", "outcome":"delivered", "error":null})
    );
    ack(&hub, body).await.unwrap();
    assert_eq!(
        *hub.order.lock().unwrap(),
        vec!["/session/prompt/claim", "herdr", "/session/prompt/ack"]
    );
}

#[tokio::test]
async fn competing_claim_is_skipped_without_delivery_or_ack() {
    let hub = FakeHub::new(vec![(409, json!({"error":"already claimed"}))]);
    let result = claim_and_deliver(
        &hub,
        "host",
        "trantor",
        json!("prompt-1"),
        &AtomicBool::new(true),
        |_| async { panic!("unclaimed prompt delivered") },
    )
    .await
    .unwrap();
    assert!(result.is_none());
    assert_eq!(hub.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn off_switch_prevents_publish_claim_and_delivery() {
    let hub = FakeHub::new(vec![]);
    let off = AtomicBool::new(false);
    let mut mirror = mirror();
    mirror.publish("trantor", &hub, &off).await.unwrap();
    assert!(mirror.dirty);
    assert!(claim_and_deliver(
        &hub,
        "host",
        "trantor",
        json!("prompt-1"),
        &off,
        |_| async { panic!("disabled relay delivered") }
    )
    .await
    .unwrap()
    .is_none());
    assert!(hub.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn mismatched_claim_never_types_into_a_different_project() {
    let mut response = claim();
    response["prompt"]["project"] = json!("another-project");
    let hub = FakeHub::new(vec![(200, response)]);
    let body = claim_and_deliver(
        &hub,
        "host",
        "trantor",
        json!("prompt-1"),
        &AtomicBool::new(true),
        |_| async { panic!("mismatched claim delivered") },
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(body["outcome"], "not_ready");
    assert!(body["error"].as_str().unwrap().contains("invalid prompt"));
}

#[tokio::test]
async fn every_herdr_outcome_maps_to_ack_and_preserves_composer_reason() {
    use herdr::PromptOutcome::*;
    for (outcome, expected) in [
        (Delivered, "delivered"),
        (Blocked, "blocked"),
        (NotReady, "not_ready"),
        (Stalled, "sent"),   // #13913: herdr typed it; the agent just hasn't reacted yet
        (NoAgent, "no_agent"),
    ] {
        let hub = FakeHub::new(vec![(200, claim())]);
        let body = claim_and_deliver(
            &hub,
            "host",
            "trantor",
            json!("prompt-1"),
            &AtomicBool::new(true),
            |_| async move { panes::prompt_delivery(Ok(outcome)) },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(body["outcome"], expected);
        assert_eq!(body["error"].is_null(), expected == "delivered");
    }
    let failed = panes::prompt_delivery(Err("socket disconnected".into()));
    assert_eq!(failed.outcome, "stalled");
    assert_eq!(failed.error.as_deref(), Some("socket disconnected"));
}

fn scratch(name: &str) -> PathBuf {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../.agent-bus-out")
        .join(format!("remote-{}-{name}", std::process::id()));
    std::fs::create_dir_all(&path).unwrap();
    path
}
fn row(text: &str) -> String {
    format!("{}\n", json!({"type":"user", "message":{"content":text}}))
}

#[test]
fn tails_only_changed_bytes_and_resets_on_session_switch_or_truncation() {
    let dir = scratch("tail");
    let path = dir.join("transcript.jsonl");
    let raw = format!("{}{}{}", row("hello"), json!({"type":"progress"}), "\n");
    std::fs::write(&path, &raw).unwrap();
    let mut mirror = Mirror::default();
    assert!(mirror.read("s1", &path).unwrap());
    assert_eq!(mirror.total, 1, "idx counts decoded turns, not raw rows");
    assert!(!mirror.read("s1", &path).unwrap());
    std::fs::write(&path, format!("{}{}", raw, row("next"))).unwrap();
    mirror.read("s1", &path).unwrap();
    assert_eq!(mirror.total, 2);
    assert_eq!(mirror.turns[1]["idx"], 1);
    mirror.have = 2;
    mirror.read("s2", &path).unwrap();
    assert_eq!(mirror.have, 0);
    assert_eq!(mirror.total, 2);
    std::fs::write(&path, row("new")).unwrap();
    mirror.read("s2", &path).unwrap();
    assert_eq!(mirror.total, 1);
    assert_eq!(mirror.turns[0]["blocks"][0]["text"], "new");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn partial_rows_and_four_hundred_turn_window_keep_full_decoded_indices() {
    let dir = scratch("window");
    let path = dir.join("transcript.jsonl");
    let raw = (0..405)
        .map(|i| row(&format!("message {i}")))
        .collect::<String>();
    let partial = row("tail");
    std::fs::write(&path, format!("{}{}", raw, partial.trim_end())).unwrap();
    let mut mirror = Mirror::default();
    mirror.read("sid", &path).unwrap();
    assert_eq!(mirror.total, 405);
    assert_eq!(mirror.turns.len(), 400);
    assert_eq!(mirror.turns[0]["idx"], 5);
    std::fs::write(&path, format!("{raw}{partial}")).unwrap();
    mirror.read("sid", &path).unwrap();
    assert_eq!(mirror.total, 406);
    assert_eq!(mirror.turns.last().unwrap()["idx"], 405);
    assert_eq!(
        mirror.payload("trantor", true)["turns"]
            .as_array()
            .unwrap()
            .len(),
        400
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn preference_defaults_on_persists_and_preserves_hub_config() {
    let dir = scratch("preference");
    let path = dir.join("config.json");
    assert!(preference(&read_config(&path).unwrap()));
    std::fs::write(
        &path,
        r#"{"url":"http://hub","hubs":{"trantor":"http://pin"}}"#,
    )
    .unwrap();
    save_preference(&path, false).unwrap();
    let config = read_config(&path).unwrap();
    assert!(!preference(&config));
    assert_eq!(config["hubs"]["trantor"], "http://pin");
    save_preference(&path, true).unwrap();
    assert!(preference(&read_config(&path).unwrap()));
    assert_eq!(
        queued_path("a & b").unwrap(),
        "/session/prompts?project=a+%26+b&status=queued"
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn reconnect_probes_cursor_without_resending_unchanged_transcript() {
    let hub = FakeHub::new(vec![(200, json!({"have":2})), (200, json!({"session":"sid", "have":2})), (200, json!({"have":2}))]);
    let on = AtomicBool::new(true);
    let mut mirror = mirror();
    mirror.reconnected(1);
    mirror.publish("trantor", &hub, &on).await.unwrap();
    mirror.reconnected(1);
    mirror.publish("trantor", &hub, &on).await.unwrap();
    assert_eq!(
        hub.requests.lock().unwrap().len(),
        1,
        "same connection does no extra work"
    );
    mirror.reconnected(2);
    mirror.publish("trantor", &hub, &on).await.unwrap();
    let requests = hub.requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert!(requests[1].1.contains("cursor=1"));
    assert_eq!(
        requests[2].2.as_ref().unwrap()["turns"],
        json!([])
    );
}

#[tokio::test]
async fn disabling_while_claim_is_in_flight_acks_without_delivering() {
    struct DisablingHub<'a> {
        hub: FakeHub,
        on: &'a AtomicBool,
    }
    impl Hub for DisablingHub<'_> {
        async fn request(
            &self,
            method: &str,
            path: &str,
            body: Option<Value>,
        ) -> Result<(u16, Value), String> {
            self.on.store(false, Ordering::SeqCst);
            self.hub.request(method, path, body).await
        }
    }
    let on = AtomicBool::new(true);
    let hub = DisablingHub {
        hub: FakeHub::new(vec![(200, claim())]),
        on: &on,
    };
    let body = claim_and_deliver(&hub, "host", "trantor", json!("prompt-1"), &on, |_| async {
        panic!("claim completion bypassed the kill switch")
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(body["outcome"], "not_ready");
    assert!(body["error"].as_str().unwrap().contains("turned off"));
}

#[tokio::test]
async fn retrying_failed_ack_does_not_reclaim_or_redeliver() {
    let hub = FakeHub::new(vec![
        (200, claim()),
        (503, json!({"error":"retry"})),
        (200, json!({"ok":true})),
    ]);
    let order = hub.order.clone();
    let body = claim_and_deliver(
        &hub,
        "host",
        "trantor",
        json!("prompt-1"),
        &AtomicBool::new(true),
        move |_| async move {
            order.lock().unwrap().push("herdr".into());
            panes::prompt_delivery(Ok(herdr::PromptOutcome::Delivered))
        },
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(body["host"], "host");
    assert!(ack(&hub, body.clone()).await.is_err());
    ack(&hub, body).await.unwrap();
    assert_eq!(
        *hub.order.lock().unwrap(),
        vec![
            "/session/prompt/claim",
            "herdr",
            "/session/prompt/ack",
            "/session/prompt/ack"
        ]
    );
}

#[tokio::test]
async fn answer_claim_does_not_require_text() {
    let mut body = claim();
    body["prompt"].as_object_mut().unwrap().remove("text");
    body["prompt"]["kind"] = json!("answer");
    body["prompt"]["toolId"] = json!("ask-1");
    let hub = FakeHub::new(vec![(200, body)]);
    let result = claim_and_deliver(
        &hub,
        "host",
        "trantor",
        json!("prompt-1"),
        &AtomicBool::new(true),
        |prompt| async move {
            assert_eq!(prompt["toolId"], "ask-1");
            panes::PromptDelivery {
                outcome: "delivered",
                error: None,
            }
        },
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(result["outcome"], "delivered");
}

#[tokio::test]
async fn answer_requires_matching_live_question_count_and_stale_types_nothing() {
    let dir = scratch("answer");
    let prompt = json!({"session":"sid", "toolId":"ask-1", "picks":[1]});
    let question = json!({"question":"Ship?", "options":[{"label":"Yes"},{"label":"No"}]});
    let path = dir.join("sid.json");
    for sidecar in [
        None,
        Some(
            json!({"session_id":"sid", "project":"trantor", "cwd":"/tmp",
        "tool_use_id":"old", "questions":[question.clone()], "ts":0}),
        ),
        Some(
            json!({"session_id":"sid", "project":"trantor", "cwd":"/tmp",
        "tool_use_id":"ask-1", "questions":[question.clone(), question.clone()], "ts":0}),
        ),
    ] {
        if let Some(sidecar) = sidecar {
            std::fs::write(&path, sidecar.to_string()).unwrap();
        }
        let result = deliver_answer(&prompt, &dir, |_, _| async {
            panic!("stale answer typed keys")
        })
        .await;
        assert_eq!(result.outcome, "stale");
        assert_eq!(
            result.error.as_deref(),
            Some("That question was already answered or replaced.")
        );
    }
    std::fs::write(
        &path,
        json!({"session_id":"sid", "project":"trantor", "cwd":"/tmp",
        "tool_use_id":"ask-1", "questions":[question], "ts":0})
        .to_string(),
    )
    .unwrap();
    let result = deliver_answer(&prompt, &dir, |session, keys| async move {
        assert_eq!(session, "sid");
        assert_eq!(keys, "\x1b[B\r");
        Ok(())
    })
    .await;
    assert_eq!(result.outcome, "delivered");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn published_ask_gains_answer_when_result_arrives_in_later_snapshot() {
    let dir = scratch("answer-publish");
    let path = dir.join("transcript.jsonl");
    let ask = format!(
        "{}\n",
        json!({"type":"assistant", "message":{"content":[{
        "type":"tool_use", "id":"ask-1", "name":"AskUserQuestion", "input":{"questions":[{
            "question":"Ship?", "options":[{"label":"Yes"},{"label":"No"}]}]}}]}})
    );
    std::fs::write(&path, &ask).unwrap();
    let mut mirror = Mirror::default();
    mirror.read("sid", &path).unwrap();
    assert_eq!(mirror.turns[0]["blocks"][0]["tool_id"], "ask-1");
    assert!(mirror.turns[0]["blocks"][0].get("answer").is_none());
    mirror.published = mirror.turns.clone();
    mirror.have = mirror.total;
    let result = format!(
        "{}\n",
        json!({"type":"user", "message":{"content":[{
        "type":"tool_result", "tool_use_id":"ask-1", "content":"No"}]}})
    );
    std::fs::write(&path, format!("{ask}{result}")).unwrap();
    mirror.read("sid", &path).unwrap();
    let payload = mirror.payload("trantor", false);
    assert_eq!(payload["turns"][0]["idx"], 0);
    assert_eq!(payload["turns"][0]["blocks"][0]["answer"], "No");
    std::fs::remove_dir_all(dir).unwrap();
}

// ---- photo attachments: download on claim, paths appended to the prompt (#12161) ----

struct FakeFetcher {
    replies: Mutex<VecDeque<Result<(u16, Vec<u8>), String>>>,
    requests: Mutex<Vec<String>>,
}
impl FakeFetcher {
    fn new(replies: Vec<Result<(u16, Vec<u8>), String>>) -> Self {
        Self {
            replies: Mutex::new(replies.into_iter().collect()),
            requests: Mutex::new(Vec::new()),
        }
    }
}
impl AttachmentFetcher for FakeFetcher {
    async fn fetch(&self, path: &str) -> Result<(u16, Vec<u8>), String> {
        self.requests.lock().unwrap().push(path.into());
        self.replies
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected attachment fetch")
    }
}

fn jpeg(len: usize) -> Vec<u8> {
    let mut bytes = vec![0u8; len];
    bytes[0] = 0xff;
    bytes[1] = 0xd8;
    bytes[2] = 0xff;
    bytes
}

fn attach_seat() -> local_sessions::HerdrSeat {
    local_sessions::HerdrSeat {
        project: "trantor".into(),
        agent: "op".into(),
        surface: "pane-1".into(),
        kind: "orch".into(),
    }
}

#[tokio::test]
async fn claimed_attachments_download_and_the_prompt_names_existing_files() {
    let dir = scratch("attach");
    let fetcher = FakeFetcher::new(vec![Ok((200, jpeg(64))), Ok((200, jpeg(32)))]);
    let prompt = json!({"id": 42, "project": "trantor", "text": "look at this",
        "attachments": [{"name": "a.jpg", "size": 64}, {"name": "b.jpg", "size": 32}]});
    let delivered = Arc::new(Mutex::new(Vec::<String>::new()));
    let captured = delivered.clone();
    let body = deliver_prompt_claimed(&fetcher, prompt, attach_seat(), &dir, move |surface, text| async move {
        assert_eq!(surface, "pane-1");
        captured.lock().unwrap().push(text);
        panes::PromptDelivery { outcome: "delivered", error: None }
    })
    .await;
    assert_eq!(body["outcome"], "delivered");
    let text = delivered.lock().unwrap()[0].clone();
    assert!(
        text.starts_with("look at this\n\nAttached images:\n"),
        "prompt text was not preserved: {text}"
    );
    let paths: Vec<PathBuf> = text
        .lines()
        .filter(|line| line.starts_with('/'))
        .map(PathBuf::from)
        .collect();
    assert_eq!(paths.len(), 2, "one line per attachment: {text}");
    assert!(paths.iter().all(|p| p.is_absolute() && p.exists()), "{text}");
    assert_eq!(std::fs::read(&paths[0]).unwrap(), jpeg(64));
    assert_eq!(std::fs::read(&paths[1]).unwrap(), jpeg(32));
    assert_eq!(
        *fetcher.requests.lock().unwrap(),
        vec![
            "/session/attachment?id=42&n=0".to_string(),
            "/session/attachment?id=42&n=1".to_string()
        ]
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn a_failed_or_non_jpeg_attachment_stalls_delivery_and_types_nothing() {
    let dir = scratch("attach-bad");
    let fetcher = FakeFetcher::new(vec![Ok((404, Vec::new()))]);
    let prompt = json!({"id": 7, "project": "trantor", "text": "hello",
        "attachments": [{"name": "a.jpg", "size": 64}]});
    let body = deliver_prompt_claimed(&fetcher, prompt, attach_seat(), &dir, |_surface, _text| async {
        panic!("a failed download must not deliver")
    })
    .await;
    assert_eq!(body["outcome"], "stalled");
    assert!(body["error"].as_str().unwrap().contains("nothing was typed"));

    let fetcher = FakeFetcher::new(vec![Ok((200, b"\x89PNG-not-a-jpeg".to_vec()))]);
    let prompt = json!({"id": 8, "project": "trantor", "text": "hello",
        "attachments": [{"name": "a.jpg", "size": 15}]});
    let body = deliver_prompt_claimed(&fetcher, prompt, attach_seat(), &dir, |_surface, _text| async {
        panic!("non-JPEG bytes must not deliver")
    })
    .await;
    assert_eq!(body["outcome"], "stalled");
    assert!(body["error"].as_str().unwrap().contains("not a JPEG"));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn a_prompt_without_attachments_types_its_plain_text() {
    let dir = scratch("attach-none");
    let fetcher = FakeFetcher::new(vec![]);
    let prompt = json!({"id": 9, "project": "trantor", "text": "plain prompt"});
    let delivered = Arc::new(Mutex::new(Vec::<String>::new()));
    let captured = delivered.clone();
    let body = deliver_prompt_claimed(&fetcher, prompt, attach_seat(), &dir, move |_surface, text| async move {
        captured.lock().unwrap().push(text);
        panes::PromptDelivery { outcome: "delivered", error: None }
    })
    .await;
    assert_eq!(body["outcome"], "delivered");
    assert_eq!(delivered.lock().unwrap()[0], "plain prompt");
    assert!(fetcher.requests.lock().unwrap().is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn attachment_file_stems_are_filesystem_safe() {
    assert_eq!(sanitize_file_stem("42"), "42");
    assert_eq!(sanitize_file_stem("prompt-1"), "prompt-1");
    assert_eq!(sanitize_file_stem("../etc/passwd"), "___etc_passwd");
    assert_eq!(sanitize_file_stem(""), "prompt");
}

// ---- #12161 review fixes: byte cap, path components, TTL cleanup + rollback ----

#[tokio::test]
async fn an_attachment_over_the_byte_cap_stalls_and_leaves_no_files() {
    let dir = scratch("attach-cap");
    let fetcher = FakeFetcher::new(vec![Ok((200, jpeg(ATTACHMENT_BYTES_MAX + 1)))]);
    let prompt = json!({"id": 60, "project": "trantor", "text": "huge",
        "attachments": [{"name": "a.jpg", "size": 99999999}]});
    let body = deliver_prompt_claimed(&fetcher, prompt, attach_seat(), &dir, |_surface, _text| async {
        panic!("an over-cap attachment must not deliver")
    })
    .await;
    assert_eq!(body["outcome"], "stalled");
    assert!(
        body["error"].as_str().unwrap().contains("byte cap"),
        "the error names the cap: {:?}",
        body["error"]
    );
    let left: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name())
        .collect();
    assert!(left.is_empty(), "over-cap download left files behind: {left:?}");
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn a_failed_second_download_removes_the_first_image() {
    let dir = scratch("attach-rollback");
    let fetcher = FakeFetcher::new(vec![Ok((200, jpeg(64))), Err("hub went away".into())]);
    let prompt = json!({"id": 61, "project": "trantor", "text": "two pics",
        "attachments": [{"name": "a.jpg", "size": 64}, {"name": "b.jpg", "size": 32}]});
    let body = deliver_prompt_claimed(&fetcher, prompt, attach_seat(), &dir, |_surface, _text| async {
        panic!("a partial download must not deliver")
    })
    .await;
    assert_eq!(body["outcome"], "stalled");
    let left: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name())
        .collect();
    assert!(left.is_empty(), "orphaned first image left behind: {left:?}");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn attachment_project_names_cannot_escape_the_attachments_root() {
    // attachments_dir("") is the root plus one sanitized component; its parent IS the root.
    let root = attachments_dir("").parent().unwrap().to_path_buf();
    for project in ["../../escape", "/etc/passwd", "a/b", "..", ".", "trantor"] {
        let dir = attachments_dir(project);
        assert!(dir.starts_with(&root), "{project} escaped the root: {}", dir.display());
    }
    assert_eq!(attachments_dir("trantor"), root.join("trantor"));
}

#[test]
fn attachments_past_the_ttl_are_pruned_and_fresh_ones_kept() {
    let root = scratch("prune");
    let project = root.join("trantor");
    std::fs::create_dir_all(&project).unwrap();
    let old = project.join("1-0.jpg");
    std::fs::write(&old, b"old").unwrap();
    let stale = std::time::SystemTime::now() - ATTACHMENT_TTL - Duration::from_secs(60);
    std::fs::File::options()
        .write(true)
        .open(&old)
        .unwrap()
        .set_times(std::fs::FileTimes::new().set_modified(stale))
        .unwrap();
    let fresh = project.join("2-0.jpg");
    std::fs::write(&fresh, b"fresh").unwrap();
    let removed = prune_attachments(&root, ATTACHMENT_TTL, std::time::SystemTime::now());
    assert_eq!(removed, 1, "only the stale file goes");
    assert!(!old.exists(), "the stale file was removed");
    assert!(fresh.exists(), "the fresh file survives");
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn more_than_four_attachments_stalls_before_any_fetch_or_directory_creation() {
    let root = scratch("attach-count");
    let dir = root.join("not-created");
    let fetcher = FakeFetcher::new(vec![]);
    let prompt = json!({"id": 42, "project": "trantor", "text": "five photos",
        "attachments": vec![json!({"name": "a.jpg", "size": 64}); 5]});
    let result = deliver_prompt_claimed(&fetcher, prompt, attach_seat(), &dir, |_, _| async {
        panic!("an over-count claim must never be typed")
    }).await;
    assert_eq!(result["outcome"], "stalled");
    assert!(result["error"].as_str().unwrap().contains("at most 4"));
    assert!(fetcher.requests.lock().unwrap().is_empty());
    assert!(!dir.exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn four_attachments_are_delivered() {
    let dir = scratch("attach-four");
    let fetcher = FakeFetcher::new(vec![Ok((200, jpeg(64))); 4]);
    let prompt = json!({"id": 42, "attachments": vec![json!({"name": "a.jpg", "size": 64}); 4]});
    let paths = download_attachments(&fetcher, &prompt, &dir).await.unwrap();
    assert_eq!(paths.len(), 4);
    assert!(paths.iter().all(|p| p.exists()));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn claim_renewals_continue_during_lock_wait_and_execution() {
    struct RenewHub {
        requests: Mutex<Vec<Value>>,
        renewed: tokio::sync::Notify,
    }
    impl Hub for RenewHub {
        async fn request(&self, method: &str, path: &str, body: Option<Value>) -> Result<(u16, Value), String> {
            assert_eq!((method, path), ("POST", "/session/prompt/claim"));
            let body = body.unwrap();
            assert_eq!(body, json!({"id": 42, "host": "mac", "renew": true}));
            self.requests.lock().unwrap().push(body);
            self.renewed.notify_one();
            Ok((200, json!({"ok": true})))
        }
    }
    let hub = RenewHub { requests: Mutex::new(Vec::new()), renewed: tokio::sync::Notify::new() };
    let mut locks = HashMap::new();
    let lock = project_lock(&mut locks, "trantor");
    let guard = lock.lock().await;
    let operation = async {
        let _guard = lock.lock().await;
        hub.renewed.notified().await;
        json!({"outcome": "delivered"})
    };
    let unlock = async {
        hub.renewed.notified().await;
        drop(guard);
    };
    let id = json!(42);
    let run = execute_with_renewal(&hub, "mac", &id, operation, ClaimExecution::default(), Duration::from_millis(5));
    let (result, ()) = tokio::time::timeout(Duration::from_secs(2), async {
        tokio::join!(run, unlock)
    }).await.unwrap();
    assert_eq!(result["outcome"], "delivered");
    let count = hub.requests.lock().unwrap().len();
    assert!(count >= 2, "both lock wait and execution need renewal");
    tokio::time::sleep(Duration::from_millis(15)).await;
    assert_eq!(hub.requests.lock().unwrap().len(), count, "renewals end with delivery");
}

struct LostClaimHub {
    renewed: tokio::sync::Notify,
}

#[tokio::test]
async fn lost_claim_ack_is_reported_without_permanent_retry() {
    let hub = FakeHub::new(vec![(409, json!({"error": "claim lost"}))]);
    assert!(ack(&hub, json!({"id": 42, "host": "mac", "outcome": "not_ready"})).await.is_ok());
}
impl Hub for LostClaimHub {
    async fn request(&self, _: &str, _: &str, _: Option<Value>) -> Result<(u16, Value), String> {
        self.renewed.notify_one();
        Ok((409, json!({"error": "claim lost"})))
    }
}

#[tokio::test]
async fn lost_claim_cancels_before_project_lock_or_download_can_deliver() {
    let hub = LostClaimHub { renewed: tokio::sync::Notify::new() };
    let lock = tokio::sync::Mutex::new(());
    let held = lock.lock().await;
    let execution = ClaimExecution::default();
    let operation = async {
        let _guard = lock.lock().await;
        assert!(execution.begin());
        panic!("lost claim must never reach delivery");
    };
    let result = tokio::time::timeout(Duration::from_secs(1), execute_with_renewal(
        &hub, "mac", &json!(42), operation, execution.clone(), Duration::from_millis(5),
    )).await.expect("409 must cancel the lock wait");
    assert_eq!(result["outcome"], "not_ready");
    assert_eq!(result["error"], CLAIM_LOST);
    drop(held);
    assert!(!execution.begin(), "a late worker cannot start after cancellation");
}

#[tokio::test]
async fn lost_claim_does_not_cancel_typing_that_already_started() {
    let hub = LostClaimHub { renewed: tokio::sync::Notify::new() };
    let execution = ClaimExecution::default();
    let operation = async {
        assert!(execution.begin());
        hub.renewed.notified().await;
        tokio::time::sleep(Duration::from_millis(10)).await;
        json!({"outcome": "delivered"})
    };
    let result = execute_with_renewal(&hub, "mac", &json!(42), operation,
        execution.clone(), Duration::from_millis(5)).await;
    assert_eq!(result["outcome"], "delivered");
}

#[tokio::test]
async fn lost_claim_stops_a_blocking_worker_that_has_not_started_typing() {
    let hub = LostClaimHub { renewed: tokio::sync::Notify::new() };
    let execution = ClaimExecution::default();
    let worker_claim = execution.clone();
    let (release, wait) = std::sync::mpsc::channel();
    let (done, completion) = tokio::sync::oneshot::channel();
    let operation = async move {
        tokio::task::spawn_blocking(move || {
            wait.recv().unwrap();
            let typed = worker_claim.begin();
            done.send(typed).unwrap();
        }).await.unwrap();
        json!({"outcome": "delivered"})
    };
    let result = execute_with_renewal(&hub, "mac", &json!(42), operation,
        execution, Duration::from_millis(5)).await;
    release.send(()).unwrap();
    assert!(!completion.await.unwrap(), "spawn_blocking survives future cancellation, so it must check the claim");
    assert_eq!(result["outcome"], "not_ready");
}

fn answer_sidecar(dir: &Path, questions: Value) {
    std::fs::write(
        dir.join("sid.json"),
        json!({
            "session_id":"sid", "project":"trantor", "cwd":"/tmp",
            "tool_use_id":"ask-1", "questions":questions, "ts":0
        })
        .to_string(),
    )
    .unwrap();
}

#[tokio::test]
async fn three_phone_answers_are_typed_in_one_write() {
    let dir = scratch("three-answers");
    let multi = json!({"question":"Pick", "multiSelect":true,
        "options":[{"label":"A"},{"label":"B"},{"label":"C"}]});
    let mut single = multi.clone();
    single["multiSelect"] = json!(false);
    single["options"].as_array_mut().unwrap().truncate(2);
    answer_sidecar(&dir, json!([multi, multi, single]));
    let prompt = json!({"session":"sid", "toolId":"ask-1", "answers":[
        {"picks":[0,2], "other":"Kiwi"}, {"picks":[1]}, {"other":"Oslo"}
    ]});
    let result = deliver_answer(&prompt, &dir, |session, keys| async move {
        assert_eq!(session, "sid");
        assert_eq!(
            keys,
            " \x1b[B\x1b[B \x1b[BKiwi\x1b[B\r\x1b[B \x1b[B\x1b[B\x1b[B\r\x1b[B\x1b[BOslo\r\r"
        );
        Ok(())
    })
    .await;
    assert_eq!(result.outcome, "delivered");
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn normalized_answers_win_over_legacy_fields_and_support_lone_multi_and_other() {
    let dir = scratch("normalized-answer");
    let question = json!({"question":"Pick", "multiSelect":true,
        "options":[{"label":"A"},{"label":"B"}]});
    answer_sidecar(&dir, json!([question]));
    for answer in [json!({"picks":[0,1]}), json!({"other":"Kiwi fruit"})] {
        let expected = if answer.get("other").is_some() {
            "\x1b[B\x1b[BKiwi fruit\x1b[B\r\r"
        } else {
            " \x1b[B \x1b[B\x1b[B\r\r"
        };
        for normalized in [false, true] {
            let mut prompt = json!({"session":"sid", "toolId":"ask-1"});
            if normalized {
                prompt["answers"] = json!([answer]);
                prompt["picks"] = json!([99]);
                prompt["other"] = json!("wrong legacy text");
            } else {
                prompt["picks"] = answer.get("picks").cloned().unwrap_or(json!([]));
                prompt["other"] = answer["other"].clone();
            }
            let result = deliver_answer(&prompt, &dir, |_, keys| async move {
                assert_eq!(keys, expected);
                Ok(())
            })
            .await;
            assert_eq!(result.outcome, "delivered");
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn malformed_or_incomplete_answers_never_type_a_partial_sequence() {
    let dir = scratch("invalid-answers");
    let question = json!({"question":"Pick", "options":[{"label":"A"},{"label":"B"}]});
    answer_sidecar(&dir, json!([question, question]));
    for (answers, outcome) in [
        (json!(null), "stale"),
        (json!({"picks":[0]}), "stale"),
        (json!([]), "stale"),
        (json!([{"picks":[0]}]), "stale"),
        (
            json!([{"picks":[0]}, {"picks":[1]}, {"picks":[0]}]),
            "stale",
        ),
        (json!([{"picks":[0]}, {"picks":"bad"}]), "stale"),
        (json!([{"picks":[0]}, {"other":7}]), "stale"),
        (json!([{"picks":[0]}, {}]), "not_ready"),
        (json!([{"picks":[0]}, {"picks":[99]}]), "not_ready"),
        (json!([{"picks":[0]}, {"other":"\r\n"}]), "not_ready"),
        (json!([{"picks":[0]}, {"picks":[0,1]}]), "not_ready"),
        (
            json!([{"picks":[0]}, {"picks":[0], "other":"No"}]),
            "not_ready",
        ),
    ] {
        let prompt = json!({"session":"sid", "toolId":"ask-1", "answers":answers, "picks":[0]});
        let result = deliver_answer(&prompt, &dir, |_, _| async {
            panic!("invalid answer typed keys")
        })
        .await;
        assert_eq!(result.outcome, outcome, "{prompt}");
    }
    for (session, tool_id) in [
        ("sid", "old"),
        ("sid", ""),
        ("../sid", "ask-1"),
        ("", "ask-1"),
    ] {
        let prompt =
            json!({"session":session, "toolId":tool_id, "answers":[{"picks":[0]}, {"picks":[1]}]});
        let result = deliver_answer(&prompt, &dir, |_, _| async {
            panic!("stale answer typed keys")
        })
        .await;
        assert_eq!(result.outcome, "stale");
    }
    answer_sidecar(&dir, json!(vec![question; 5]));
    let prompt =
        json!({"session":"sid", "toolId":"ask-1", "answers":vec![json!({"picks":[0]}); 5]});
    assert_eq!(
        deliver_answer(&prompt, &dir, |_, _| async {
            panic!("over-limit answer typed keys")
        })
        .await
        .outcome,
        "stale"
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_lasting_transcript_error_is_logged_once_per_episode() {
    let mut m = Mirror::default();
    let missing: Result<bool, String> = Err("No such file or directory (os error 2)".into());
    assert!(m.note_read("p", &missing).is_some(), "the first failure is reported");
    for _ in 0..100 {
        assert!(m.note_read("p", &missing).is_none(), "the same failure on later ticks is not");
    }
    let other: Result<bool, String> = Err("Permission denied (os error 13)".into());
    assert!(m.note_read("p", &other).is_some(), "a different failure is a new episode");
    assert!(m.note_read("p", &Ok(false)).unwrap().contains("readable again"), "recovery is reported once");
    assert!(m.note_read("p", &Ok(true)).is_none(), "healthy reads stay quiet");
    assert!(m.note_read("p", &missing).is_some(), "a failure after recovery is reported again");
}

// #14775: the mirror reads every seat from one herdr agent.list; a pane missing from it has no agent
#[test]
fn observe_reads_working_from_one_status_map() {
    let map: HashMap<String, String> =
        [("w2R:p2N".to_string(), "working".to_string()), ("w9:p1".to_string(), "idle".to_string())].into();
    let mut m = Mirror::default();
    // The sidecar is read every tick (#15696: a REPL ask never blocks the pane); Unknown means nothing here.
    let unread = || asks::OpenPrompt::Unknown;
    let unseen = || -> String { panic!("a pane that is not blocked reads no screen") };
    m.observe("sid", Some(&map), "w2R:p2N", 1, unread, unseen);
    assert_eq!(m.working, Some(true));
    m.observe("sid", Some(&map), "w9:p1", 1, unread, unseen);
    assert_eq!(m.working, Some(false));
    m.observe("sid", Some(&map), "w2Q:pE", 1, unread, unseen);
    assert_eq!(m.working, None, "a bare-shell pane is absent, not asked");
    assert!(!m.dirty && !m.blocked && m.prompt.is_none());
}

fn statuses(status: &str) -> HashMap<String, String> {
    [("w1:p1".to_string(), status.to_string())].into()
}

fn dialog_sidecar(dir: &Path, kind: &str, id: &str, labels: &[&str], detail: Value) {
    let options: Vec<Value> = labels.iter().map(|label| json!({"label": label})).collect();
    let sidecar = json!({"session_id": "sid", "project": "trantor", "cwd": "/tmp",
        "tool_use_id": id, "kind": kind, "questions": [], "detail": detail,
        "ask": {"question": "Allow Bash?", "options": options, "multi": false},
        "event": "PermissionRequest", "visible_ts": 77, "ts": 70});
    std::fs::write(dir.join("sid.json"), sidecar.to_string()).unwrap();
}

fn unseen() -> String {
    panic!("a described prompt reads no screen")
}

// #15166 (2): the prompt is published only while herdr says blocked AND a dialog sidecar is open
#[test]
fn a_blocked_pane_with_a_dialog_sidecar_publishes_an_answerable_prompt() {
    let dir = scratch("prompt-dialog");
    dialog_sidecar(&dir, "permission", "prompt_1", &["Allow once", "Deny"],
        json!({"tool": "Bash", "summary": "touch scratch-marker.txt"}));
    let open = || asks::open_prompt(&dir, "sid");
    let mut m = mirror();
    m.dirty = false;

    m.observe("sid", Some(&statuses("working")), "w1:p1", 5, open, unseen);
    assert!(!m.dirty, "an open sidecar on a pane that is not blocked publishes nothing");
    let body = m.payload("trantor", true);
    assert_eq!(body["prompt"], Value::Null);
    assert_eq!(body["meta"]["blocked"], false);

    // A screen that can't be read leaves the note's own two choices.
    m.observe("sid", Some(&statuses("blocked")), "w1:p1", 5, open, String::new);
    assert!(m.dirty);
    let body = m.payload("trantor", true);
    assert_eq!(body["meta"]["blocked"], true);
    assert_eq!(body["prompt"], json!({"id": "prompt_1", "kind": "permission", "title": "Allow Bash?",
        "text": "touch scratch-marker.txt", "answerable": true, "since": 77,
        "options": [{"id": "allow", "label": "Allow once"}, {"id": "deny", "label": "Deny"}]}));

    dialog_sidecar(&dir, "elicitation", "elicit-1", &["Accept", "Decline"],
        json!({"server": "scratch", "message": "Continue anonymously?", "fields": 0, "mode": "form"}));
    m.dirty = false;
    m.observe("sid", Some(&statuses("blocked")), "w1:p1", 5, open, unseen);
    assert!(m.dirty, "a replaced dialog is a change");
    let prompt = m.payload("trantor", true)["prompt"].clone();
    assert_eq!(prompt["kind"], "elicitation");
    assert_eq!(prompt["text"], "Continue anonymously?");
    assert_eq!(prompt["options"], json!([{"id": "accept", "label": "Accept"}, {"id": "decline", "label": "Decline"}]));
    std::fs::remove_dir_all(dir).unwrap();
}

const LIVE_PERMISSION: &str = "────────────\n Tool use\n Example Notes: Read Comments\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don't ask again\n   3. No\n\n esc to cancel\n";

// Two tools at once: another one finished and took the note away, or the note is about another one.
#[test]
fn a_waiting_screen_with_numbered_choices_is_answerable_with_and_without_a_note() {
    let dir = scratch("prompt-screen");
    let open = || asks::open_prompt(&dir, "sid");
    let mut m = mirror();
    m.observe("sid", Some(&statuses("blocked")), "w1:p1", 900, open, || LIVE_PERMISSION.into());
    let without = m.payload("trantor", true)["prompt"].clone();
    assert_eq!(without["answerable"], true);
    assert_eq!(without["since"], 900);
    assert_eq!(without["options"].as_array().unwrap().iter().map(|o| o["label"].as_str().unwrap()).collect::<Vec<_>>(),
        ["Yes", "Yes, and don't ask again", "No"]);

    dialog_sidecar(&dir, "permission", "prompt_1", &["Allow once", "Deny"], json!({"tool": "Bash", "summary": "npm test"}));
    m.dirty = false;
    m.observe("sid", Some(&statuses("blocked")), "w1:p1", 2400, open, || LIVE_PERMISSION.into());
    let with = m.payload("trantor", true)["prompt"].clone();
    assert_eq!(with["id"], without["id"], "one question, one id, so it alerts once");
    assert!(!with["text"].as_str().unwrap().contains("npm test"), "never the other tool's words over these choices");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_blocked_pane_with_no_sidecar_publishes_the_redacted_screen_and_no_buttons() {
    let dir = scratch("prompt-unknown");
    let open = || asks::open_prompt(&dir, "sid");
    let key = format!("sk-{}", "a1B2".repeat(5));
    let screen = || format!("\n Do you trust the files in this folder?\n\n export K={key}\n ❯ 1. Yes, proceed\n");
    let mut m = mirror();
    m.dirty = false;
    m.observe("sid", Some(&statuses("blocked")), "w1:p1", 900, open, screen);
    assert!(m.dirty);
    let first = m.payload("trantor", true)["prompt"].clone();
    assert_eq!(first["kind"], "unknown");
    assert_eq!(first["answerable"], false);
    assert_eq!(first["options"], json!([]));
    assert_eq!(first["id"], "unknown_sid_900");
    assert_eq!(first["since"], 900);
    assert_eq!(first["text"],
        " Do you trust the files in this folder?\n export K=[REDACTED:openai-key]\n ❯ 1. Yes, proceed");

    m.dirty = false;
    m.observe("sid", Some(&statuses("blocked")), "w1:p1", 2400, open, screen);
    assert!(!m.dirty, "the same screen on a later tick is not a new prompt");
    assert_eq!(m.payload("trantor", true)["prompt"]["id"], "unknown_sid_900");

    m.observe("sid", Some(&statuses("idle")), "w1:p1", 3900, open, screen);
    assert!(m.dirty);
    assert_eq!(m.payload("trantor", true)["prompt"], Value::Null);
    m.observe("sid", Some(&statuses("blocked")), "w1:p1", 5400, open, screen);
    assert_eq!(m.payload("trantor", true)["prompt"]["id"], "unknown_sid_5400", "a new spell is a new prompt");
    std::fs::remove_dir_all(dir).unwrap();
}

const REPL_ASK: &str = "repl_ba4d99cf-b5d6-4b02-b914-ae223e06e16c";

/// The sidecar a Code Mode REPL script's AskUserQuestion wrote in the #15474 drill (#15696).
fn repl_ask_sidecar(dir: &Path) {
    std::fs::write(dir.join("sid.json"), json!({"session_id": "sid", "project": "trantor",
        "cwd": "/tmp", "tool_use_id": REPL_ASK, "kind": "AskUserQuestion", "event": "PreToolUse",
        "ts": 0, "questions": [{"question": "Code Mode trial drill: does this question show on your phone?",
            "header": "CM drill", "multiSelect": false, "options": [
                {"label": "App and phone", "description": "Both"},
                {"label": "App only", "description": "Not on the phone"}]}]}).to_string()).unwrap();
}

/// The only rows Code Mode writes while the script waits: the REPL call and its dispatch result.
fn repl_mirror() -> Mirror {
    Mirror {
        session: "sid".into(),
        total: 2,
        turns: vec![turn(0, "asking from a script"),
            json!({"idx": 1, "role": "assistant", "blocks": [{"kind": "tool", "text": "const ans = await tools.AskUserQuestion(...)",
                "tool": "REPL", "tool_id": "toolu_01H81N2x6BdpbwX5wXw1Nr4e"}]})],
        dirty: true,
        ..Mirror::default()
    }
}

fn card_ids(body: &Value) -> Vec<String> {
    body["turns"].as_array().unwrap().iter()
        .flat_map(|turn| turn["blocks"].as_array().unwrap().iter())
        .filter(|block| block["tool"] == "AskUserQuestion")
        .map(|block| block["tool_id"].as_str().unwrap().to_string())
        .collect()
}

// #15696 (0): Code Mode's ask has no transcript block, so the sidecar's card rides the last turn
#[tokio::test]
async fn a_repl_ask_with_no_transcript_block_posts_its_question_card() {
    let dir = scratch("prompt-repl-ask");
    repl_ask_sidecar(&dir);
    let open = || asks::open_prompt(&dir, "sid");
    let hub = FakeHub::new(vec![(200, json!({"have": 2})), (200, json!({"have": 2})), (200, json!({"have": 2}))]);
    let on = AtomicBool::new(true);
    let mut m = repl_mirror();
    m.publish("trantor", &hub, &on).await.unwrap();

    m.observe("sid", Some(&statuses("blocked")), "w1:p1", 5, open, unseen);
    assert!(m.dirty, "a new question card is a change");
    m.publish("trantor", &hub, &on).await.unwrap();
    // The hook removes the sidecar on PostToolUse, the moment the answer lands.
    std::fs::remove_file(dir.join("sid.json")).unwrap();
    m.observe("sid", Some(&statuses("working")), "w1:p1", 6, open, unseen);
    m.publish("trantor", &hub, &on).await.unwrap();

    let requests = hub.requests.lock().unwrap();
    let sent: Vec<&Value> = requests.iter().map(|(_, _, body)| body.as_ref().unwrap()).collect();
    assert_eq!(sent.len(), 3);
    assert_eq!(card_ids(sent[0]), Vec::<String>::new());
    assert_eq!(sent[1]["prompt"], Value::Null, "a question is a card, never a dialog prompt");
    assert_eq!(sent[1]["meta"]["blocked"], true);
    let turns = sent[1]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 1, "only the turn that gained the card is resent");
    assert_eq!(turns[0]["idx"], 1);
    let card = &turns[0]["blocks"][1];
    assert_eq!(card["kind"], "tool");
    assert_eq!(card["tool_id"], REPL_ASK);
    assert_eq!(card["text"], "Code Mode trial drill: does this question show on your phone?");
    assert_eq!(card["ask"], json!([{"header": "CM drill", "question": "Code Mode trial drill: does this question show on your phone?",
        "multiSelect": false, "options": [{"label": "App and phone", "description": "Both"},
            {"label": "App only", "description": "Not on the phone"}]}]));
    assert_eq!(card_ids(sent[2]), Vec::<String>::new(), "the card leaves when the sidecar closes");
    assert_eq!(sent[2]["turns"].as_array().unwrap().len(), 1);
    drop(requests);
    std::fs::remove_dir_all(dir).unwrap();
}

// #15696 drill: herdr says "working" for the whole wait on a REPL script's ask (measured on the
// orchestrator pane), so the repl_ card must not wait for a blocked bit that never comes
#[tokio::test]
async fn a_repl_ask_reaches_the_phone_while_herdr_says_working() {
    let dir = scratch("prompt-repl-working");
    repl_ask_sidecar(&dir);
    let open = || asks::open_prompt(&dir, "sid");
    let hub = FakeHub::new(vec![(200, json!({"have": 2}))]);
    let on = AtomicBool::new(true);
    let mut m = repl_mirror();
    m.observe("sid", Some(&statuses("working")), "w1:p1", 5, open, unseen);
    m.publish("trantor", &hub, &on).await.unwrap();
    let requests = hub.requests.lock().unwrap();
    let body = requests[0].2.as_ref().unwrap();
    assert_eq!(card_ids(body), vec![REPL_ASK.to_string()]);
    assert_eq!(body["meta"]["blocked"], false, "herdr's own report is published unchanged");
    assert_eq!(body["meta"]["working"], true);
    assert_eq!(body["prompt"], Value::Null);
    drop(requests);
    std::fs::remove_dir_all(dir).unwrap();
}

// Only a repl_ question skips the blocked bit: an ordinary ask and a dialog still wait for it
#[test]
fn a_working_pane_ignores_ordinary_question_and_dialog_sidecars() {
    let dir = scratch("prompt-working-other");
    repl_ask_sidecar(&dir);
    let raw = std::fs::read_to_string(dir.join("sid.json")).unwrap();
    std::fs::write(dir.join("sid.json"), raw.replace(REPL_ASK, "toolu_01Ordinary")).unwrap();
    let open = || asks::open_prompt(&dir, "sid");
    let mut m = repl_mirror();
    m.observe("sid", Some(&statuses("working")), "w1:p1", 5, open, unseen);
    assert_eq!(m.question, None, "an ordinary ask's transcript block carries it");
    dialog_sidecar(&dir, "permission", "prompt_1", &["Allow once", "Deny"], json!({}));
    m.observe("sid", Some(&statuses("working")), "w1:p1", 6, open, unseen);
    assert_eq!((m.prompt.clone(), m.question.clone()), (None, None));
    m.observe("sid", Some(&statuses("idle")), "w1:p1", 7, || asks::OpenPrompt::Unknown, unseen);
    assert_eq!(m.prompt, None, "an idle pane with no sidecar shows no unknown prompt");
    std::fs::remove_dir_all(dir).unwrap();
}

// #15696 (1): an ordinary ask's own transcript block wins; the sidecar never adds a second card
#[test]
fn a_question_stays_open_while_messages_arrive_after_it() {
    let ask = json!({"role": "assistant", "blocks": [{"kind": "tool", "tool": "AskUserQuestion", "tool_id": "toolu_1",
        "ask": [{"question": "Which clinic?", "options": []}]}]});
    let message = json!({"role": "user", "blocks": [{"kind": "text", "text": "<cross-session-message from=\"helper\">Two points</cross-session-message>"}]});
    let mut mirror = Mirror { turns: vec![ask.clone(), message.clone()], ..Mirror::default() };
    assert_eq!(mirror.open_question().unwrap()["tool_id"], "toolu_1");
    mirror.turns.push(json!({"role": "assistant", "blocks": [{"kind": "text", "text": "Going on"}]}));
    assert!(mirror.open_question().is_none(), "the agent went on");
    let mut answered = ask;
    answered["blocks"][0]["answer"] = json!("Demo clinic");
    mirror.turns = vec![answered, message];
    assert!(mirror.open_question().is_none());
}

#[test]
fn a_transcript_question_block_is_never_doubled_by_its_sidecar() {
    let dir = scratch("prompt-question");
    repl_ask_sidecar(&dir);
    let mut m = repl_mirror();
    m.turns.push(json!({"idx": 2, "role": "assistant", "blocks": [{"kind": "tool", "text": "Code Mode trial drill",
        "tool": "AskUserQuestion", "tool_id": REPL_ASK, "ask": []}]}));
    m.total = 3;
    m.observe("sid", Some(&statuses("blocked")), "w1:p1", 5, || asks::open_prompt(&dir, "sid"), unseen);
    let body = m.payload("trantor", true);
    assert_eq!(body["meta"]["blocked"], true);
    assert_eq!(body["prompt"], Value::Null);
    assert_eq!(card_ids(&body), vec![REPL_ASK.to_string()]);
    std::fs::remove_dir_all(dir).unwrap();
}

// #15696 (2): the phone's answer to the synthesized card types through the usual answer path
#[tokio::test]
async fn a_phone_answer_to_a_repl_ask_reaches_the_picker() {
    let dir = scratch("answer-repl-ask");
    repl_ask_sidecar(&dir);
    let prompt = json!({"session": "sid", "toolId": REPL_ASK, "answers": [{"picks": [1]}]});
    let result = deliver_answer(&prompt, &dir, |session, keys| async move {
        assert_eq!(session, "sid");
        assert_eq!(keys, "\x1b[B\r");
        Ok(())
    })
    .await;
    assert_eq!(result.outcome, "delivered");
    std::fs::remove_dir_all(dir).unwrap();
}

// #15166 (3): a change of the blocked bit alone posts, with no transcript write in between
#[tokio::test]
async fn a_blocked_change_posts_without_a_transcript_write() {
    let dir = scratch("prompt-tick");
    let open = || asks::open_prompt(&dir, "sid");
    let screen = || "Pick one".to_string();
    let hub = FakeHub::new(vec![(200, json!({"have": 2})), (200, json!({"have": 2})), (200, json!({"have": 2}))]);
    let on = AtomicBool::new(true);
    let mut m = mirror();
    m.publish("trantor", &hub, &on).await.unwrap();

    m.observe("sid", Some(&statuses("idle")), "w1:p1", 1, open, screen);
    m.publish("trantor", &hub, &on).await.unwrap();
    assert_eq!(hub.requests.lock().unwrap().len(), 1, "an unchanged tick posts nothing");

    m.observe("sid", Some(&statuses("blocked")), "w1:p1", 2, open, screen);
    m.publish("trantor", &hub, &on).await.unwrap();
    m.observe("sid", None, "w1:p1", 3, open, screen);
    m.publish("trantor", &hub, &on).await.unwrap();
    assert_eq!(hub.requests.lock().unwrap().len(), 2, "herdr going quiet is not an unblock");

    m.observe("sid", Some(&statuses("working")), "w1:p1", 4, open, screen);
    m.publish("trantor", &hub, &on).await.unwrap();
    let requests = hub.requests.lock().unwrap();
    let sent: Vec<&Value> = requests.iter().map(|(_, _, body)| body.as_ref().unwrap()).collect();
    assert_eq!(sent.len(), 3);
    assert_eq!(sent[1]["meta"]["blocked"], true);
    assert_eq!(sent[1]["prompt"]["kind"], "unknown");
    assert_eq!(sent[1]["turns"], json!([]), "only the state travels: no turn changed");
    assert_eq!(sent[2]["meta"]["blocked"], false);
    assert_eq!(sent[2]["meta"]["working"], true);
    assert_eq!(sent[2]["prompt"], Value::Null);
    drop(requests);
    std::fs::remove_dir_all(dir).unwrap();
}

// #15166 (4): one key on the dialog the answer names, and only while it is still the live one
#[test]
fn a_choice_presses_exactly_one_key_on_the_live_dialog() {
    let dir = scratch("choice-keys");
    for (kind, id, labels, choice, key) in [
        ("permission", "p1", &["Allow once", "Deny"][..], "allow", "Enter"),
        ("permission", "p1", &["Allow once", "Deny"][..], "deny", "Escape"),
        ("permission", "p1", &["Allow once", "Deny"][..], "cancel", "Escape"),
        ("elicitation", "e1", &["Accept", "Decline"][..], "accept", "Enter"),
        ("elicitation", "e1", &["Accept", "Decline"][..], "decline", "Escape"),
        ("elicitation", "e2", &["Decline"][..], "decline", "Escape"),
    ] {
        dialog_sidecar(&dir, kind, id, labels, json!({}));
        let pressed = Mutex::new(Vec::new());
        let row = json!({"kind": "answer", "session": "sid", "toolId": id, "choice": choice});
        let result = deliver_choice(&row, &dir, || true, |keys| {
            pressed.lock().unwrap().extend_from_slice(keys);
            Ok(())
        });
        assert_eq!(result.outcome, "delivered", "{kind} {choice}");
        assert_eq!(*pressed.lock().unwrap(), vec![key], "{kind} {choice}");
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_stale_not_blocked_or_unoffered_choice_presses_nothing() {
    let dir = scratch("choice-refused");
    let never = |_: &[&'static str]| -> Result<(), String> { panic!("a refused choice pressed a key") };
    let row = |id: &str, choice: &str| json!({"kind": "answer", "session": "sid", "toolId": id, "choice": choice});

    assert_eq!(deliver_choice(&row("p1", "allow"), &dir, || true, never).outcome, "stale", "no sidecar");
    dialog_sidecar(&dir, "permission", "p2", &["Allow once", "Deny"], json!({}));
    let replaced = deliver_choice(&row("p1", "allow"), &dir, || true, never);
    assert_eq!(replaced.outcome, "stale", "the dialog was replaced");
    assert!(replaced.error.is_some_and(|e| e.contains("Nothing was typed")));
    assert_eq!(deliver_choice(&row("p2", "allow"), &dir, || false, never).outcome, "stale", "not blocked");
    assert_eq!(deliver_choice(&row("", "allow"), &dir, || true, never).outcome, "stale", "no id");
    assert_eq!(deliver_choice(&row("p2", "allow"), &dir.join("gone"), || true, never).outcome, "stale");

    for choice in ["accept", "1", "\r", "yes", "Allow once", "always"] {
        let refused = deliver_choice(&row("p2", choice), &dir, || true, never);
        assert_eq!(refused.outcome, "not_ready", "{choice:?} is not offered by a permission dialog");
    }
    dialog_sidecar(&dir, "elicitation", "e2", &["Decline"], json!({"fields": 2}));
    assert_eq!(deliver_choice(&row("e2", "accept"), &dir, || true, never).outcome, "not_ready",
        "a form elicitation cannot be accepted from the phone");

    std::fs::write(dir.join("sid.json"), json!({"session_id": "sid", "project": "trantor",
        "cwd": "/tmp", "tool_use_id": "ask-1", "kind": "AskUserQuestion", "ts": 0,
        "questions": [{"question": "Ship?", "options": [{"label": "Yes"}]}]}).to_string()).unwrap();
    assert_eq!(deliver_choice(&row("ask-1", "allow"), &dir, || true, never).outcome, "stale",
        "a question card is never answered with a choice key");

    dialog_sidecar(&dir, "permission", "p3", &["Allow once", "Deny"], json!({}));
    let failed = deliver_choice(&row("p3", "deny"), &dir, || true, |_| Err("herdr: no pane".into()));
    assert_eq!(failed.outcome, "stalled");
    assert_eq!(failed.error.as_deref(), Some("herdr: no pane"));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn session_control_uses_claimed_values_and_keeps_actual_mirror_state() {
    let prompt = json!({"id": 17401, "project": "trantor", "kind": "control", "text": "",
        "session": "sid", "dial": "mode", "value": "auto"});
    let hub = FakeHub::new(vec![(200, json!({"prompt": prompt}))]);
    let result = claim_and_execute(&hub, "mac", "trantor", json!(17401), &AtomicBool::new(true), "mac",
        |claimed, execution| async move {
            assert_eq!(claimed["kind"], "control");
            assert_eq!(claimed["value"], "auto");
            assert!(execution.begin());
            json!({"outcome": "delivered"})
        }).await.unwrap().unwrap();
    assert_eq!(result["host"], "mac");
    assert_eq!(result["id"], 17401);
    let mut mirrored = mirror();
    mirrored.controls = json!({"mode": "default", "models": [], "modes": [], "permissions": []});
    assert_eq!(mirrored.payload("trantor", true)["meta"]["controls"]["mode"], "default");
}

#[test]
fn phone_brand_follows_the_current_binding_without_waiting_for_a_model() {
    let mut mirror = mirror();
    mirror.observe_agent("sid", "codex");
    assert_eq!(mirror.payload("demo", true)["meta"]["agent"], "codex");
    mirror.dirty = false;
    mirror.observe_agent("sid", "claude");
    assert!(mirror.dirty);
    assert_eq!(mirror.payload("demo", true)["meta"]["agent"], "claude");
    mirror.observe_agent("not-yet-readable", "codex");
    assert_eq!(mirror.payload("demo", true)["meta"]["agent"], "claude");
    mirror = Mirror { session: "successor".into(), ..Mirror::default() };
    mirror.observe_agent("successor", "codex");
    assert_eq!(mirror.payload("demo", true)["meta"]["agent"], "codex");
}

#[tokio::test]
async fn phone_diff_comment_delivers_hub_context_unchanged() {
    let fetcher = FakeFetcher::new(vec![]);
    let text = "Diff comment on src/app.ts:12 (new, changes 7):\n\nCould we simplify this?";
    let prompt = json!({"id":42,"text":text,"diffComment":{"path":"src/app.ts","line":12,"side":"new","sequence":7}});
    let body = deliver_prompt_claimed(&fetcher, prompt, attach_seat(), Path::new("unused"), |surface, actual| async move {
        assert_eq!(surface, "pane-1");
        assert_eq!(actual, text);
        panes::PromptDelivery { outcome: "delivered", error: None }
    }).await;
    assert_eq!(body["outcome"], "delivered");
    assert!(fetcher.requests.lock().unwrap().is_empty());
}

// #18754: the order Claude Code wrote its rows in while it had no connection, one tick per row.
#[test]
fn a_message_that_waited_reaches_the_phone_with_how_it_left_the_queue() {
    let op = |op: &str, text: Option<&str>| {
        let mut row = json!({"type":"queue-operation", "operation":op, "timestamp":"2026-12-28T18:33:39.849Z"});
        if let Some(text) = text { row["content"] = json!(text); }
        row
    };
    let user = |text: &str, source: &str, prompt: &str, at: &str| json!({"type":"user", "promptSource":source, "promptId":prompt,
        "timestamp":at, "message":{"role":"user", "content":text}});
    let rows = [
        user("go", "typed", "p1", "2026-12-28T18:32:29.353Z"),
        op("enqueue", Some("first")), op("dequeue", None), user("first", "queued", "p2", "2026-12-28T18:33:39.881Z"),
        op("enqueue", Some("second")), op("remove", Some("second")),
        op("enqueue", Some("third")), op("popAll", Some("third")),
        json!({"type":"assistant", "isApiErrorMessage":true, "timestamp":"2026-12-28T18:59:09.000Z", "message":{"model":"<synthetic>",
            "content":[{"type":"text", "text":"API Error: Can't reach the API server (ENOTFOUND)"}]}}),
    ];
    let dir = scratch("waited");
    let path = dir.join("transcript.jsonl");
    let mut raw = String::new();
    let mut live = Mirror::default();
    for row in &rows {
        raw += &format!("{row}\n");
        std::fs::write(&path, &raw).unwrap();
        live.read("sid", &path).unwrap();
    }
    let mut whole = Mirror::default();
    whole.read("sid", &path).unwrap();
    assert_eq!(live.turns, whole.turns, "the batches it came in make no difference");
    let body = live.payload("demo", true);
    let turns = body["turns"].as_array().unwrap();
    let gone: Vec<(&str, Option<&str>)> = turns.iter().filter(|t| t["blocks"][0]["kind"] == "dequeue")
        .map(|t| (t["blocks"][0]["text"].as_str().unwrap(), t["blocks"][0]["tool"].as_str())).collect();
    assert_eq!(gone, [("first", Some("delivered")), ("second", None), ("third", Some("taken_back"))]);
    let row = turns.iter().find(|t| t["from_queue"] == true).unwrap();
    assert_eq!(row["blocks"][0]["text"], "first");
    assert_eq!(turns.last().unwrap()["gave_up"], "connection");
    assert_eq!(turns.iter().map(|t| t["idx"].as_u64().unwrap()).collect::<Vec<_>>(), (0..turns.len() as u64).collect::<Vec<_>>());
    assert_eq!(body["meta"]["turnStarted"].as_u64(), crate::transcript_facts::row_ts(&rows[3]));
    assert_eq!(Mirror::default().payload("demo", true)["meta"].get("turnStarted"), None);
    std::fs::remove_dir_all(dir).unwrap();
}


#[test]
fn system_notes_survive_the_reader_and_setting_changes_publish_without_new_text() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.agent-bus-out").join(format!("system-notes-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("transcript.jsonl");
    let text = "Stop hook feedback: Read the handoff before recapping.";
    let rows = [true, false].map(|is_meta| json!({"type":"user", "isMeta":is_meta,
        "uuid":"fixture", "sessionId":"s", "message":{"role":"user", "content":[{"type":"text", "text":text}]}}).to_string());
    std::fs::write(&path, rows.join("\n") + "\n").unwrap();
    let mut mirror = Mirror::default();
    mirror.read("s", &path).unwrap();
    assert_eq!(mirror.turns[0]["role"], "system");
    assert_eq!(mirror.turns[0]["blocks"][0]["kind"], "system_notice");
    assert_eq!(mirror.turns[1]["role"], "user");
    for mode in ["all", "compact", "hide"] {
        mirror.dirty = false;
        mirror.observe_system_messages(&json!({"systemMessages":mode}));
        assert!(mirror.dirty);
        let payload = mirror.payload("p", true);
        assert_eq!(payload["meta"]["systemMessages"], mode);
        assert_eq!(payload["turns"][0]["blocks"][0]["text"], text);
    }
    std::fs::remove_dir_all(dir).unwrap();
}


#[test]
fn machine_queue_traffic_does_not_consume_the_phone_turn_window() {
    let fixture: Value = serde_json::from_str(include_str!("../test-fixtures/sessions/system-notes.json")).unwrap();
    let rows = fixture["rows"].as_array().unwrap();
    let dir = scratch("machine-window");
    let path = dir.join("transcript.jsonl");
    let mut raw = String::new();
    let mut live = Mirror::default();
    for row in rows {
        raw += &format!("{row}\n");
        std::fs::write(&path, &raw).unwrap();
        live.read("sid", &path).unwrap();
    }
    assert_eq!(live.total, 7);
    assert_eq!(live.turns.len(), 7);
    // More hidden queue operations than WINDOW must not evict an earlier personal message.
    for i in 0..WINDOW + 1 {
        let text = format!("<cross-session-message from=\"helper\">queued {i}</cross-session-message>");
        raw += &format!("{}\n{}\n", json!({"type":"queue-operation", "operation":"enqueue", "content":text}),
            json!({"type":"queue-operation", "operation":"remove", "content":text}));
    }
    std::fs::write(&path, &raw).unwrap();
    live.read("sid", &path).unwrap();
    let mut whole = Mirror::default();
    whole.read("sid", &path).unwrap();
    assert_eq!(live.turns, whole.turns);
    assert_eq!(live.total, 7);
    let payload = live.payload("demo", true);
    let turns = payload["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 7);
    for (i, (turn, expected)) in turns.iter().zip(fixture["expected"].as_array().unwrap()).enumerate() {
        assert_eq!(turn["idx"], json!(i));
        assert_eq!(turn["role"], expected["role"]);
        assert_eq!(turn["blocks"][0]["text"], expected["blocks"][0]["text"]);
    }
    std::fs::remove_dir_all(dir).unwrap();
}

//! Rows in the order Claude Code 2.1.358 wrote them while it had no connection (#18736).
use super::*;
use serde_json::{json, Value};

fn enqueue(text: &str) -> Value { json!({"type": "queue-operation", "operation": "enqueue", "content": text, "timestamp": "2026-12-28T18:33:39.849Z"}) }
fn dequeue() -> Value { json!({"type": "queue-operation", "operation": "dequeue", "timestamp": "2026-12-28T18:33:39.864Z"}) }
fn remove(text: &str) -> Value { json!({"type": "queue-operation", "operation": "remove", "content": text, "reason": "absorbed_mid_turn"}) }
fn pop_all(text: &str) -> Value { json!({"type": "queue-operation", "operation": "popAll", "content": text}) }
fn user(text: &str, source: &str, prompt: &str, at: &str) -> Value {
    json!({"type": "user", "promptSource": source, "promptId": prompt, "timestamp": at, "message": {"role": "user", "content": text}})
}
fn request() -> Value { json!({"type": "api-request", "timestamp": "2026-12-28T18:34:01.089Z"}) }

fn lines(rows: &[Value]) -> Vec<String> { rows.iter().map(Value::to_string).collect() }
fn decode(rows: &[Value]) -> Value {
    let snap = decode_chat_lines_with_context_window(lines(rows), rows.len(), 200_000);
    json!({"turns": snap.turns, "meta": snap.meta})
}
/// (text, tool) of every marker that a message left the queue.
fn left(turns: &Value) -> Vec<(String, String)> {
    turns.as_array().unwrap().iter().filter(|t| t["blocks"][0]["kind"] == "dequeue")
        .map(|t| (t["blocks"][0]["text"].as_str().unwrap().into(), t["blocks"][0]["tool"].as_str().unwrap_or("").into())).collect()
}
fn pair(text: &str, how: &str) -> (String, String) { (text.into(), how.into()) }

#[test]
fn an_error_notice_leaves_the_model_that_answers() {
    let reply = |model: &str, text: &str| json!({"type": "assistant", "message": {"role": "assistant", "model": model, "content": [{"type": "text", "text": text}]}});
    let out = decode(&[reply("claude-opus-5-6", "Reading."), reply("<synthetic>", "API Error: Connection dropped (ECONNRESET)")]);
    assert_eq!(out["meta"]["model"], "claude-opus-5-6");
}

#[test]
fn a_dequeue_names_the_oldest_waiting_message() {
    let out = decode(&[enqueue("first"), request(), enqueue("second"), dequeue(), user("first", "queued", "p2", "2026-12-28T18:33:39.881Z")]);
    assert_eq!(left(&out["turns"]), [pair("first", "delivered")]);
    let row = out["turns"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(row["from_queue"], true);
    assert_eq!(row["blocks"][0]["text"], "first");
}

#[test]
fn a_notice_or_an_event_ahead_of_it_does_not_take_its_place() {
    let out = decode(&[
        enqueue("<task-notification>\n<task-id>x</task-id>\n</task-notification>"),
        enqueue("<event kind=\"repl-eval\" eval=\"3\"><result>4</result></event>"),
        enqueue("<cross-session-message from=\"x\">hello</cross-session-message>"),
        enqueue("typed"), dequeue(), user("typed", "queued", "p2", "2026-12-28T18:33:39.881Z"),
        // Then the other agent's, and the notices without a word in the Chat.
        dequeue(), dequeue(), dequeue(), dequeue(),
    ]);
    let gone = left(&out["turns"]);
    assert_eq!(gone.len(), 2);
    assert_eq!(gone[0], pair("typed", "delivered"));
    assert!(gone[1].0.starts_with("<cross-session-message"));
}

#[test]
fn a_message_taken_in_mid_turn_is_not_given_out_again() {
    let out = decode(&[enqueue("one"), enqueue("two"), enqueue("three"), remove("one"), remove("three"), dequeue()]);
    assert_eq!(left(&out["turns"]), [pair("one", ""), pair("three", ""), pair("two", "delivered")]);
}

#[test]
fn taking_the_queue_back_to_edit_it_empties_it() {
    let notice = "<task-notification>x</task-notification>";
    let out = decode(&[enqueue("one"), enqueue(notice), enqueue("two"), pop_all("one\ntwo"), dequeue(), enqueue("one, better"), dequeue()]);
    assert_eq!(left(&out["turns"]), [pair("one", "taken_back"), pair("two", "taken_back"), pair("one, better", "delivered")]);
}

#[test]
fn a_message_left_behind_by_a_restart_does_not_shift_the_later_ones() {
    let out = decode(&[
        enqueue("never sent"), enqueue("a"), dequeue(), user("a", "queued", "p2", "2026-12-28T18:33:39.881Z"),
        enqueue("b"), dequeue(), user("b", "queued", "p3", "2026-12-28T18:34:39.881Z"),
    ]);
    assert_eq!(left(&out["turns"]), [pair("never sent", "delivered"), pair("b", "delivered")]);
}

#[test]
fn the_queue_is_known_wherever_a_batch_or_a_partial_read_begins() {
    let rows = lines(&[enqueue("same"), enqueue("other"), dequeue(), user("same", "queued", "p2", "2026-12-28T18:33:39.881Z"),
        enqueue("same"), dequeue(), user("other", "queued", "p3", "2026-12-28T18:34:39.881Z"), dequeue()]);
    let raw = rows.join("\n") + "\n";
    let whole = left(&json!(decode_chat_lines_with_context_window(&rows, rows.len(), 200_000).turns));
    assert_eq!(whole, [pair("same", "delivered"), pair("other", "delivered"), pair("same", "delivered")]);
    let path = std::env::temp_dir().join(format!("trantor-queue-{}.jsonl", std::process::id()));
    std::fs::write(&path, &raw).unwrap();
    for cut in 0..rows.len() {
        let head = rows[..cut].iter().map(|r| format!("{r}\n")).collect::<String>();
        let before = left(&json!(decode_chat_lines_with_context_window(&rows[..cut], cut, 200_000).turns)).len();
        // The live tail, row by row after a seed.
        let mut tail = TranscriptTail::default();
        tail.seed_from_raw(&head);
        let mut live = Vec::new();
        for row in &rows[cut..] {
            let (_, batch, total) = tail.push_chunk(&format!("{row}\n"));
            live.extend(left(&json!(decode_carried_chat_lines(batch, total, 200_000, &mut tail.carried).turns)));
        }
        assert_eq!(live, whole[before..], "live from row {cut}");
        // A read that starts at that row.
        let part = read_chat_path(&path, cut).unwrap();
        assert_eq!(left(&json!(part.turns)), whole[before..], "read from row {cut}");
    }
    std::fs::remove_file(path).ok();
}

#[test]
fn the_turn_starts_with_the_first_row_of_its_prompt() {
    let result = |prompt: &str, at: &str| json!({"type": "user", "promptId": prompt, "timestamp": at,
        "message": {"content": [{"type": "tool_result", "tool_use_id": "t", "content": "ok"}]}});
    let ms = |text: &str| crate::transcript_facts::row_ts(&json!({"timestamp": text}));
    let rows = [user("go", "typed", "p1", "2026-12-28T18:32:29.353Z"), result("p1", "2026-12-28T18:32:40.000Z"),
        user("next", "queued", "p2", "2026-12-28T18:33:39.881Z"), request(), result("p2", "2026-12-28T18:41:48.505Z"),
        // A local command in between is a prompt of its own; the turn goes on under its old one.
        user("<command-name>/context</command-name>", "typed", "p3", "2026-12-28T18:42:00.000Z"), result("p2", "2026-12-28T18:42:01.000Z")];
    assert_eq!(decode(&rows[..2])["meta"]["turnStarted"].as_u64(), ms("2026-12-28T18:32:29.353Z"));
    assert_eq!(decode(&rows)["meta"]["turnStarted"].as_u64(), ms("2026-12-28T18:33:39.881Z"));
    // Rows without a prompt id, as other agents write them, claim nothing.
    let other = json!({"type": "user", "timestamp": "2026-12-28T18:32:29.353Z", "message": {"content": "hi"}});
    assert_eq!(decode(&[other])["meta"].get("turnStarted"), None);
}

#[test]
fn the_notice_that_claude_gave_up_carries_its_cause() {
    let notice = |text: &str, status: Value| json!({"type": "assistant", "isApiErrorMessage": true, "error": "server_error", "apiErrorStatus": status,
        "timestamp": "2026-12-28T18:59:09.000Z", "message": {"model": "<synthetic>", "content": [{"type": "text", "text": text}]}});
    let of = |row: Value| decode(&[row])["turns"][0]["gave_up"].clone();
    assert_eq!(of(notice("API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)", Value::Null)), "connection");
    assert_eq!(of(notice("API Error: Repeated 529 Overloaded errors. The API is at capacity", json!(529))), "overloaded");
    assert_eq!(of(notice("API Error: Request rejected (429) · This request would exceed your rate limit", json!(429))), "limit");
    assert_eq!(of(notice("You've hit your session limit · resets 3pm", json!(429))), Value::Null);
    let quoted = json!({"type": "assistant", "message": {"content": [{"type": "text", "text": "API Error: Can't reach the API server (ENOTFOUND)"}]}});
    assert_eq!(of(quoted), Value::Null);
}

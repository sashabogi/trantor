use super::*;
use serde_json::json;

fn rollout() -> Vec<String> {
    [
        json!({"type":"session_meta","payload":{"id":"codex-session", "cwd":"/project", "cli_version":"1.2", "git":{"branch":"main"}}}),
        json!({"type":"turn_context","payload":{"model":"model-from-cli"}}),
        json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"hello"}]}}),
        json!({"type":"event_msg","payload":{"type":"user_message","message":"hello"}}),
        json!({"type":"response_item","payload":{"type":"function_call","name":"exec_command","call_id":"call-1","arguments":"{\"cmd\":\"pwd\"}"}}),
        json!({"type":"response_item","payload":{"type":"function_call_output","call_id":"call-1","output":"/project"}}),
        json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ready"}]}}),
        json!({"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":250},"model_context_window":1000}}}),
        json!({"type":"event_msg","payload":{"type":"task_complete"}}),
    ].into_iter().map(|v| v.to_string()).collect()
}

#[test]
fn codex_rollout_renders_text_tools_receipts_and_metadata_once() {
    let rows = rollout();
    let snap = decode_chat_lines_with_context_window(&rows, rows.len(), 200_000);
    assert_eq!(snap.turns.len(), 3);
    assert_eq!(snap.turns[0].blocks[0].text, "hello");
    assert_eq!(snap.turns[1].blocks[0].tool.as_deref(), Some("exec_command"));
    assert_eq!(snap.turns[2].blocks[0].text, "ready");
    assert_eq!(snap.results[0].tool_id, "call-1");
    assert_eq!(snap.results[0].preview, "/project");
    assert_eq!(snap.receipt_texts, ["hello"]);
    assert_eq!(snap.meta.model, "model-from-cli");
    assert_eq!(snap.meta.version, "1.2");
    assert_eq!(snap.meta.context.tokens, Some(250));
    assert_eq!(snap.meta.context.window, 1000);
    assert!(snap.turn_ended);
}

#[test]
fn incremental_codex_tail_keeps_its_context_window_and_partial_row() {
    let rows = rollout();
    let raw = rows.join("\n") + "\n";
    let mut tail = TranscriptTail::default();
    let split = raw.len() - 5;
    let (_, first, total) = tail.push_chunk(&raw[..split]);
    let mut meta = decode_chat_lines_with_context_window(first, total, 200_000).meta;
    let (_, last, total) = tail.push_chunk(&raw[split..]);
    let snap = decode_chat_lines_with_context_window(last, total, 200_000);
    assert!(snap.turn_ended);
    merge_chat_meta(&mut meta, snap.meta);
    assert_eq!(meta.context.window, 1000);
    assert_eq!(meta.context.tokens, Some(250));
    assert_eq!(total, rows.len());
}

#[test]
fn provider_rows_are_not_dropped_when_the_operator_pastes_a_large_message() {
    let row = json!({"type":"response_item","payload":{"type":"message", "role":"user",
        "content":[{"type":"input_text","text":"x".repeat(BIG_ROW_BYTES + 10)}]}}).to_string();
    assert!(!skippable_big_row(&row));
    let snapshot = decode_chat_lines_with_context_window([row], 1, 200_000);
    assert_eq!(snapshot.receipt_texts[0].len(), BIG_ROW_BYTES + 10);
}

#[test]
fn recorded_provider_metadata_and_rollout_identity_are_required() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.agent-bus-out").join(format!("s4-binding-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let root = root.canonicalize().unwrap();
    let path = root.join("rollout.jsonl");
    std::fs::write(root.join("orch-sessions.txt"), format!("p\tsid\tcodex\t{}\nlegacy\told\n", path.display())).unwrap();
    assert_eq!(recorded_orchestrator(&root, "p"), Some(("sid".into(), "codex".into(), Some(path.clone()))));
    assert_eq!(recorded_orchestrator(&root, "legacy"), Some(("old".into(), "claude".into(), None)));
    let row = json!({"type":"session_meta","payload":{"id":"sid","cwd":root}});
    std::fs::write(&path, format!("{row}\n")).unwrap();
    assert!(sessions::transcript_matches(&path, &root, "sid", "codex"));
    assert!(!sessions::transcript_matches(&path, &root, "other", "codex"));
    assert!(!sessions::transcript_matches(&path, root.parent().unwrap(), "sid", "codex"));
    std::fs::remove_dir_all(root).unwrap();
}

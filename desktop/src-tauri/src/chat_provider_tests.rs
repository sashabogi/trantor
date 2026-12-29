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

const OPENCODE: &str = include_str!("../test-fixtures/sessions/opencode-normalized.jsonl");

#[test]
fn opencode_normalized_stream_preserves_second_turn_and_partial_rows() {
    let mut tail = TranscriptTail::default();
    let split = OPENCODE.find("Second provider reply").unwrap() + 8;
    let (_, first, total) = tail.push_chunk(&OPENCODE[..split]);
    let first = decode_chat_lines_with_context_window(first, total, 200_000);
    assert_eq!(first.meta.model, "deepseek/fixture-model");
    assert_eq!(first.meta.context.window, 0);
    assert_eq!(first.receipt_texts, ["Please take over.", "Second operator message"]);
    assert_eq!(first.results.len(), 1);
    assert_eq!(first.results[0].tool_id, "call_read");
    assert!(!first.turns.iter().flat_map(|t| &t.blocks).any(|b| b.text.contains("Second provider reply")));
    let (_, last, total) = tail.push_chunk(&OPENCODE[split..]);
    let last = decode_chat_lines_with_context_window(last, total, 200_000);
    assert_eq!(last.turns.len(), 1);
    assert_eq!(last.turns[0].role, "assistant");
    assert_eq!(last.turns[0].blocks[0].text, "Second provider reply");
    assert_eq!(total, OPENCODE.lines().count());
    let all = decode_chat_lines_with_context_window(OPENCODE.lines(), total, 200_000);
    assert_eq!(all.turns.len(), 5);
    assert!(!all.turns.iter().flat_map(|t| &t.blocks).any(|b| b.text.contains("reasoning") || b.text.contains("Partial answer")));
}

#[test]
fn opencode_binding_and_pane_identity_require_the_same_recorded_provider() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.agent-bus-out").join(format!("opencode-binding-{}", std::process::id()));
    std::fs::create_dir_all(root.join("orchestrator-transcripts")).unwrap();
    let root = root.canonicalize().unwrap();
    let path = root.join("orchestrator-transcripts/ses_fixture.jsonl");
    let mut header: serde_json::Value = serde_json::from_str(OPENCODE.lines().next().unwrap()).unwrap();
    header["payload"]["cwd"] = json!(root);
    for (agent, model) in [("deepseek", "deepseek/fixture-model"), ("glm", "zai-coding-plan/fixture-model")] {
        header["payload"]["agent"] = agent.into();
        header["payload"]["model"] = model.into();
        std::fs::write(&path, format!("{header}\n")).unwrap();
        std::fs::write(root.join("orch-sessions.txt"), format!("p\tses_fixture\t{agent}\t{}\n", path.display())).unwrap();
        assert_eq!(ChatBinding::source(&root, "p", &root, "ses_fixture", "opencode", true), Some((agent.into(), path.clone())));
        assert_eq!(sessions::open_code_pane_agent(&root, "ses_fixture", Some(&root)), Some(agent.into()));
        assert_eq!(sessions::open_code_pane_agent(&root, "ses_fixture", None), Some(agent.into()));
        assert!(ChatBinding::source(&root, "p", &root, "ses_other", "opencode", true).is_none());
        assert!(ChatBinding::source(&root, "p", root.parent().unwrap(), "ses_fixture", "opencode", true).is_none());
        assert!(sessions::open_code_pane_agent(&root, "ses_fixture", root.parent()).is_none());
        assert!(!sessions::transcript_matches(&path, &root, "ses_fixture", "codex"));
        // A stale durable choice must not grant input or change the pane's observed provider.
        std::fs::write(root.join("orch-sessions.txt"), format!("p\tses_fixture\tclaude\t{}\n", path.display())).unwrap();
        assert!(ChatBinding::source(&root, "p", &root, "ses_fixture", "opencode", true).is_none());
        assert_eq!(sessions::open_code_pane_agent(&root, "ses_fixture", Some(&root)), Some(agent.into()));
    }
    let copied = root.join("copied.jsonl");
    std::fs::copy(&path, &copied).unwrap();
    std::fs::write(root.join("orch-sessions.txt"), format!("p\tses_fixture\tglm\t{}\n", copied.display())).unwrap();
    assert!(ChatBinding::source(&root, "p", &root, "ses_fixture", "opencode", true).is_none(), "foreign projection path");
    std::fs::write(root.join("orch-sessions.txt"), "p\tses_fixture\tglm\n").unwrap();
    assert!(ChatBinding::source(&root, "p", &root, "ses_fixture", "opencode", true).is_none(), "no recorded path");
    for (key, value) in [("harness", "codex"), ("id", "ses_other"), ("agent", "unknown"), ("model", "deepseek/foreign"), ("cwd", "relative")] {
        let mut invalid = header.clone();
        invalid["payload"][key] = value.into();
        std::fs::write(&path, format!("{invalid}\n")).unwrap();
        assert!(sessions::open_code_pane_agent(&root, "ses_fixture", Some(&root)).is_none(), "{key}");
    }
    std::fs::write(&path, header.to_string()).unwrap();
    assert!(sessions::open_code_pane_agent(&root, "ses_fixture", None).is_none(), "partial header");
    header["normalized"] = 2.into();
    std::fs::write(&path, format!("{header}\n")).unwrap();
    assert!(sessions::open_code_pane_agent(&root, "ses_fixture", None).is_none(), "unknown format");
    std::fs::remove_dir_all(root).unwrap();
}


#[test]
fn machine_notes_keep_provenance_and_personal_copies_stay_personal() {
    let notes = [
        "Stop hook feedback: Read the handoff before recapping.",
        "Another Claude session sent a message:\n<agent-message from=\"helper\">Ready</agent-message>",
        "<system-reminder>Read your inbox.</system-reminder>",
        "You have just taken over via handoff. Recap now per your instructions.",
    ];
    for text in notes {
        for meta in [true, false] {
            let row = json!({"parentUuid":"previous", "uuid":"note", "sessionId":"fixture-session",
                "type":"user", "isMeta":meta, "timestamp":"2026-12-29T08:45:00Z",
                "message":{"role":"user", "content":[{"type":"text", "text":text}]}}).to_string();
            let snap = decode_chat_lines_with_context_window([row], 1, 200_000);
            assert_eq!(snap.turns.len(), 1, "{text}");
            assert_eq!(snap.turns[0].role, if meta { "system" } else { "user" });
            assert_eq!(snap.turns[0].blocks[0].kind, if meta { "system_notice" } else { "text" });
            assert_eq!(snap.turns[0].blocks[0].text, text);
            assert_eq!(snap.receipt_texts, [text]);
        }
    }
}


#[test]
fn provider_normalization_keeps_explicit_authorship() {
    for is_meta in [true, false] {
        let row = json!({"role":"user", "isMeta":is_meta,
            "content":[{"type":"text", "text":"Another Claude session sent a message: hello"}]}).to_string();
        let snap = decode_chat_lines_with_context_window([row], 1, 200_000);
        assert_eq!(snap.turns[0].role, if is_meta { "system" } else { "user" });
    }
}

#[test]
fn queued_machine_notes_wait_for_the_real_row() {
    let text = "Another Claude session sent a message: hello";
    let rows = [json!({"type":"queue-operation", "operation":"enqueue", "content":text}),
        json!({"type":"queue-operation", "operation":"remove", "content":text}),
        json!({"type":"user", "promptSource":"system", "isMeta":true, "message":{"role":"user", "content":text}})];
    let snap = decode_chat_lines_with_context_window(rows.iter().map(ToString::to_string), rows.len(), 200_000);
    assert_eq!(snap.turns.len(), 1);
    assert_eq!(snap.turns[0].role, "system");
    assert_eq!(snap.turns[0].blocks[0].kind, "system_notice");
}


#[test]
fn real_shaped_machine_sequence_keeps_only_four_typed_messages_and_three_notes() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!("../test-fixtures/sessions/system-notes.json")).unwrap();
    let rows: Vec<String> = fixture["rows"].as_array().unwrap().iter().map(ToString::to_string).collect();
    let snap = decode_chat_lines_with_context_window(&rows, rows.len(), 200_000);
    let expected = fixture["expected"].as_array().unwrap();
    assert_eq!(snap.turns.len(), 7);
    for (turn, expected) in snap.turns.iter().zip(expected) {
        assert_eq!(turn.role, expected["role"].as_str().unwrap());
        assert_eq!(turn.blocks[0].kind, expected["blocks"][0]["kind"].as_str().unwrap());
        assert_eq!(turn.blocks[0].text, expected["blocks"][0]["text"].as_str().unwrap());
        assert_eq!(turn.user_authored, (turn.role == "user").then_some(true));
    }
}

#[test]
fn observed_authorship_overrides_words_and_system_wins_over_false_meta() {
    for source in ["typed", "system"] {
        let row = json!({"type":"user", "promptSource":source, "isMeta":false,
            "message":{"role":"user", "content":"Stop hook feedback: exact copy"}}).to_string();
        let snap = decode_chat_lines_with_context_window([row], 1, 200_000);
        assert_eq!(snap.turns[0].role, if source == "typed" { "user" } else { "system" });
    }
    let row = json!({"type":"user", "promptSource":"system", "message":{"role":"user", "content":"A machine notice without a recognized prefix"}}).to_string();
    let snap = decode_chat_lines_with_context_window([row], 1, 200_000);
    assert_eq!(snap.turns[0].role, "system");
}


#[test]
fn hidden_machine_payloads_stay_hidden_but_typed_copies_survive() {
    let payloads = [
        "<event kind=\"repl-eval\" eval=\"1\"><result>done</result></event>",
        "<event kind=\"repl-status\" pending=\"0\">done</event>",
        "<task-notification><task-id>task</task-id></task-notification>",
        "<system-reminder><task-notification>done</task-notification></system-reminder>",
        "[Image: original 2600x1040, displayed at 1300x520. Multiply coordinates by 2 to map to original image.]",
        "Base directory for this skill: /projects/example/skills/review",
    ];
    for text in payloads {
        for metadata in [json!({}), json!({"isMeta":true}), json!({"promptSource":"system"}), json!({"promptSource":"typed"})] {
            let mut row = json!({"type":"user", "message":{"role":"user", "content":[{"type":"text", "text":text}]}});
            for (key, value) in metadata.as_object().unwrap() { row[key] = value.clone(); }
            let snap = decode_chat_lines_with_context_window([row.to_string()], 1, 200_000);
            if metadata["promptSource"] == "typed" {
                assert_eq!(snap.turns.len(), 1, "typed: {text}");
                assert_eq!(snap.turns[0].role, "user");
                assert_eq!(snap.turns[0].blocks[0].text, text);
            } else { assert!(snap.turns.is_empty(), "hidden: {text}"); }
        }
    }
}

#[test]
fn filtering_hidden_text_does_not_discard_a_tool_result_in_the_same_record() {
    let row = json!({"type":"user", "promptSource":"system", "isMeta":true, "message":{"role":"user", "content":[
        {"type":"text", "text":"<task-notification>finished</task-notification>"},
        {"type":"tool_result", "tool_use_id":"read-1", "content":"file contents"}
    ]}}).to_string();
    let snap = decode_chat_lines_with_context_window([row], 1, 200_000);
    assert!(snap.turns.is_empty());
    assert_eq!(snap.results.len(), 1);
    assert_eq!(snap.results[0].tool_id, "read-1");
    assert_eq!(snap.results[0].preview, "file contents");
}

#[test]
fn old_fieldless_notes_keep_text_fallback_and_plain_messages_stay_personal() {
    for text in ["Stop hook feedback: read the handoff.", "<cross-session-message from=\"helper\">ready</cross-session-message>",
        "You have just taken over via handoff. Recap now per your instructions."] {
        let row = json!({"type":"user", "message":{"role":"user", "content":text}}).to_string();
        let snap = decode_chat_lines_with_context_window([row], 1, 200_000);
        assert_eq!(snap.turns[0].role, "system");
        assert_eq!(snap.turns[0].blocks[0].text, text);
    }
    let row = json!({"type":"user", "message":{"role":"user", "content":"Please review the change."}}).to_string();
    let snap = decode_chat_lines_with_context_window([row], 1, 200_000);
    assert_eq!(snap.turns[0].role, "user");
}

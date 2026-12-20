use super::*;

#[test]
fn codex_phone_mirror_reads_rollout_and_does_not_repeat_event_messages() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.agent-bus-out")
        .join(format!("s4-phone-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("rollout.jsonl");
    let text = |role: &str, text: &str| json!({"type":"response_item","payload":{"type":"message","role":role,
        "content":[{"type":if role == "user" { "input_text" } else { "output_text" },"text":text}]}}).to_string();
    let initial = format!("{}\n{}\n{}\n", json!({"type":"turn_context","payload":{"model":"cli-model"}}),
        text("user", "phone prompt"), json!({"type":"event_msg","payload":{"type":"user_message","message":"phone prompt"}}));
    std::fs::write(&path, &initial).unwrap();
    let mut mirror = Mirror::default();
    mirror.read("codex-id", &path).unwrap();
    assert_eq!(mirror.total, 1);
    assert_eq!(mirror.meta.model, "cli-model");
    std::fs::write(&path, format!("{initial}{}\n", text("assistant", "received"))).unwrap();
    mirror.read("codex-id", &path).unwrap();
    assert_eq!(mirror.total, 2);
    assert_eq!(mirror.turns[1]["blocks"][0]["text"], "received");
    assert!(!mirror.read("codex-id", &path).unwrap());
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn phone_binding_rejects_requests_from_the_previous_agent_or_pane() {
    let binding = chat::ChatBinding {
        project:"trantor".into(), machine:"local".into(), seat:"orchestrator".into(), pane:"w1:p2".into(),
        session_id:"codex-id".into(), worktree:PathBuf::from("/project"), agent:"codex".into(), transcript:PathBuf::from("/rollout.jsonl"),
    };
    assert!(binding.matches_request("trantor", "w1:p2", Some("codex-id")));
    assert!(!binding.matches_request("trantor", "w1:p2", Some("previous-claude-id")));
    assert!(!binding.matches_request("trantor", "w1:p1", Some("codex-id")));
    assert!(!binding.matches_request("other", "w1:p2", Some("codex-id")));
    assert!(!binding.matches_request("trantor", "w1:p2", None));
}

#[test]
fn codex_blocked_prompt_keeps_the_native_screen_without_claude_answer_keys() {
    let mut mirror = Mirror::default();
    let states = HashMap::from([("w1:p1".into(), "blocked".into())]);
    mirror.observe("codex-id", Some(&states), "w1:p1", 100,
        || asks::OpenPrompt::Unknown, || "Would you like to run this command?".into());
    let prompt = mirror.prompt.unwrap();
    assert_eq!(prompt["answerable"], false);
    assert_eq!(prompt["options"], json!([]));
    assert!(prompt["text"].to_string().contains("Would you like"));
}

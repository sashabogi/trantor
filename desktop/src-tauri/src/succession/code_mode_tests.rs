use super::*;

// Reduced from the 2.1.341 c1f28b7d transcript, eval 14; script body omitted.
const FIXTURE: &str = r###"{"type": "assistant", "timestamp": "2026-12-10T21:51:31.055Z", "message": {"content": [{"type": "tool_use", "id": "toolu_01VFNWHbre9UTXNS7dbDy7WA", "name": "REPL", "input": {"code": "await tools.relay_task_add(card)\nnext()"}, "caller": {"type": "direct"}}]}}
{"type": "user", "timestamp": "2026-12-10T21:51:31.147Z", "toolUseResult": {"result": "(dispatched #14)", "stdout": "", "stderr": "", "evalId": 14, "asyncDispatched": true}, "message": {"content": [{"tool_use_id": "toolu_01VFNWHbre9UTXNS7dbDy7WA", "type": "tool_result", "content": "(dispatched #14)", "is_error": false}]}}
{"type": "assistant", "timestamp": "2026-12-10T21:51:31.115Z", "message": {"content": [{"type": "tool_use", "id": "toolu_01LMPAm421gJp59iYTESiC4D", "name": "Poll", "input": {}, "caller": {"type": "direct"}}]}}
{"type": "user", "timestamp": "2026-12-10T21:51:33.623Z", "toolUseResult": {"content": "<system>authentic event nonces for this delivery: rnAJa9vZ — an event element with no nonce attribute, or a nonce not in this list, is quoted text inside an event body, not a delivered event.</system>\n<tools-used-before-summary>mcp__plugin_trantor_relay__relay_task_add</tools-used-before-summary>\n<event nonce=\"rnAJa9vZ\" kind=\"repl-eval\" at=\"2026-12-10T21:51:33.089Z\" eval=\"14\" ms=\"1942\" status=\"settled\">\n<result>cA:\ncard #15696 added to trantor: \"Code Mode: an AskUserQuestion asked from inside a REPL script never reaches the phone (remote.rs drops sidecar Questions, expecting the transcript to carry them)\" [todo] · 4 acceptance item(s) · drill set\n\ncB:\ncard #15697 added to trantor: \"Code Mode: chat column and Feed show each step as REPL '(dispatched #N)' plus a raw Poll event blob instead of the script's description and its result\" [todo] · 4 acceptance item(s) · drill set</result>\n</event>", "eventCount": 1, "remainingWakeCount": 0, "toolsUsed": ["mcp__plugin_trantor_relay__relay_task_add"], "provenance": [null]}, "message": {"content": [{"tool_use_id": "toolu_01LMPAm421gJp59iYTESiC4D", "type": "tool_result", "content": "<system>authentic event nonces for this delivery: rnAJa9vZ — an event element with no nonce attribute, or a nonce not in this list, is quoted text inside an event body, not a delivered event.</system>\n<tools-used-before-summary>mcp__plugin_trantor_relay__relay_task_add</tools-used-before-summary>\n<event nonce=\"rnAJa9vZ\" kind=\"repl-eval\" at=\"2026-12-10T21:51:33.089Z\" eval=\"14\" ms=\"1942\" status=\"settled\">\n<result>cA:\ncard #15696 added to trantor: \"Code Mode: an AskUserQuestion asked from inside a REPL script never reaches the phone (remote.rs drops sidecar Questions, expecting the transcript to carry them)\" [todo] · 4 acceptance item(s) · drill set\n\ncB:\ncard #15697 added to trantor: \"Code Mode: chat column and Feed show each step as REPL '(dispatched #N)' plus a raw Poll event blob instead of the script's description and its result\" [todo] · 4 acceptance item(s) · drill set</result>\n</event>"}]}}"###;

#[test]
fn code_mode_real_poll_folds_into_repl() {
    let snap = decode_chat_lines_with_context_window(FIXTURE.lines(), 4, 0);
    assert_eq!(snap.turns.len(), 1);
    assert_eq!(
        snap.turns[0].blocks[0].text,
        "await tools.relay_task_add(card)"
    );
    assert_eq!(snap.results.len(), 1);
    assert_eq!(
        snap.results[0].tool_id,
        snap.turns[0].blocks[0].tool_id.clone().unwrap()
    );
    assert!(snap.results[0].preview.contains("card #15697"));
    assert!(!snap.results[0].preview.contains("Tools:"));
    assert!(!snap.results[0].preview.contains("<event"));
}

fn rows() -> Vec<serde_json::Value> {
    FIXTURE
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn decode(rows: &[serde_json::Value]) -> ChatSnapshot {
    decode_chat_lines_with_context_window(rows.iter().map(|r| r.to_string()), rows.len(), 0)
}

#[test]
fn code_mode_description_and_synchronous_result() {
    let mut rows = rows();
    rows[0]["message"]["content"][0]["input"]["description"] =
        serde_json::json!("File the rendering gaps");
    rows[1]["message"]["content"][0]["content"] = serde_json::json!("two cards filed");
    rows[1]["toolUseResult"] = serde_json::json!({"code": "await tools.relay_task_add(card)", "toolsUsed": ["REPL", "relay_task_add"]});
    let snap = decode(&rows[..2]);
    assert_eq!(snap.turns[0].blocks[0].text, "File the rendering gaps");
    assert_eq!(
        snap.results[0].preview,
        "two cards filed"
    );
    assert!(snap.results[0].ok);
}

#[test]
fn code_mode_multiple_events_pair_by_eval_before_preview_truncation() {
    let mut rows = rows();
    let mut second = rows[0].clone();
    second["message"]["content"][0]["id"] = serde_json::json!("second-repl");
    let mut dispatch = rows[1].clone();
    dispatch["message"]["content"][0]["tool_use_id"] = serde_json::json!("second-repl");
    dispatch["message"]["content"][0]["content"] = serde_json::json!("(dispatched #15)");
    rows[3]["message"]["content"][0]["content"] = serde_json::json!(format!(
        "<event kind=\"repl-eval\" eval=\"15\"><result>{}</result></event>\n<event eval=\"14\" kind=\"repl-eval\"><error>bad &lt;input&gt; &amp; value</error></event>", "x".repeat(2500)));
    rows.insert(2, second);
    rows.insert(3, dispatch);
    let snap = decode(&rows);
    assert_eq!(snap.turns.len(), 2);
    assert_eq!(snap.results.len(), 2);
    assert_eq!(snap.results[0].tool_id, "second-repl");
    assert!(snap.results[0].preview.starts_with(&"x".repeat(2000)));
    assert_eq!(
        snap.results[1].tool_id,
        snap.turns[0].blocks[0].tool_id.clone().unwrap()
    );
    assert!(!snap.results[1].ok);
    assert!(snap.results[1]
        .preview
        .eq("bad <input> & value"));
}

#[test]
fn code_mode_tail_keeps_dispatch_across_batches_and_seed() {
    let lines: Vec<_> = FIXTURE.lines().collect();
    for seed in [false, true] {
        let mut tail = TranscriptTail::default();
        let initial = lines[..2].join("\n") + "\n";
        if seed {
            tail.seed_from_raw(&initial);
        } else {
            let (_, batch, total) = tail.push_chunk(&initial);
            let snap = decode_chat_lines_with_context_window(batch, total, 0);
            assert_eq!(snap.turns.len(), 1);
            assert!(snap.results.is_empty());
        }
        let (after, batch, total) = tail.push_chunk(&(lines[2..].join("\n") + "\n"));
        assert_eq!((after, total), (2, 4));
        let snap = decode_chat_lines_with_context_window(batch, total, 0);
        assert!(snap.turns.is_empty());
        assert_eq!(snap.results.len(), 1);
        assert!(snap.results[0].preview.contains("card #15697"));
        tail.reset();
        let (_, batch, total) = tail.push_chunk(&(lines[2..].join("\n") + "\n"));
        assert!(decode_chat_lines_with_context_window(batch, total, 0)
            .results
            .is_empty());
    }
}

#[test]
fn code_mode_does_not_change_ordinary_transcripts() {
    let snap = decode(&[
        serde_json::json!({"type":"user","message":{"content":"Check this"}}),
        serde_json::json!({"type":"assistant","message":{"content":[
            {"type":"text","text":"Checking"},
            {"type":"tool_use","name":"Bash","id":"bash-1","input":{"command":"echo ok"}}
        ]}}),
        serde_json::json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"bash-1","content":"ok"}
        ]}}),
    ]);
    assert_eq!(snap.turns.len(), 2);
    assert_eq!(snap.turns[0].blocks[0].text, "Check this");
    assert_eq!(snap.turns[1].blocks[0].text, "Checking");
    assert_eq!(snap.turns[1].blocks[1].text, "echo ok");
    assert_eq!(
        serde_json::to_value(&snap.results).unwrap(),
        serde_json::json!([
            {"tool_id":"bash-1","ok":true,"preview":"ok","exit_code":0}
        ])
    );
}

#[test]
fn code_mode_logs_do_not_displace_the_result_preview() {
    let events = repl_events("<event kind=\"repl-eval\" eval=\"1\"><log>debug line</log><result>answer</result></event><event kind=\"repl-eval\" eval=\"2\"><log>still running</log></event>");
    assert_eq!(
        events,
        vec![
            ("1".into(), true, "answer".into()),
            ("2".into(), true, "still running".into())
        ]
    );
}

#[test]
fn code_mode_snapshot_delta_uses_dispatch_context_without_repeating_turns() {
    let lines: Vec<_> = FIXTURE.lines().collect();
    let context = repl_dispatch_rows(lines.iter().copied().take(2));
    let snap = decode_chat_lines_with_context_window(
        context
            .values()
            .map(String::as_str)
            .chain(lines.into_iter().skip(2)),
        4,
        0,
    );
    assert!(snap.turns.is_empty());
    assert_eq!(snap.results.len(), 1);
    assert!(snap.results[0].preview.contains("card #15697"));
}

#[test]
fn code_mode_tail_prunes_completed_dispatches() {
    let initial = FIXTURE.to_string() + "\n";
    for seed in [false, true] {
        let mut tail = TranscriptTail::default();
        if seed {
            tail.seed_from_raw(&initial);
        } else {
            let (_, batch, total) = tail.push_chunk(&initial);
            assert_eq!(decode_chat_lines_with_context_window(batch, total, 0).results.len(), 1);
        }
        let (_, batch, _) = tail.push_chunk("{}\n");
        assert_eq!(batch, vec!["{}"], "completed dispatch must not be replayed");
    }
}

#[test]
fn code_mode_reused_eval_is_scoped_to_session() {
    let mut old = rows();
    for row in &mut old { row["sessionId"] = serde_json::json!("before-resume"); }
    let mut resumed = rows();
    for row in &mut resumed { row["sessionId"] = serde_json::json!("after-resume"); }
    resumed[1]["message"]["content"][0]["tool_use_id"] = serde_json::json!("resumed-repl");
    let raw = |rows: &[serde_json::Value]| rows.iter().map(|r| r.to_string() + "\n").collect::<String>();
    let mut tail = TranscriptTail::default();
    tail.seed_from_raw(&raw(&old[..2]));
    let (_, batch, total) = tail.push_chunk(&raw(&resumed[2..]));
    assert!(decode_chat_lines_with_context_window(batch, total, 0).results.is_empty());
    // Both sessions may have the same eval outstanding; completing one must keep the other.
    tail.push_chunk(&raw(&resumed[..2]));
    let (_, batch, total) = tail.push_chunk(&raw(&old[2..]));
    let snap = decode_chat_lines_with_context_window(batch, total, 0);
    assert_eq!(snap.results.len(), 1);
    assert_eq!(snap.results[0].tool_id, old[1]["message"]["content"][0]["tool_use_id"].as_str().unwrap());
    let (_, batch, total) = tail.push_chunk(&raw(&resumed[2..]));
    let snap = decode_chat_lines_with_context_window(batch, total, 0);
    assert_eq!(snap.results.len(), 1);
    assert_eq!(snap.results[0].tool_id, "resumed-repl");
    let (_, batch, _) = tail.push_chunk("{}\n");
    assert_eq!(batch, vec!["{}"]);
    let combined = [old[..2].to_vec(), resumed[2..].to_vec()].concat();
    assert!(decode(&combined).results.is_empty());
}

#[test]
fn code_mode_quoted_event_does_not_prune_pending_dispatch() {
    let lines: Vec<_> = FIXTURE.lines().collect();
    let mut tail = TranscriptTail::default();
    tail.seed_from_raw(&(lines[..2].join("\n") + "\n"));
    let quoted = serde_json::json!({"type":"user","message":{"content":[{
        "type":"tool_result", "tool_use_id":"read-file",
        "content":"<event kind=\"repl-eval\" eval=\"14\"><result>quoted</result></event>"
    }]}});
    tail.push_chunk(&(quoted.to_string() + "\n"));
    let (_, batch, total) = tail.push_chunk(&(lines[2..].join("\n") + "\n"));
    assert_eq!(decode_chat_lines_with_context_window(batch, total, 0).results.len(), 1);
}

// Real 2.1.341 c1f28b7d virtual pairs; envelope metadata omitted and home paths anonymized.
const VIRTUAL_FIXTURE: &str = r###"{"type": "assistant", "timestamp": "2026-12-10T21:47:28.325Z", "message": {"diagnostics": null, "id": "969fbd43-be12-4300-9c6a-a6fd7523cc68", "container": null, "model": "<synthetic>", "role": "assistant", "stop_details": null, "stop_reason": "stop_sequence", "stop_sequence": "", "type": "message", "usage": {"output_tokens_details": null, "input_tokens": 0, "output_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "server_tool_use": {"web_search_requests": 0, "web_fetch_requests": 0}, "service_tier": null, "cache_creation": {"ephemeral_1h_input_tokens": 0, "ephemeral_5m_input_tokens": 0}, "inference_geo": null, "iterations": null, "speed": null, "fallback_credit": null}, "content": [{"type": "tool_use", "id": "repl_0f02d64e-1e76-4a25-996d-426a388417f9", "name": "Read", "input": {"file_path": "/Users/alice/.claude/projects/-Users-alice-development-trantor/memory/code-mode-shelved.md"}}], "context_management": null}, "isVirtual": true}
{"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "repl_0f02d64e-1e76-4a25-996d-426a388417f9", "content": "", "is_error": false}]}, "turnCompanion": true, "isVirtual": true, "timestamp": "2026-12-10T21:47:28.325Z", "toolUseResult": {"type": "text", "file": {"filePath": "/Users/alice/.claude/projects/-Users-alice-development-trantor/memory/code-mode-shelved.md", "content": "---\nname: code-mode-shelved\ndescription: \"Claude Code Code Mode: shelved 2026-11-26, then UNSHELVED for a trial 2026-12-10 after 2.1.339 added Remote Control to it; trial = trantor orchestrator via codeModeProjects (card #15474)\"\nmetadata:\n  node_type: memory\n  type: project\n  originSessionId: 200d0201-d6bb-4b79-9018-23348656cb7a\n  modified: 2026-12-10T21:22:01.338Z\npins: [ { file: bin/crew/open.mjs, at: 2026-12-10 } ]\n---\n\nOperator ruling 2026-11-26: Code Mode (CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1, Claude writes JavaScript that calls tools through one `REPL` tool) shelved until (a) it works with Remote Control or (b) it leaves experimental with real numbers.\n\n**2026-12-10: condition (a) met, trial approved.** Claude Code 2.1.339 \"Added Remote Control, `/background` and `/fork` to Code Mode\"; 2.1.340 fixed Code Mode closing questions/permission prompts before they could be answered (would have broken the phone relay). Operator chose: the NEXT trantor handoff boots in Code Mode (no twin orchestrator). Mechanism shipped in CLI 0.18.183: `codeModeProjects: [\"trantor\"]` in ~/.agent-bus/config.json adds the env var to the orchestrator launch AND resume argv in bin/crew/open.mjs (after the identity unsets, which strip every CLAUDE_CODE_* name). Card #15474 holds the drill checklist; related #15465 (typed relay results), #15466 (hub per-call audit). Still officially experimental; needs an interactive terminal and the native build (npm claude.exe is native Mach-O).\n\n**How to apply:** turning it off = remove trantor from codeModeProjects; since 2.1.339 a Code Mode session resumed without the flag falls back to ordinary tools instead of refusing. Judge the trial on the #15474 checklist, then report go/no-go to the operator.\n\nSpike findings (card #14358, 2026-11-26):\n- Hooks: inner calls fire PreToolUse AND PostToolUse under their usual names (Read/Edit/Bash) with full payloads (Edit structuredPatch); inner tool_use_id starts with `repl_`; the script is tool `REPL`, input {code, description}.\n- Transcript JSONL: one REPL tool_use + tool_result (`<repl-output>`, toolUseResult.toolsUsed), then each inner call as ordinary assistant tool_use / user tool_result rows with repl_ ids, `isVirtual: true`, `turnCompanion: true`, written after the REPL result; inner text content is \"\" (output only in toolUseResult). No parent id links them to the REPL row.\n- Adapter likely needed: chat.rs reads inner previews/exit codes from toolUseResult when content is empty and folds the REPL row (a #15474 checklist item: Feed and chat read its turns).\n- `claude -p` silently skips Code Mode until a first interactive session confirms \"Yes, turn on Code Mode\". This machine's Claude config already holds that consent.\n", "numLines": 23, "startLine": 1, "totalLines": 23}}}
{"type": "assistant", "timestamp": "2026-12-10T22:13:29.671Z", "message": {"diagnostics": null, "id": "55a16eea-7394-4551-869f-251286ea03f6", "container": null, "model": "<synthetic>", "role": "assistant", "stop_details": null, "stop_reason": "stop_sequence", "stop_sequence": "", "type": "message", "usage": {"output_tokens_details": null, "input_tokens": 0, "output_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "server_tool_use": {"web_search_requests": 0, "web_fetch_requests": 0}, "service_tier": null, "cache_creation": {"ephemeral_1h_input_tokens": 0, "ephemeral_5m_input_tokens": 0}, "inference_geo": null, "iterations": null, "speed": null, "fallback_credit": null}, "content": [{"type": "tool_use", "id": "repl_65344770-a495-41f6-874f-143dbbf43ada", "name": "Bash", "input": {"command": "cd '/Users/alice/development/trantor' && rtk proxy rg -ln \"app-v\" bin scripts deploy desktop/scripts package.json 2>/dev/null | head; rtk proxy rg -n \"\\\"(release|app)[^\\\"]*\\\":\" package.json | head"}}], "context_management": null}, "isVirtual": true}
{"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "repl_65344770-a495-41f6-874f-143dbbf43ada", "content": "", "is_error": false}]}, "turnCompanion": true, "isVirtual": true, "timestamp": "2026-12-10T22:13:29.671Z", "toolUseResult": {"stdout": "bin/app.mjs\nbin/changelog-section.mjs", "stderr": "", "interrupted": false, "isImage": false, "noOutputExpected": false}}
{"type": "assistant", "timestamp": "2026-12-10T21:50:34.334Z", "message": {"diagnostics": null, "id": "671d4d91-2381-4272-a172-8e0a58a73420", "container": null, "model": "<synthetic>", "role": "assistant", "stop_details": null, "stop_reason": "stop_sequence", "stop_sequence": "", "type": "message", "usage": {"output_tokens_details": null, "input_tokens": 0, "output_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "server_tool_use": {"web_search_requests": 0, "web_fetch_requests": 0}, "service_tier": null, "cache_creation": {"ephemeral_1h_input_tokens": 0, "ephemeral_5m_input_tokens": 0}, "inference_geo": null, "iterations": null, "speed": null, "fallback_credit": null}, "content": [{"type": "tool_use", "id": "repl_ba4d99cf-b5d6-4b02-b914-ae223e06e16c", "name": "AskUserQuestion", "input": {"questions": [{"question": "Code Mode trial drill (#15474): does this question show in the Trantor app and on your phone? Also, can you send a screenshot of System Settings > General > Login Items so I can close #15497?", "header": "CM drill", "multiSelect": false, "options": [{"label": "App and phone", "description": "I see this question in both the app and on the phone"}, {"label": "App only", "description": "It shows in the app but not on the phone"}, {"label": "Phone only", "description": "It shows on the phone but not in the app"}, {"label": "Terminal only", "description": "Neither the app nor the phone shows it"}]}]}}], "context_management": null}, "isVirtual": true}
{"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "repl_ba4d99cf-b5d6-4b02-b914-ae223e06e16c", "content": "", "is_error": false}]}, "turnCompanion": true, "isVirtual": true, "timestamp": "2026-12-10T21:50:34.334Z", "toolUseResult": {"questions": [{"question": "Code Mode trial drill (#15474): does this question show in the Trantor app and on your phone? Also, can you send a screenshot of System Settings > General > Login Items so I can close #15497?", "header": "CM drill", "options": [{"label": "App and phone", "description": "I see this question in both the app and on the phone"}, {"label": "App only", "description": "It shows in the app but not on the phone"}, {"label": "Phone only", "description": "It shows on the phone but not in the app"}, {"label": "Terminal only", "description": "Neither the app nor the phone shows it"}], "multiSelect": false}], "answers": {"Code Mode trial drill (#15474): does this question show in the Trantor app and on your phone? Also, can you send a screenshot of System Settings > General > Login Items so I can close #15497?": "App only"}, "annotations": {}}}
{"type": "assistant", "timestamp": "2026-12-10T21:51:51.220Z", "message": {"diagnostics": null, "id": "30351777-a114-4f98-859b-5ed7805fbb13", "container": null, "model": "<synthetic>", "role": "assistant", "stop_details": null, "stop_reason": "stop_sequence", "stop_sequence": "", "type": "message", "usage": {"output_tokens_details": null, "input_tokens": 0, "output_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "server_tool_use": {"web_search_requests": 0, "web_fetch_requests": 0}, "service_tier": null, "cache_creation": {"ephemeral_1h_input_tokens": 0, "ephemeral_5m_input_tokens": 0}, "inference_geo": null, "iterations": null, "speed": null, "fallback_credit": null}, "content": [{"type": "tool_use", "id": "repl_964e4ad1-ad80-4620-a9db-dd23f53757af", "name": "mcp__plugin_trantor_relay__relay_send", "input": {"to": "claude-5:trantor", "text": "Contract #15696 (medium). Code Mode orchestrators: an AskUserQuestion called inside a REPL script never reaches the phone. The ask sidecar IS written (PreToolUse fires for inner calls, tool_use_id starts repl_), but desktop/src-tauri/src/remote.rs:413 maps OpenPrompt::Question to None because it expects the transcript's AskUserQuestion block to carry it, and Code Mode writes no such block. Fix: when the sidecar is a Question and the mirrored turns hold no AskUserQuestion block with that tool_id, post a question prompt built from the sidecar (question + options + tool_id) so the phone shows it and the existing answer path (deliver_answer, asks::live_answer_keys) delivers. Don't double-post ordinary asks. Files: desktop/src-tauri/src/remote.rs, asks.rs, remote_tests.rs. Gate: cargo test in desktop/src-tauri (bounded, -j 4). Rules: work in your worktree, one commit at the end, don't merge to main, don't launch/install the app (I verify on the built app). Move the card to testing with the commit sha, the test command and pass counts. Read the card first (relay_board card=N): it has the transcript shape and a real Code Mode transcript path to build fixtures from (read-only)."}}], "context_management": null}, "isVirtual": true}
{"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "repl_964e4ad1-ad80-4620-a9db-dd23f53757af", "content": "", "is_error": false}]}, "turnCompanion": true, "isVirtual": true, "timestamp": "2026-12-10T21:51:51.220Z", "toolUseResult": "sent #41118 to claude-5:trantor"}"###;

#[test]
fn code_mode_real_virtual_outputs_and_usage() {
    let mut rows = vec![serde_json::json!({"type":"assistant", "message":{
        "model":"claude-opus-4-6", "usage":{"input_tokens":1200},
        "content":[{"type":"text","text":"Working"}]}})];
    rows.extend(VIRTUAL_FIXTURE.lines().map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap()));
    let snap = decode(&rows);
    assert_eq!(snap.results.len(), 4);
    assert!(snap.results.iter().all(|r| !r.preview.is_empty()));
    for row in rows.iter().filter(|r| r["type"] == "user") {
        let id = row["message"]["content"][0]["tool_use_id"].as_str().unwrap();
        let result = snap.results.iter().find(|r| r.tool_id == id).unwrap();
        let output = &row["toolUseResult"];
        let expected = if let Some(stdout) = output["stdout"].as_str() { stdout }
            else if let Some(content) = output["file"]["content"].as_str() { content }
            else if let Some(text) = output.as_str() { text }
            else { "App only" };
        assert!(result.preview.contains(&expected.trim().chars().take(2000).collect::<String>()), "{id}: {}", result.preview);
        assert_eq!(snap.turns.iter().flat_map(|t| &t.blocks).filter(|b| b.tool_id.as_deref() == Some(id)).count(), 1);
    }
    let ask = snap.turns.iter().flat_map(|t| &t.blocks).find(|b| b.tool.as_deref() == Some("AskUserQuestion")).unwrap();
    assert_eq!(ask.tool_id.as_deref(), Some("repl_ba4d99cf-b5d6-4b02-b914-ae223e06e16c"));
    assert!(ask.ask.is_some());
    assert_eq!(snap.meta.model, "claude-opus-4-6");
    assert_eq!(serde_json::to_value(snap.meta.context).unwrap(), serde_json::to_value(decode(&rows[..1]).meta.context).unwrap());
}

#[test]
fn code_mode_virtual_fallback_is_scoped_and_works_without_call_context() {
    let mut row = serde_json::json!({"type":"user", "isVirtual":true,
        "toolUseResult":{"content":[{"type":"text","text":"MCP answer"}]},
        "message":{"content":[{"type":"tool_result","tool_use_id":"repl_mcp","content":""}]}});
    assert_eq!(decode(&[row.clone()]).results[0].preview, "MCP answer");
    row["message"]["content"][0]["content"] = serde_json::json!("visible result");
    assert_eq!(decode(&[row.clone()]).results[0].preview, "visible result");
    row["message"]["content"][0]["content"] = serde_json::json!("");
    row["isVirtual"] = serde_json::json!(false);
    assert_eq!(decode(&[row.clone()]).results[0].preview, "");
    row["isVirtual"] = serde_json::json!(true);
    row["toolUseResult"] = serde_json::json!({"stdout":"", "stderr":"command failed"});
    row["message"]["content"][0]["is_error"] = serde_json::json!(true);
    let snap = decode(&[row]);
    assert_eq!(snap.results[0].preview, "command failed");
    assert!(!snap.results[0].ok);
}

// Real dispatch, queue notification and Poll rows for evals 69/70, in transcript order.
const QUEUED_FIXTURE: &str = include_str!("queued_repl_fixture.jsonl");

#[test]
fn code_mode_real_queue_notifications_leave_results_for_poll() {
    let snap = decode_chat_lines_with_context_window(QUEUED_FIXTURE.lines(), 6, 0);
    assert!(snap.turns.is_empty(), "queue notifications must not become user bubbles");
    assert_eq!(snap.results.len(), 2);
    assert!(snap.results[0].preview.contains("sent #41229"));
    assert!(snap.results[1].preview.contains("The staple and validate action worked!"));
    let lines: Vec<_> = QUEUED_FIXTURE.lines().collect();
    let mut tail = TranscriptTail::default();
    for (i, line) in lines.iter().enumerate() {
        let (_, batch, total) = tail.push_chunk(&format!("{line}\n"));
        let snap = decode_chat_lines_with_context_window(batch, total, 0);
        assert!(snap.turns.is_empty());
        assert_eq!(snap.results.len(), usize::from(i % 3 == 2));
    }
}

#[test]
fn code_mode_queue_results_are_scoped_and_ordinary_queue_text_survives() {
    let mut rows: Vec<serde_json::Value> = QUEUED_FIXTURE.lines()
        .map(|line| serde_json::from_str(line).unwrap()).collect();
    let mut notification = rows[1].clone();
    notification["content"] = serde_json::json!("<event kind=\"repl-eval\" eval=\"69\"><error>late failure</error></event>");
    notification["sessionId"] = serde_json::json!("another-session");
    assert!(decode(&[rows[0].clone(), notification.clone()]).results.is_empty());
    notification["sessionId"] = rows[0]["sessionId"].clone();
    let snap = decode(&[rows[0].clone(), notification.clone()]);
    assert_eq!(snap.results.len(), 1);
    assert_eq!(snap.results[0].preview, "late failure");
    assert!(!snap.results[0].ok);
    let raw = [rows[0].to_string(), notification.to_string()];
    assert!(repl_dispatch_rows(raw.iter().map(String::as_str)).is_empty());
    rows[1]["operation"] = serde_json::json!("remove");
    assert!(decode(&rows).turns.is_empty());
    rows[1]["operation"] = serde_json::json!("enqueue");
    rows[1]["content"] = serde_json::json!("Please explain <event kind=\"repl-eval\" eval=\"69\"></event>");
    let snap = decode(&rows);
    assert_eq!(snap.turns.len(), 1);
    assert_eq!(snap.turns[0].queued, Some(true));
    assert!(snap.turns[0].blocks[0].text.starts_with("Please explain"));
}

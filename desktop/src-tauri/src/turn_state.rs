//! #14644: herdr can publish `working` for an idle Claude pane (its own `agent explain` says
//! idle), so the transcript's turn-end row decides idle and herdr is the fallback.
#[allow(unused_imports)]
use super::*;
use std::io::{Read, Seek, SeekFrom};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TurnState {
    /// The newest turn-relevant row is a turn boundary: the turn is over.
    Ended,
    /// The newest turn-relevant row is a prompt, a tool result, or an assistant message.
    InProgress,
}

/// How much of the transcript's end is read. A turn boundary is a short row; 64 KiB holds it
/// together with any tool output written after it.
const TAIL_BYTES: u64 = 64 * 1024;

/// Rows Claude Code writes for local slash commands (`/model`, `/context`) while no turn runs.
/// They are user rows but not a turn, so they neither start nor end one.
fn is_local_command_row(v: &serde_json::Value) -> bool {
    if v.get("isMeta").and_then(|m| m.as_bool()) == Some(true) {
        return true;
    }
    let text = match v.get("message").and_then(|m| m.get("content")) {
        Some(serde_json::Value::String(s)) => s.as_str(),
        _ => return false,
    };
    text.contains("<command-name>") || text.contains("<local-command-stdout>")
}

/// The turn state the newest turn-relevant row of `tail` shows, or None when the tail holds no
/// such row. Attachments, api-request bookkeeping, snapshots, sidechain (sub-agent) rows and
/// local command rows are skipped; a partial first line from a mid-file read fails to parse and
/// is skipped too.
pub(crate) fn turn_state_from_tail(tail: &str) -> Option<TurnState> {
    for line in tail.lines().rev() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
            continue;
        };
        if v.get("isSidechain").and_then(|s| s.as_bool()) == Some(true) {
            continue;
        }
        match v.get("type").and_then(|t| t.as_str()) {
            Some("system") => {
                if matches!(
                    v.get("subtype").and_then(|s| s.as_str()),
                    Some("turn_duration") | Some("stop_hook_summary")
                ) {
                    return Some(TurnState::Ended);
                }
            }
            Some("user") if is_local_command_row(&v) => {}
            Some("user") | Some("assistant") => return Some(TurnState::InProgress),
            _ => {}
        }
    }
    None
}

/// The turn state at the end of the transcript at `path`; None when the file is unreadable or
/// shows no turn-relevant row.
pub(crate) fn transcript_turn_state(path: &std::path::Path) -> Option<TurnState> {
    turn_state_from_tail(&read_tail(path)?)
}

fn read_tail(path: &std::path::Path) -> Option<String> {
    let mut f = std::fs::File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    f.seek(SeekFrom::Start(len.saturating_sub(TAIL_BYTES))).ok()?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// The newest row that says something: a prompt, a reply, a tool result or the end of a turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Spoken {
    pub(crate) ended: bool,
    pub(crate) ts: Option<u64>,
}

pub(crate) fn last_spoken(path: &std::path::Path) -> Option<Spoken> {
    let tail = read_tail(path)?;
    tail.lines().rev().find_map(|line| {
        let ended = turn_state_from_tail(line)? == TurnState::Ended;
        let row = serde_json::from_str::<serde_json::Value>(line.trim()).ok()?;
        Some(Spoken { ended, ts: crate::transcript_facts::row_ts(&row) })
    })
}

/// The turn state of `project`'s orchestrator conversation, read from its transcript.
pub(crate) fn orch_turn_state(project: &str) -> Option<TurnState> {
    let sid = orch_session_id(project)?;
    let path = orchestrator_transcript_path(project, &sid).ok()?;
    transcript_turn_state(&path)
}

/// The status the app shows. A transcript that says the turn ended overrules herdr's `working`.
/// Everything else keeps herdr's answer: `blocked` and `none` are herdr's to say, and an
/// in-progress transcript does not overrule herdr's `idle`, because an interrupted turn writes no
/// boundary row and would otherwise read as working forever.
pub(crate) fn reconcile_orch_status(herdr: &str, turn: Option<TurnState>) -> String {
    match (herdr, turn) {
        ("working", Some(TurnState::Ended)) => "idle".to_string(),
        _ => herdr.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rows(values: &[serde_json::Value]) -> String {
        values.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n")
    }

    fn assistant() -> serde_json::Value {
        json!({"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "done"}]}})
    }

    fn turn_end() -> serde_json::Value {
        json!({"type": "system", "subtype": "turn_duration", "durationMs": 1200})
    }

    #[test]
    fn a_turn_boundary_after_the_reply_reads_as_ended() {
        let tail = rows(&[assistant(), turn_end(), json!({"type": "attachment"}), json!({"type": "file-history-snapshot"})]);
        assert_eq!(turn_state_from_tail(&tail), Some(TurnState::Ended));
        let stop = rows(&[assistant(), json!({"type": "system", "subtype": "stop_hook_summary"})]);
        assert_eq!(turn_state_from_tail(&stop), Some(TurnState::Ended));
    }

    #[test]
    fn a_prompt_or_tool_activity_after_the_boundary_reads_as_in_progress() {
        let prompt = json!({"type": "user", "message": {"role": "user", "content": "next task"}});
        assert_eq!(turn_state_from_tail(&rows(&[turn_end(), prompt])), Some(TurnState::InProgress));
        let tool = json!({"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t", "content": "ok"}]}});
        assert_eq!(turn_state_from_tail(&rows(&[turn_end(), assistant(), tool])), Some(TurnState::InProgress));
    }

    #[test]
    fn local_commands_and_sub_agent_rows_do_not_reopen_a_turn() {
        let tail = rows(&[
            assistant(),
            turn_end(),
            json!({"type": "user", "isMeta": true, "message": {"role": "user", "content": "Caveat: local command"}}),
            json!({"type": "user", "message": {"role": "user", "content": "<command-name>/model</command-name>"}}),
            json!({"type": "user", "message": {"role": "user", "content": "<local-command-stdout>Set model</local-command-stdout>"}}),
            json!({"type": "assistant", "isSidechain": true, "message": {"role": "assistant", "content": []}}),
        ]);
        assert_eq!(turn_state_from_tail(&tail), Some(TurnState::Ended));
    }

    #[test]
    fn no_turn_rows_and_a_cut_first_line_give_no_signal() {
        assert_eq!(turn_state_from_tail(""), None);
        let cut = format!("{{\"type\":\"syst\n{}", json!({"type": "attachment"}));
        assert_eq!(turn_state_from_tail(&cut), None);
    }

    #[test]
    fn only_working_is_overruled_and_only_by_a_turn_end() {
        assert_eq!(reconcile_orch_status("working", Some(TurnState::Ended)), "idle");
        assert_eq!(reconcile_orch_status("working", Some(TurnState::InProgress)), "working");
        assert_eq!(reconcile_orch_status("working", None), "working", "no transcript signal falls back to herdr");
        assert_eq!(reconcile_orch_status("idle", Some(TurnState::InProgress)), "idle");
        assert_eq!(reconcile_orch_status("blocked", Some(TurnState::Ended)), "blocked");
        assert_eq!(reconcile_orch_status("none", Some(TurnState::Ended)), "none");
    }

    #[test]
    fn the_file_reader_takes_only_the_tail() {
        let dir = std::env::temp_dir().join(format!("trantor-turn-state-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        // A prompt far above the tail window, then a reply and the boundary inside it.
        let filler = json!({"type": "attachment", "pad": "x".repeat(TAIL_BYTES as usize)});
        let body = rows(&[json!({"type": "user", "message": {"role": "user", "content": "go"}}), filler, assistant(), turn_end()]);
        std::fs::write(&path, body).unwrap();
        assert_eq!(transcript_turn_state(&path), Some(TurnState::Ended));
        assert_eq!(transcript_turn_state(&dir.join("missing.jsonl")), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

// Read-only view of an orchestrator session's sub-agent transcripts, for live Workspace tabs (#14265).
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use serde_json::Value;

use crate::chat::{complete_lines, decode_chat_lines, orch_session_id, text_content};
use crate::hub::project_dir;
use crate::local_sessions::transcript_dir_for_project_dir;
use crate::transcript_facts::row_ts;

const ACTIVE_WINDOW_MS: u64 = 2 * 60 * 60 * 1000;
const RUNNING_WINDOW_MS: u64 = 60 * 1000;
const DESCRIPTION_CHARS: usize = 80;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SubagentRow {
    pub(crate) id: String,
    pub(crate) description: String,
    pub(crate) subagent_type: Option<String>,
    pub(crate) started_ms: Option<u64>,
    pub(crate) last_activity_ms: u64,
    pub(crate) rows: usize,
    /// "running", "done", or "failed" (the parent was told it failed, was killed or was stopped).
    pub(crate) state: String,
}

fn mtime_ms(path: &Path) -> Option<u64> {
    let m = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(m.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// The `subagents` folder of the preferred session, else of the newest session folder that has one.
fn subagents_dir(tdir: &Path, preferred: Option<&str>) -> Option<PathBuf> {
    if let Some(sid) = preferred.filter(|s| valid_id(s)) {
        let d = tdir.join(sid).join("subagents");
        if d.is_dir() {
            return Some(d);
        }
    }
    let mut best: Option<(u64, PathBuf)> = None;
    for entry in std::fs::read_dir(tdir).ok()?.flatten() {
        let d = entry.path().join("subagents");
        if !d.is_dir() {
            continue;
        }
        let stamp = mtime_ms(&d).unwrap_or(0);
        if best.as_ref().is_none_or(|(s, _)| stamp > *s) {
            best = Some((stamp, d));
        }
    }
    best.map(|(_, d)| d)
}

fn message_row_is_final(v: &Value) -> Option<bool> {
    let kind = v.get("type").and_then(Value::as_str)?;
    if kind != "user" && kind != "assistant" {
        return None;
    }
    if kind == "user" {
        return Some(false);
    }
    let calls_tool = v
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
        .is_some_and(|blocks| blocks.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("tool_use")));
    Some(!calls_tool)
}

fn first_prompt(lines: &[&str]) -> Option<String> {
    for line in lines.iter().take(20) {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if v.get("type").and_then(Value::as_str) != Some("user") {
            continue;
        }
        let text = text_content(v.get("message")?.get("content")?);
        let text = text.trim();
        if !text.is_empty() {
            return Some(text.chars().take(DESCRIPTION_CHARS).collect());
        }
    }
    None
}

/// How the parent session was told each background agent ended, by the agent's `toolUseId`: the
/// `<task-notification>` CC writes into the parent transcript carries `<tool-use-id>` and `<status>`
/// ("completed", "failed", "killed", "stopped"). The parent flushes per turn, so this lands late.
fn notified_outcomes(raw: &str) -> std::collections::HashMap<String, String> {
    let between = |s: &str, open: &str, close: &str| -> Option<String> {
        let start = s.find(open)? + open.len();
        let end = s[start..].find(close)? + start;
        Some(s[start..end].to_string())
    };
    let mut out = std::collections::HashMap::new();
    for chunk in raw.split("<task-notification>").skip(1) {
        let body = chunk.split("</task-notification>").next().unwrap_or(chunk);
        if let (Some(id), Some(status)) = (between(body, "<tool-use-id>", "</tool-use-id>"), between(body, "<status>", "</status>")) {
            out.insert(id, status);
        }
    }
    out
}

/// `notified_outcomes` of the parent transcript next to `subagents/`, cached by mtime and size.
fn parent_outcomes(subagents: &Path) -> std::collections::HashMap<String, String> {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    type Cache = Mutex<HashMap<PathBuf, (u64, u64, HashMap<String, String>)>>;
    static CACHE: OnceLock<Cache> = OnceLock::new();
    let Some(session) = subagents.parent() else { return HashMap::new() };
    let parent = session.with_extension("jsonl");
    let (Some(mtime), Ok(meta)) = (mtime_ms(&parent), std::fs::metadata(&parent)) else { return HashMap::new() };
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((m, l, o)) = cache.lock().ok().and_then(|c| c.get(&parent).cloned()) {
        if m == mtime && l == meta.len() {
            return o;
        }
    }
    let outcomes = std::fs::read_to_string(&parent).map(|raw| notified_outcomes(&raw)).unwrap_or_default();
    if let Ok(mut c) = cache.lock() {
        c.insert(parent, (mtime, meta.len(), outcomes.clone()));
    }
    outcomes
}

fn row_for(jsonl: &Path, now_ms: u64, outcomes: &std::collections::HashMap<String, String>) -> Option<SubagentRow> {
    let name = jsonl.file_name()?.to_str()?;
    let id = name.strip_prefix("agent-")?.strip_suffix(".jsonl")?.to_string();
    let last_activity_ms = mtime_ms(jsonl)?;
    if now_ms.saturating_sub(last_activity_ms) > ACTIVE_WINDOW_MS {
        return None;
    }
    let len = std::fs::metadata(jsonl).ok()?.len();
    let parsed = parsed_cached(jsonl, last_activity_ms, len, || parse_file(jsonl, &id))?;
    let fresh = now_ms.saturating_sub(last_activity_ms) <= RUNNING_WINDOW_MS;
    let failed = parsed.tool_use_id.as_ref().and_then(|t| outcomes.get(t)).is_some_and(|s| s != "completed");
    let state = if failed { "failed" } else if fresh && !parsed.finished && !parsed.last_is_final { "running" } else { "done" };
    Some(SubagentRow {
        description: parsed.description,
        subagent_type: parsed.subagent_type,
        id,
        started_ms: parsed.started_ms,
        last_activity_ms,
        rows: parsed.rows,
        state: state.into(),
    })
}

/// What a transcript says, independent of the clock; cached by mtime and size so the 12 s list poll
/// re-reads a file only when it grew (#14265: whole-file reads of every active transcript each poll).
#[derive(Clone)]
struct Parsed { description: String, subagent_type: Option<String>, started_ms: Option<u64>, rows: usize, last_is_final: bool, finished: bool, tool_use_id: Option<String> }

fn parsed_cached(path: &Path, mtime: u64, len: u64, parse: impl FnOnce() -> Option<Parsed>) -> Option<Parsed> {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    type Cache = Mutex<HashMap<PathBuf, (u64, u64, Parsed)>>;
    static CACHE: OnceLock<Cache> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((m, l, p)) = cache.lock().ok().and_then(|c| c.get(path).cloned()) {
        if m == mtime && l == len {
            return Some(p);
        }
    }
    let fresh = parse()?;
    if let Ok(mut c) = cache.lock() {
        c.insert(path.to_path_buf(), (mtime, len, fresh.clone()));
    }
    Some(fresh)
}

fn parse_file(jsonl: &Path, id: &str) -> Option<Parsed> {
    let raw = std::fs::read_to_string(jsonl).ok()?;
    let lines = complete_lines(&raw);
    let meta: Value = std::fs::read_to_string(jsonl.with_file_name(format!("agent-{id}.meta.json")))
        .ok()
        .and_then(|m| serde_json::from_str(&m).ok())
        .unwrap_or(Value::Null);
    let meta_text = |k: &str| meta.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    // A forked agent's transcript opens with a `fork-context-ref` row that carries no timestamp, so the
    // start is the first row that has one, not the first row (#14265: forks showed "running" with no time).
    let started_ms = lines.iter().find_map(|l| serde_json::from_str::<Value>(l).ok().and_then(|v| row_ts(&v)));
    let last_is_final = lines
        .iter()
        .rev()
        .find_map(|l| serde_json::from_str::<Value>(l).ok().and_then(|v| message_row_is_final(&v)))
        .unwrap_or(false);
    let finished = meta.get("finished").and_then(Value::as_bool).unwrap_or(false);
    Some(Parsed {
        description: meta_text("description").or_else(|| first_prompt(&lines)).unwrap_or_else(|| id.to_string()),
        subagent_type: meta_text("agentType"),
        started_ms,
        rows: lines.len(),
        last_is_final,
        finished,
        tool_use_id: meta_text("toolUseId"),
    })
}

pub(crate) fn list_in(tdir: &Path, preferred: Option<&str>, now_ms: u64) -> Vec<SubagentRow> {
    let Some(dir) = subagents_dir(tdir, preferred) else { return Vec::new() };
    let Ok(entries) = std::fs::read_dir(&dir) else { return Vec::new() };
    let outcomes = parent_outcomes(&dir);
    let mut rows: Vec<SubagentRow> = entries.flatten().filter_map(|e| row_for(&e.path(), now_ms, &outcomes)).collect();
    rows.sort_by(|a, b| a.started_ms.cmp(&b.started_ms).then_with(|| a.id.cmp(&b.id)));
    rows
}

/// The same `(turns, results, total, meta, receipts)` answer `orchestrator_chat` gives, for rows after line `after`.
pub(crate) fn tail_in(tdir: &Path, preferred: Option<&str>, id: &str, after: usize) -> Result<String, String> {
    if !valid_id(id) {
        return Err("invalid sub-agent id".into());
    }
    let dir = subagents_dir(tdir, preferred).ok_or_else(|| "no sub-agents for this project".to_string())?;
    let raw = std::fs::read_to_string(dir.join(format!("agent-{id}.jsonl"))).map_err(|e| e.to_string())?;
    let lines = complete_lines(&raw);
    let total = lines.len();
    let snap = decode_chat_lines(lines.into_iter().skip(after), total);
    serde_json::to_string(&(snap.turns, snap.results, snap.total, snap.meta, snap.receipt_texts)).map_err(|e| e.to_string())
}

fn project_tdir(project: &str) -> Result<PathBuf, String> {
    let dir = project_dir(project).ok_or_else(|| format!("no local checkout for {project}"))?;
    Ok(transcript_dir_for_project_dir(&dir))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[tauri::command]
pub(crate) fn subagents_list(project: String) -> Result<String, String> {
    let tdir = project_tdir(&project)?;
    serde_json::to_string(&list_in(&tdir, orch_session_id(&project).as_deref(), now_ms())).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn subagent_tail(project: String, id: String, after: usize) -> Result<String, String> {
    let tdir = project_tdir(&project)?;
    tail_in(&tdir, orch_session_id(&project).as_deref(), &id, after)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const NOW: u64 = 1_800_000_000_000;

    fn temp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("trantor-subagents-{}-{:?}", std::process::id(), std::thread::current().id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).expect("temp dir");
        d
    }

    fn user(ts: &str, text: &str) -> String {
        serde_json::json!({"type":"user","timestamp":ts,"message":{"role":"user","content":text}}).to_string()
    }

    fn assistant(ts: &str, blocks: Value) -> String {
        serde_json::json!({"type":"assistant","timestamp":ts,"message":{"role":"assistant","content":blocks}}).to_string()
    }

    fn put(tdir: &Path, sid: &str, id: &str, rows: &[String], meta: Option<&str>, age_ms: u64) {
        let dir = tdir.join(sid).join("subagents");
        fs::create_dir_all(&dir).expect("dir");
        let path = dir.join(format!("agent-{id}.jsonl"));
        fs::write(&path, rows.join("\n") + "\n").expect("rows");
        if let Some(m) = meta {
            fs::write(dir.join(format!("agent-{id}.meta.json")), m).expect("meta");
        }
        let when = UNIX_EPOCH + std::time::Duration::from_millis(NOW - age_ms);
        fs::File::options().write(true).open(&path).expect("open").set_modified(when).expect("mtime");
    }

    fn working() -> Vec<String> {
        vec![
            user("2026-11-25T09:00:00.000Z", "Review the diff and report findings"),
            assistant("2026-11-25T09:00:05.000Z", serde_json::json!([{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"/a"}}])),
        ]
    }

    #[test]
    fn a_fresh_unfinished_agent_is_running_and_a_final_message_is_done() {
        let t = temp();
        put(&t, "s1", "run", &working(), Some(r#"{"description":"Review slice","agentType":"general-purpose"}"#), 5_000);
        let mut done = working();
        done.push(assistant("2026-11-25T09:01:00.000Z", serde_json::json!([{"type":"text","text":"All good.\nDetails follow."}])));
        put(&t, "s1", "fin", &done, None, 5_000);
        let rows = list_in(&t, Some("s1"), NOW);
        let run = rows.iter().find(|r| r.id == "run").expect("run row");
        assert_eq!((run.state.as_str(), run.rows, run.description.as_str()), ("running", 2, "Review slice"));
        assert_eq!(run.subagent_type.as_deref(), Some("general-purpose"));
        assert!(run.started_ms.is_some());
        let fin = rows.iter().find(|r| r.id == "fin").expect("fin row");
        assert_eq!(fin.state, "done");
        assert_eq!(fin.description, "Review the diff and report findings");
    }

    #[test]
    fn a_forked_agent_starts_at_its_first_timestamped_row() {
        let t = temp();
        let mut rows = vec![r#"{"type":"fork-context-ref","agentId":"fork","parentSessionId":"s1","contextLength":8017}"#.to_string()];
        rows.extend(working());
        put(&t, "s1", "fork", &rows, None, 5_000);
        let listed = list_in(&t, Some("s1"), NOW);
        let fork = listed.iter().find(|r| r.id == "fork").expect("fork row");
        assert_eq!(fork.started_ms, row_ts(&serde_json::json!({"timestamp": "2026-11-25T09:00:00.000Z"})));
        assert!(fork.started_ms.is_some());
    }

    #[test]
    fn a_quiet_agent_is_done_and_a_stale_one_is_not_listed() {
        let t = temp();
        put(&t, "s1", "quiet", &working(), Some(r#"{"finished":false}"#), 90_000);
        put(&t, "s1", "marked", &working(), Some(r#"{"finished":true}"#), 1_000);
        put(&t, "s1", "old", &working(), None, 3 * 60 * 60 * 1000);
        let rows = list_in(&t, Some("s1"), NOW);
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|r| r.state == "done"));
        assert!(rows.iter().all(|r| r.id != "old"));
    }

    // #14265: the parent's task notification is the only record that a background agent failed or was killed.
    #[test]
    fn a_failed_or_killed_notification_in_the_parent_marks_the_agent_failed() {
        let t = temp();
        put(&t, "s1", "bad", &working(), Some(r#"{"toolUseId":"toolu_bad","finished":true}"#), 1_000);
        put(&t, "s1", "gone", &working(), Some(r#"{"toolUseId":"toolu_gone"}"#), 1_000);
        put(&t, "s1", "good", &working(), Some(r#"{"toolUseId":"toolu_good","finished":true}"#), 1_000);
        put(&t, "s1", "live", &working(), Some(r#"{"toolUseId":"toolu_live"}"#), 1_000);
        let note = |id: &str, status: &str| user("2026-11-25T09:02:00.000Z", &format!("<task-notification>\n<task-id>x</task-id>\n<tool-use-id>{id}</tool-use-id>\n<status>{status}</status>\n<summary>Agent ended</summary>\n</task-notification>"));
        let parent = [note("toolu_bad", "failed"), note("toolu_gone", "killed"), note("toolu_good", "completed")].join("\n");
        fs::write(t.join("s1.jsonl"), parent + "\n").expect("parent");
        let rows = list_in(&t, Some("s1"), NOW);
        let state = |id: &str| rows.iter().find(|r| r.id == id).map(|r| r.state.clone()).expect("row");
        assert_eq!((state("bad"), state("gone"), state("good"), state("live")), ("failed".into(), "failed".into(), "done".into(), "running".into()));
    }

    #[test]
    fn notifications_without_a_tool_use_id_or_status_are_ignored() {
        let o = notified_outcomes("<task-notification><task-id>b1</task-id><status>failed</status></task-notification><task-notification><tool-use-id>t9</tool-use-id></task-notification>");
        assert!(o.is_empty());
    }

    #[test]
    fn the_orchestrators_session_wins_else_the_newest_session_with_sub_agents() {
        let t = temp();
        put(&t, "mine", "a", &working(), None, 1_000);
        put(&t, "other", "b", &working(), None, 1_000);
        assert_eq!(list_in(&t, Some("mine"), NOW)[0].id, "a");
        assert_eq!(list_in(&t, Some("../x"), NOW).len(), 1);
        assert!(list_in(&t.join("missing"), None, NOW).is_empty());
    }

    #[test]
    fn the_tail_returns_only_rows_after_the_offset_and_refuses_bad_ids() {
        let t = temp();
        put(&t, "s1", "a", &working(), None, 1_000);
        let all: (Vec<Value>, Vec<Value>, usize, Value, Vec<String>) = serde_json::from_str(&tail_in(&t, Some("s1"), "a", 0).expect("tail")).expect("json");
        assert_eq!((all.0.len(), all.2), (2, 2));
        let rest: (Vec<Value>, Vec<Value>, usize, Value, Vec<String>) = serde_json::from_str(&tail_in(&t, Some("s1"), "a", 1).expect("tail")).expect("json");
        assert_eq!((rest.0.len(), rest.2), (1, 2));
        let none: (Vec<Value>, Vec<Value>, usize, Value, Vec<String>) = serde_json::from_str(&tail_in(&t, Some("s1"), "a", 2).expect("tail")).expect("json");
        assert_eq!((none.0.len(), none.2), (0, 2));
        assert!(tail_in(&t, Some("s1"), "../a", 0).is_err());
        assert!(tail_in(&t, Some("s1"), "nope", 0).is_err());
    }
}

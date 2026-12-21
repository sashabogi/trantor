use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::UNIX_EPOCH;

#[path = "sessions_opencode.rs"]
mod opencode;
use opencode::*;

#[path = "sessions_chat.rs"]
mod chat_rows;
pub(crate) use chat_rows::{chat_row, chat_timestamp};

static SESSION_INDEX: std::sync::Mutex<Option<HashMap<String, SessionRecord>>> =
    std::sync::Mutex::new(None);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionRow {
    id: String,
    harness: String,
    title: String,
    last_message: String,
    message_count: usize,
    model: String,
    branch: String,
    updated_at: u64,
    cwd: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct TranscriptMessage {
    role: String,
    text: String,
}

#[derive(Debug, Clone)]
struct SessionRecord {
    row: SessionRow,
    transcript: Option<PathBuf>,
}

fn home_dir() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_default())
}

fn file_mtime_ms(path: &Path) -> u64 {
    path.metadata()
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default()
}

fn one_line(raw: &str) -> String {
    let clean = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.chars().count() > 220 {
        clean.chars().take(219).collect::<String>() + "…"
    } else {
        clean
    }
}

fn text_content(value: &Value) -> String {
    match value {
        // A paste arrives wrapped in <pasted_content>; the title is the operator's words (#10027).
        Value::String(s) => one_line(super::unwrap_pasted(s)),
        Value::Array(items) => one_line(super::unwrap_pasted(
            &items
                .iter()
                .filter_map(|part| {
                    part.get("text")
                        .or_else(|| part.get("content"))
                        .and_then(Value::as_str)
                })
                .collect::<Vec<_>>()
                .join(" "),
        )),
        _ => String::new(),
    }
}

/// A stored candidate may arrive WRAPPED — whitespace, or the surrounding quotes/backticks
/// OpenCode keeps around a stored prompt (#5842 residual: `"You just joined (your arrival…` —
/// the leading double quote defeated the prefix match). Trim, peel one layer of wrapping
/// quotes/backticks, trim again; the injection markers then match on the normalized text.
fn normalize_candidate(raw: &str) -> &str {
    let t = raw.trim();
    let t = t.trim_start_matches(['"', '\'', '`']).trim_start();
    t.trim_end_matches(['"', '\'', '`']).trim_end()
}

fn real_message_text(record: &Value, role: &str, content: &Value) -> Option<String> {
    let text = text_content(content);
    if text.is_empty()
        || (role == "user"
            && (super::bookkeeping_divider_text(record, content).is_some()
                || super::is_harness_injection(normalize_candidate(&text))))
    {
        None
    } else {
        Some(text)
    }
}

fn full_text_content(value: &Value) -> String {
    match value {
        Value::String(text) => text.trim().to_string(),
        Value::Array(items) => items
            .iter()
            .filter_map(|part| {
                part.get("text")
                    .or_else(|| part.get("content"))
                    .and_then(Value::as_str)
            })
            .collect::<Vec<_>>()
            .join("\n")
            .trim()
            .to_string(),
        _ => String::new(),
    }
}

fn lines(path: &Path) -> Result<impl Iterator<Item = String>, String> {
    let file = File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(BufReader::new(file).lines().map_while(Result::ok))
}

/// Prompts trantor itself types (#16829): real turns, but none says what the session is doing,
/// so none may title a row. Same closed list as hooks/lib/focus-title.mjs; the boot prompt and
/// the runner wake are already dropped by `is_harness_injection`.
pub(super) fn names_no_work(text: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "You have just taken over via handoff",
        "MECHANICAL DUTY NUDGE REQUIREMENT",
    ];
    let t = normalize_candidate(text);
    PREFIXES.iter().any(|p| t.starts_with(p))
}

/// The title's fallback ladder (#5842): first real user text, else first real assistant text,
/// else the last real message, else "untitled". The session id is NEVER a title — a uuid row
/// reads as a broken pane, and the operator said so.
fn row_title(first_user: String, first_assistant: &str, last_message: &str) -> String {
    if !first_user.is_empty() {
        first_user
    } else if !first_assistant.is_empty() {
        first_assistant.to_string()
    } else if !last_message.is_empty() && !names_no_work(last_message) {
        last_message.to_string()
    } else {
        "untitled".to_string()
    }
}

fn decode_claude(path: &Path) -> Result<SessionRecord, String> {
    let id = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_string();
    let mut first_user = String::new();
    let mut first_assistant = String::new();
    let mut last_message = String::new();
    let mut message_count = 0;
    let mut model = String::new();
    let mut branch = String::new();
    let mut cwd = String::new();
    for line in lines(path)? {
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let Some(value_cwd) = value.get("cwd").and_then(Value::as_str) {
            cwd = value_cwd.to_string();
        }
        if let Some(value_branch) = value.get("gitBranch").and_then(Value::as_str) {
            branch = value_branch.to_string();
        }
        let Some(role) = value.get("type").and_then(Value::as_str) else {
            continue;
        };
        if role != "user" && role != "assistant" {
            continue;
        }
        message_count += 1;
        let content = value
            .get("message")
            .and_then(|message| message.get("content"))
            .unwrap_or(&Value::Null);
        if let Some(text) = real_message_text(&value, role, content) {
            if role == "user" && first_user.is_empty() && !names_no_work(&text) {
                first_user = text.clone();
            }
            if role == "assistant" && first_assistant.is_empty() {
                first_assistant = text.clone();
            }
            last_message = text;
        }
        if role == "assistant"
            && value
                .get("message")
                .and_then(|m| m.get("usage"))
                .is_some_and(|usage| !usage.is_null())
        {
            model = value
                .get("message")
                .and_then(|m| m.get("model"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
        }
    }
    Ok(SessionRecord {
        row: SessionRow {
            id: id.clone(),
            harness: "claude".into(),
            title: row_title(first_user, &first_assistant, &last_message),
            last_message,
            message_count,
            model,
            branch,
            updated_at: file_mtime_ms(path),
            cwd,
        },
        transcript: Some(path.to_path_buf()),
    })
}

fn decode_codex(path: &Path) -> Result<SessionRecord, String> {
    let fallback_id = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_string();
    let mut id = fallback_id.clone();
    let mut first_user = String::new();
    let mut first_assistant = String::new();
    let mut last_message = String::new();
    let mut message_count = 0;
    let mut model = String::new();
    let mut branch = String::new();
    let mut cwd = String::new();
    for line in lines(path)? {
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let payload = value.get("payload").unwrap_or(&Value::Null);
        match value.get("type").and_then(Value::as_str) {
            Some("session_meta") => {
                id = payload
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or(&fallback_id)
                    .to_string();
                cwd = payload
                    .get("cwd")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                branch = payload
                    .get("git")
                    .and_then(|git| git.get("branch"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
            }
            Some("turn_context") => {
                if let Some(value_cwd) = payload.get("cwd").and_then(Value::as_str) {
                    cwd = value_cwd.to_string();
                }
                if let Some(value_model) = payload.get("model").and_then(Value::as_str) {
                    model = value_model.to_string();
                }
            }
            Some("response_item") => {
                let role = payload
                    .get("role")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if role != "user" && role != "assistant" {
                    continue;
                }
                message_count += 1;
                let content = payload.get("content").unwrap_or(&Value::Null);
                if let Some(text) = real_message_text(payload, role, content) {
                    if role == "user" && first_user.is_empty() && !names_no_work(&text) {
                        first_user = text.clone();
                    }
                    if role == "assistant" && first_assistant.is_empty() {
                        first_assistant = text.clone();
                    }
                    last_message = text;
                }
            }
            _ => {}
        }
    }
    Ok(SessionRecord {
        row: SessionRow {
            id: id.clone(),
            harness: "codex".into(),
            title: row_title(first_user, &first_assistant, &last_message),
            last_message,
            message_count,
            model,
            branch,
            updated_at: file_mtime_ms(path),
            cwd,
        },
        transcript: Some(path.to_path_buf()),
    })
}

fn branch_from_cwd(cwd: &str) -> String {
    let parts = Path::new(cwd)
        .components()
        .map(|part| part.as_os_str().to_string_lossy().to_string())
        .collect::<Vec<_>>();
    parts
        .windows(3)
        .find(|window| window[0] == "worktrees")
        .map(|window| format!("seat/{}", window[2]))
        .unwrap_or_default()
}

fn kimi_wire_identity(path: &Path) -> Option<(String, String)> {
    if path.file_name()?.to_str()? != "wire.jsonl" { return None; }
    let main = path.parent()?;
    if main.file_name()?.to_str()? != "main" { return None; }
    let agents = main.parent()?;
    if agents.file_name()?.to_str()? != "agents" { return None; }
    let session = agents.parent()?;
    let id = session.file_name()?.to_str()?;
    let state: Value = serde_json::from_str(&std::fs::read_to_string(session.join("state.json")).ok()?).ok()?;
    let cwd = state["cwd"].as_str()?;
    if state["id"] != id || !Path::new(cwd).is_absolute() { return None; }
    Some((id.to_string(), cwd.to_string()))
}

fn decode_kimi(path: &Path, cwd: String) -> Result<SessionRecord, String> {
    let wire = path.file_name().and_then(|s| s.to_str()) == Some("wire.jsonl");
    let native = if wire { Some(kimi_wire_identity(path).ok_or("Invalid Kimi wire identity")?) } else { None };
    let cwd = native.as_ref().map(|(_, cwd)| cwd.clone()).unwrap_or(cwd);
    let id = native.map(|(id, _)| id).unwrap_or_else(|| path
        .parent()
        .and_then(Path::file_name)
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_string());
    let mut first_user = String::new();
    let mut first_assistant = String::new();
    let mut last_message = String::new();
    let mut message_count = 0;
    let mut model = String::new();
    for line in lines(path)? {
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let value = if wire { chat_row(value) } else { value };
        if value["type"] == "provider_meta" { model = value["model"].as_str().unwrap_or_default().to_string(); }
        let role = value
            .get(if wire { "type" } else { "role" })
            .and_then(Value::as_str)
            .unwrap_or_default();
        if role != "user" && role != "assistant" {
            continue;
        }
        message_count += 1;
        let content = if wire { &value["message"]["content"] } else { value.get("content").unwrap_or(&Value::Null) };
        if let Some(text) = real_message_text(&value, role, content) {
            if role == "user" && first_user.is_empty() && !names_no_work(&text) {
                first_user = text.clone();
            }
            if role == "assistant" && first_assistant.is_empty() {
                first_assistant = text.clone();
            }
            last_message = text;
        }
    }
    Ok(SessionRecord {
        row: SessionRow {
            id: id.clone(),
            harness: "kimi".into(),
            title: row_title(first_user, &first_assistant, &last_message),
            last_message,
            message_count,
            model,
            branch: branch_from_cwd(&cwd),
            updated_at: file_mtime_ms(path),
            cwd,
        },
        transcript: Some(path.to_path_buf()),
    })
}

fn visit_files(root: &Path, depth: usize, out: &mut Vec<PathBuf>, accept: impl Fn(&Path) -> bool + Copy) {
    if depth == 0 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            visit_files(&path, depth - 1, out, accept);
        } else if accept(&path) {
            out.push(path);
        }
    }
}

fn project_cwds(project: &str, scope: &str) -> Vec<PathBuf> {
    project_cwds_in(&crate::identity::dev_root(), &home_dir(), project, scope)
}

fn project_cwds_in(dev_root: &Path, home: &Path, project: &str, scope: &str) -> Vec<PathBuf> {
    let root = dev_root.join(project);
    let mut paths = vec![root];
    if scope == "project" {
        let seats = home.join(".agent-bus/worktrees").join(project);
        if let Ok(entries) = std::fs::read_dir(seats) {
            paths.extend(
                entries
                    .flatten()
                    .map(|entry| entry.path())
                    .filter(|path| path.is_dir()),
            );
        }
    }
    paths
}

fn claude_cwd_slug(path: &Path) -> String {
    path.to_string_lossy()
        .chars()
        .map(|c| if c == '/' || c == '.' { '-' } else { c })
        .collect()
}

fn codex_session_cwd(path: &Path) -> String {
    let Ok(file_lines) = lines(path) else {
        return String::new();
    };
    for line in file_lines.take(8) {
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if value.get("type").and_then(Value::as_str) == Some("session_meta") {
            return value
                .get("payload")
                .and_then(|payload| payload.get("cwd"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
        }
    }
    String::new()
}

fn known_cwd_hashes() -> HashMap<String, String> {
    known_cwd_hashes_in(&crate::identity::dev_root(), &home_dir())
}

fn known_cwd_hashes_in(dev_root: &Path, home: &Path) -> HashMap<String, String> {
    let mut candidates = Vec::new();
    for root in [dev_root.to_path_buf(), home.join(".agent-bus/worktrees")] {
        let Ok(level_one) = std::fs::read_dir(root) else {
            continue;
        };
        for first in level_one.flatten().filter(|entry| entry.path().is_dir()) {
            candidates.push(first.path());
            if let Ok(level_two) = std::fs::read_dir(first.path()) {
                candidates.extend(
                    level_two
                        .flatten()
                        .map(|entry| entry.path())
                        .filter(|path| path.is_dir()),
                );
            }
        }
    }
    candidates
        .into_iter()
        .map(|path| {
            let cwd = path.to_string_lossy().to_string();
            (format!("{:x}", md5::compute(cwd.as_bytes())), cwd)
        })
        .collect()
}

fn collect_file_sessions(project_scope: Option<(&str, &str)>) -> Vec<SessionRecord> {
    let home = home_dir();
    let mut records = Vec::new();
    let mut paths = Vec::new();
    if let Some((project, scope)) = project_scope {
        for cwd in project_cwds(project, scope) {
            visit_files(
                &home.join(".claude/projects").join(claude_cwd_slug(&cwd)),
                1,
                &mut paths,
                |path| path.extension().and_then(|s| s.to_str()) == Some("jsonl"),
            );
        }
    } else {
        visit_files(&home.join(".claude/projects"), 3, &mut paths, |path| {
            path.extension().and_then(|s| s.to_str()) == Some("jsonl")
                && path.parent().and_then(Path::parent).is_some()
        });
    }
    records.extend(paths.iter().filter_map(|path| decode_claude(path).ok()));

    paths.clear();
    visit_files(&home.join(".codex/sessions"), 6, &mut paths, |path| {
        path.extension().and_then(|s| s.to_str()) == Some("jsonl")
    });
    records.extend(paths.iter().filter_map(|path| {
        if let Some((project, scope)) = project_scope {
            let probe = SessionRow {
                id: String::new(),
                harness: "codex".into(),
                title: String::new(),
                last_message: String::new(),
                message_count: 0,
                model: String::new(),
                branch: String::new(),
                updated_at: 0,
                cwd: codex_session_cwd(path),
            };
            if !in_scope(&probe, project, scope) {
                return None;
            }
        }
        decode_codex(path).ok()
    }));

    let cwd_hashes = known_cwd_hashes();
    paths.clear();
    if let Some((project, scope)) = project_scope {
        for cwd in project_cwds(project, scope) {
            let hash = format!("{:x}", md5::compute(cwd.to_string_lossy().as_bytes()));
            visit_files(
                &home.join(".kimi/sessions").join(hash),
                2,
                &mut paths,
                |path| path.file_name().and_then(|s| s.to_str()) == Some("context.jsonl"),
            );
        }
    } else {
        visit_files(&home.join(".kimi/sessions"), 4, &mut paths, |path| {
            path.file_name().and_then(|s| s.to_str()) == Some("context.jsonl")
        });
    }
    records.extend(paths.iter().filter_map(|path| {
        let hash = path
            .parent()
            .and_then(Path::parent)
            .and_then(Path::file_name)
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        decode_kimi(path, cwd_hashes.get(hash).cloned().unwrap_or_default()).ok()
    }));
    paths.clear();
    visit_files(&home.join(".kimi-code/sessions"), 6, &mut paths, |path| {
        path.file_name().and_then(|s| s.to_str()) == Some("wire.jsonl")
    });
    records.extend(paths.iter().filter_map(|path| decode_kimi(path, String::new()).ok()));
    records
}

fn cache_records(records: &[SessionRecord]) {
    let mut guard = crate::lock_or_recover(&SESSION_INDEX);
    let index = guard.get_or_insert_with(HashMap::new);
    for record in records {
        index.insert(
            format!("{}:{}", record.row.harness, record.row.id),
            record.clone(),
        );
    }
}

fn cached_record(harness: &str, id: &str) -> Option<SessionRecord> {
    crate::lock_or_recover(&SESSION_INDEX)
        .as_ref()
        .and_then(|index| index.get(&format!("{harness}:{id}")).cloned())
}

fn is_same_or_child(path: &str, root: &Path) -> bool {
    let path = Path::new(path);
    path == root || path.starts_with(root)
}

fn in_scope(row: &SessionRow, project: &str, scope: &str) -> bool {
    in_scope_in(&crate::identity::dev_root(), &home_dir(), row, project, scope)
}

fn in_scope_in(dev_root: &Path, home: &Path, row: &SessionRow, project: &str, scope: &str) -> bool {
    if scope == "all" {
        return true;
    }
    let project_root = dev_root.join(project);
    if scope == "worktree" {
        return is_same_or_child(&row.cwd, &project_root);
    }
    let seats_root = home.join(".agent-bus/worktrees").join(project);
    is_same_or_child(&row.cwd, &project_root) || is_same_or_child(&row.cwd, &seats_root)
}

fn sessions_list_sync(project: String, scope: String) -> Result<String, String> {
    let project = project.trim();
    if project.is_empty() {
        return Err("project is required".into());
    }
    if !matches!(scope.as_str(), "worktree" | "project" | "all") {
        return Err("scope must be worktree, project, or all".into());
    }
    let project_scope = (scope != "all").then_some((project, scope.as_str()));
    let (records, warnings) = merge_store_reads(vec![
        ("files", Ok(collect_file_sessions(project_scope))),
        ("opencode", collect_open_code(project_scope)),
    ]);
    cache_records(&records);
    let mut sessions = records
        .into_iter()
        .map(|record| record.row)
        .filter(|row| in_scope(row, project, &scope))
        .collect::<Vec<_>>();
    sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    serde_json::to_string(&SessionsListing { sessions, warnings }).map_err(|e| e.to_string())
}

/// One harness store that could not be read: its sessions are absent, everyone else's are not.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct StoreWarning {
    store: String,
    message: String,
}

#[derive(Debug, Serialize)]
struct SessionsListing {
    sessions: Vec<SessionRow>,
    warnings: Vec<StoreWarning>,
}

/// Each store is read on its own; a failed one becomes a warning, never the whole call's error
/// (#13987 drill: one unreadable OpenCode database blanked the list to "0 sessions").
fn merge_store_reads(
    reads: Vec<(&str, Result<Vec<SessionRecord>, String>)>,
) -> (Vec<SessionRecord>, Vec<StoreWarning>) {
    let mut records = Vec::new();
    let mut warnings = Vec::new();
    for (store, read) in reads {
        match read {
            Ok(found) => records.extend(found),
            Err(message) => warnings.push(StoreWarning { store: store.to_string(), message }),
        }
    }
    (records, warnings)
}

#[tauri::command]
pub async fn sessions_list(project: String, scope: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || sessions_list_sync(project, scope))
        .await
        .map_err(|e| format!("session discovery task: {e}"))?
}

pub fn claude_transcript_path(_project: &str, id: &str) -> Result<PathBuf, String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("invalid Claude session id".into());
    }
    if let Some(record) = cached_record("claude", id) {
        return record
            .transcript
            .ok_or_else(|| "Claude transcript path is unavailable".to_string());
    }
    let mut paths = Vec::new();
    visit_files(
        &home_dir().join(".claude/projects"),
        3,
        &mut paths,
        |path| path.extension().and_then(|s| s.to_str()) == Some("jsonl"),
    );
    let record = paths
        .into_iter()
        .filter(|path| path.file_stem().and_then(|s| s.to_str()) == Some(id))
        .filter_map(|path| decode_claude(&path).ok())
        .next()
        .ok_or_else(|| "Claude session transcript was not found".to_string())?;
    record
        .transcript
        .ok_or_else(|| "Claude transcript path is unavailable".to_string())
}

fn transcript_messages(path: &Path, harness: &str) -> Result<Vec<TranscriptMessage>, String> {
    let mut messages = Vec::new();
    for line in lines(path)? {
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if !matches!(harness, "claude" | "codex" | "kimi") { continue; }
        let value = chat_row(value);
        let content = &value["message"]["content"];
        if super::bookkeeping_divider_text(&value, content).is_some() { continue; }
        let (role, content) = (value["type"].as_str(), Some(content));
        let Some(role) = role.filter(|role| *role == "user" || *role == "assistant") else {
            continue;
        };
        let text = content.map(full_text_content).unwrap_or_default();
        if !text.is_empty() {
            messages.push(TranscriptMessage {
                role: role.to_string(),
                text,
            });
        }
    }
    Ok(messages)
}

fn session_transcript_sync(project: String, harness: String, id: String) -> Result<String, String> {
    if project.trim().is_empty() {
        return Err("project is required".into());
    }
    let messages = if harness == "opencode" {
        if cached_record("opencode", &id).is_none() {
            let records = collect_open_code(None)?;
            if !records.iter().any(|record| record.row.id == id) {
                return Err("OpenCode session was not found".into());
            }
            cache_records(&records);
        }
        open_code_transcript(&id)?
    } else {
        let record = cached_record(&harness, &id)
            .or_else(|| {
                collect_file_sessions(None)
                    .into_iter()
                    .find(|record| record.row.id == id && record.row.harness == harness)
            })
            .ok_or_else(|| "session was not found".to_string())?;
        let path = record.transcript.as_deref().ok_or("transcript path is unavailable")?;
        transcript_messages(path, &harness)?
    };
    serde_json::to_string(&messages).map_err(|e| e.to_string())
}

// Runner resume reports pin an id to a pane. Never substitute the newest session in a directory.
fn runner_binding(
    rows: &str,
    reports: &HashMap<String, String>,
    project: &str,
    seat: &str,
) -> Option<(String, String)> {
    let seats = crate::local_sessions::parse_herdr_seats(rows);
    let row = seats.iter().find(|r| r.kind == "herdr" && r.project == project && r.agent == seat)?;
    let id = reports.get(&row.surface)?;
    if seats.iter().filter(|r| r.surface == row.surface).count() != 1
        || reports.values().filter(|value| *value == id).count() != 1
        || id.is_empty()
        || !id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return None;
    }
    Some((row.surface.clone(), id.clone()))
}

fn matches_runner_worktree(cwd: &str, worktree: &Path) -> bool {
    let cwd = Path::new(cwd);
    let Ok(root) = worktree.canonicalize() else { return false };
    cwd.is_absolute() && cwd.canonicalize().is_ok_and(|path| path == root)
}

// Verify the store's own identity before reading the conversation. A later Codex turn_context
// can change cwd, so use session_meta here instead of the session browser's last directory.
fn runner_file(home: &Path, worktree: &Path, id: &str) -> Option<(PathBuf, &'static str)> {
    let mut wires = Vec::new();
    visit_files(&home.join(".kimi-code/sessions"), 6, &mut wires, |path| {
        path.file_name().and_then(|name| name.to_str()) == Some("wire.jsonl")
    });
    let matches: Vec<_> = wires.into_iter().filter(|path| {
        kimi_wire_identity(path).is_some_and(|(session, cwd)| session == id && matches_runner_worktree(&cwd, worktree))
    }).collect();
    if matches.len() > 1 { return None; }
    if let Some(path) = matches.into_iter().next() { return Some((path, "kimi")); }
    let claude = home.join(".claude/projects").join(claude_cwd_slug(worktree)).join(format!("{id}.jsonl"));
    let hash = format!("{:x}", md5::compute(worktree.to_string_lossy().as_bytes()));
    let kimi = home.join(".kimi/sessions").join(hash).join(id).join("context.jsonl");
    if kimi.is_file() {
        return Some((kimi, "kimi"));
    }
    let (path, harness) = if claude.is_file() {
        (claude, "claude")
    } else {
        let mut paths = Vec::new();
        let suffix = format!("-{id}.jsonl");
        visit_files(&home.join(".codex/sessions"), 6, &mut paths, |path| {
            path.file_name().is_some_and(|name| name.to_string_lossy().ends_with(&suffix))
        });
        let [path] = paths.as_slice() else { return None };
        (path.clone(), "codex")
    };
    let valid = lines(&path).ok()?.find_map(|line| {
        let row: Value = serde_json::from_str(&line).ok()?;
        let (meta, field) = match harness {
            "claude" => (&row, "sessionId"),
            "codex" if row["type"] == "session_meta" => (&row["payload"], "id"),
            _ => return None,
        };
        let cwd = meta["cwd"].as_str()?;
        Some(meta[field] == id && matches_runner_worktree(cwd, worktree))
    })?;
    valid.then_some((path, harness))
}

pub(crate) fn live_transcript_path(worktree: &Path, id: &str, agent: &str) -> Option<PathBuf> {
    if matches!(agent, "glm" | "deepseek") {
        let path = super::desktop_bus_dir().join("orchestrator-transcripts").join(format!("{id}.jsonl"));
        return transcript_matches(&path, worktree, id, agent).then_some(path);
    }
    let (path, kind) = runner_file(&home_dir(), worktree, id)?;
    (kind == agent).then_some(path)
}

pub(crate) fn is_open_code_session_id(id: &str) -> bool {
    id.strip_prefix("ses_").is_some_and(|suffix| !suffix.is_empty() && suffix.bytes().all(|c| c.is_ascii_alphanumeric()))
}

// The recorder pins provider and checkout to this session; a saved agent preference is not identity.
fn open_code_transcript_identity(path: &Path, id: &str) -> Option<(String, PathBuf)> {
    if !is_open_code_session_id(id) { return None; }
    let mut header = String::new();
    BufReader::new(File::open(path).ok()?).read_line(&mut header).ok()?;
    if !header.ends_with('\n') { return None; }
    let row: Value = serde_json::from_str(&header).ok()?;
    let meta = &row["payload"];
    if row["type"] != "session_meta" || row["normalized"] != 1 || meta["harness"] != "opencode" || meta["id"] != id {
        return None;
    }
    let agent = meta["agent"].as_str()?;
    let provider = match agent { "glm" => "zai-coding-plan", "deepseek" => "deepseek", _ => return None };
    let (model_provider, model) = meta["model"].as_str()?.split_once('/')?;
    if model_provider != provider || model.is_empty() { return None; }
    let cwd = Path::new(meta["cwd"].as_str()?);
    if !cwd.is_absolute() { return None; }
    Some((agent.into(), cwd.canonicalize().ok()?))
}

pub(crate) fn open_code_pane_agent(bus: &Path, id: &str, cwd: Option<&Path>) -> Option<String> {
    if !is_open_code_session_id(id) { return None; }
    let path = bus.join("orchestrator-transcripts").join(format!("{id}.jsonl"));
    let (agent, root) = open_code_transcript_identity(&path, id)?;
    if let Some(cwd) = cwd {
        if !cwd.is_absolute() || cwd.canonicalize().ok().as_ref() != Some(&root) { return None; }
    }
    Some(agent)
}

pub(crate) fn transcript_matches(path: &Path, worktree: &Path, id: &str, agent: &str) -> bool {
    if matches!(agent, "glm" | "deepseek") {
        return open_code_transcript_identity(path, id).is_some_and(|(kind, cwd)| {
            kind == agent && worktree.canonicalize().ok().as_ref() == Some(&cwd)
        });
    }
    if agent == "kimi" {
        return live_transcript_path(worktree, id, agent).as_deref() == Some(path);
    }
    lines(path).ok().and_then(|mut rows| rows.find_map(|line| {
        let row: Value = serde_json::from_str(&line).ok()?;
        if agent == "codex" && row["type"] == "session_meta" && row["payload"]["harness"] == "opencode" {
            return Some(false);
        }
        let (meta, field) = match agent {
            "codex" if row["type"] == "session_meta" => (&row["payload"], "id"),
            "claude" if row.get("sessionId").is_some() && row.get("cwd").is_some() => (&row, "sessionId"),
            _ => return None,
        };
        Some(meta[field] == id && meta["cwd"].as_str().is_some_and(|cwd| matches_runner_worktree(cwd, worktree)))
    })).unwrap_or(false)
}

fn runner_prompt(text: &str) -> Option<&str> {
    // crew-runner puts the actual wake after its stable rules and budget.
    let prompt = text.split_once("RUNNER BUDGET").map_or(text, |(_, tail)| tail);
    for marker in ["NEW BUS MESSAGE for you:\n", "NEW BUS MESSAGES for you:\n"] {
        if let Some((_, body)) = prompt.split_once(marker) {
            return Some(body.trim());
        }
    }
    (!text.contains("RUNNER BUDGET") && !text.starts_with("# AGENTS.md instructions")
        && !super::is_harness_injection(normalize_candidate(text))).then_some(text)
}

fn runner_transcript(project: &str, seat: &str, machine: Option<&str>) -> Result<String, String> {
    if machine.is_some_and(|name| !crate::own_machine_names().iter().any(|own| own == name)) {
        return Err("No local transcript for a remote seat".into());
    }
    let bus = crate::desktop_bus_dir();
    let worktree = crate::git_panel::seat_worktree(&bus, project, seat)?;
    let binding = || {
        let rows = std::fs::read_to_string(bus.join("crew-windows.txt")).ok()?;
        runner_binding(&rows, &crate::herdr::agent_sessions()?, project, seat)
    };
    let current = binding().ok_or("No unique runner session")?;
    let id = &current.1;
    let mut messages = if id.starts_with("ses_") {
        let sql = format!("SELECT directory FROM session WHERE id = {}", sql_string(id));
        let rows = sqlite_json(&sql)?;
        let cwd = rows[0]["directory"].as_str().ok_or("No OpenCode session directory")?;
        if !matches_runner_worktree(cwd, &worktree) {
            return Err("OpenCode session belongs to another worktree".into());
        }
        open_code_transcript(id)?
    } else {
        let (path, harness) = runner_file(&home_dir(), &worktree, id).ok_or("No verified runner transcript")?;
        transcript_messages(&path, harness)?
    };
    if binding().as_ref() != Some(&current) {
        return Err("Runner session changed during read".into());
    }
    messages.retain_mut(|message| {
        if message.role == "user" {
            let Some(prompt) = runner_prompt(&message.text) else { return false };
            message.text = prompt.to_string();
        }
        !message.text.is_empty()
    });
    messages.drain(..messages.len().saturating_sub(100));
    serde_json::to_string(&messages).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn session_transcript(
    project: String,
    harness: Option<String>,
    id: Option<String>,
    seat: Option<String>,
    machine: Option<String>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || match (seat, harness, id) {
        (Some(seat), None, None) => runner_transcript(&project, &seat, machine.as_deref()),
        (None, Some(harness), Some(id)) => session_transcript_sync(project, harness, id),
        _ => Err("Specify either a runner seat or a historical session".into()),
    })
        .await
        .map_err(|e| format!("session transcript task: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_root(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("trantor-14322-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn project_cwds_use_the_injected_projects_root() {
        let paths = project_cwds_in(Path::new("/custom/code"), Path::new("/home/u"), "app", "worktree");
        assert_eq!(paths, vec![PathBuf::from("/custom/code/app")]);
    }

    #[test]
    fn scope_uses_the_injected_projects_root() {
        let row = SessionRow {
            id: "s".into(), harness: "codex".into(), title: "t".into(), last_message: String::new(),
            message_count: 0, model: String::new(), branch: String::new(), updated_at: 0,
            cwd: "/custom/code/app/src".into(),
        };
        assert!(in_scope_in(Path::new("/custom/code"), Path::new("/h"), &row, "app", "worktree"));
        assert!(!in_scope_in(Path::new("/other"), Path::new("/h"), &row, "app", "worktree"));
    }

    #[test]
    fn kimi_cwd_hashes_cover_the_injected_projects_root() {
        let root = tmp_root("hash");
        std::fs::create_dir_all(root.join("proj/sub")).unwrap();
        let hashes = known_cwd_hashes_in(&root, Path::new("/nonexistent-home"));
        let cwd = root.join("proj").to_string_lossy().to_string();
        assert_eq!(hashes.get(&format!("{:x}", md5::compute(cwd.as_bytes()))), Some(&cwd));
        let _ = std::fs::remove_dir_all(&root);
    }
    use std::fs;

    #[test]
    fn runner_requires_a_unique_crew_pane_and_session() {
        let rows = "app\therdr\tcodex\tp1\nother\therdr\tcodex\tp2\napp\torch\t__orch__\tp3";
        let mut reports = HashMap::from([("p1".into(), "first".into()), ("p2".into(), "second".into())]);
        assert_eq!(runner_binding(rows, &reports, "app", "codex"), Some(("p1".into(), "first".into())));
        assert_eq!(runner_binding(rows, &reports, "app", "orchestrator"), None);
        assert_eq!(runner_binding(&format!("{rows}\napp\therdr\tkimi\tp1"), &reports, "app", "codex"), None);
        reports.insert("p2".into(), "first".into());
        assert_eq!(runner_binding(rows, &reports, "app", "codex"), None);
        reports.insert("p1".into(), "../escape".into());
        assert_eq!(runner_binding(rows, &reports, "app", "codex"), None);
    }

    #[test]
    fn runner_reads_only_the_reported_id_in_its_exact_worktree() {
        let home = tmp_root("runner");
        let worktree = home.join("codex");
        let other = home.join("codex-2");
        let sessions = home.join(".codex/sessions");
        for dir in [&worktree, &other, &sessions] {
            fs::create_dir_all(dir).unwrap();
        }
        let data = fs::read_to_string(fixture("codex.jsonl")).unwrap()
            .replace("/Users/test/.agent-bus/worktrees/trantor/codex", &worktree.to_string_lossy());
        fs::write(sessions.join("rollout-codex-fixture.jsonl"), &data).unwrap();
        let (path, harness) = runner_file(&home, &worktree, "codex-fixture").unwrap();
        assert_eq!(transcript_messages(&path, harness).unwrap()[1].text, "The pane is ready.");
        assert!(runner_file(&home, &other, "codex-fixture").is_none());
        assert!(runner_file(&home, &worktree, "missing").is_none());
        let moved = data.replacen(&*worktree.to_string_lossy(), &other.to_string_lossy(), 1);
        fs::write(path, moved).unwrap();
        assert!(runner_file(&home, &worktree, "codex-fixture").is_none());
        fs::write(sessions.join("rollout-stale.jsonl"), data).unwrap();
        assert!(runner_file(&home, &worktree, "stale").is_none());
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn runner_prompt_keeps_the_message_and_omits_crew_setup() {
        let prompt = "Rules: ... RUNNER BUDGET ...\nNEW BUS MESSAGE for you:\n[operator]: marker";
        assert_eq!(runner_prompt(prompt), Some("[operator]: marker"));
        assert_eq!(runner_prompt("RUNNER BUDGET ...\nYou just joined"), None);
        assert_eq!(runner_prompt("ordinary prompt"), Some("ordinary prompt"));
        let rows = transcript_messages(&fixture("claude.jsonl"), "claude").unwrap();
        assert!(rows.iter().any(|row| row.text == "The store is mapped."));
        assert!(!rows.iter().any(|row| row.text.contains("Injected metadata")));
    }

    fn fixture(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("test-fixtures/sessions")
            .join(name)
    }

    #[test]
    fn a_handoff_kickoff_never_titles_a_session_row() {
        // #16829: after a baton pass the kickoff is the successor's first user message.
        let root = tmp_root("16829");
        let line = |role: &str, text: &str| {
            serde_json::json!({"type": role, "cwd": "/tmp/app", "message": {"role": role, "content": text}}).to_string()
        };
        let kickoff = "You have just taken over via handoff. Recap now per your instructions.";
        let path = root.join("worked.jsonl");
        fs::write(&path, [line("user", kickoff), line("assistant", "Recap: the gate is green."), line("user", "Fix the usage read")].join("\n")).unwrap();
        assert_eq!(decode_claude(&path).unwrap().row.title, "Fix the usage read");
        let path = root.join("recap-only.jsonl");
        fs::write(&path, [line("user", kickoff), line("assistant", "Recap: the gate is green.")].join("\n")).unwrap();
        assert_eq!(decode_claude(&path).unwrap().row.title, "Recap: the gate is green.");
        let path = root.join("kickoff-only.jsonl");
        fs::write(&path, line("user", kickoff)).unwrap();
        assert_eq!(decode_claude(&path).unwrap().row.title, "untitled");
        assert!(names_no_work("\"MECHANICAL DUTY NUDGE REQUIREMENT: answer the card\""));
        assert!(!names_no_work("Hand off the login work to codex"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn claude_fixture_skips_injected_rows_for_title_and_preview() {
        let record = decode_claude(&fixture("claude.jsonl")).unwrap();
        assert_eq!(record.row.harness, "claude");
        assert_eq!(record.row.title, "Review the session store");
        assert_eq!(record.row.branch, "seat/codex");
        assert_eq!(record.row.model, "claude-fable-5");
        assert_eq!(record.row.last_message, "The store is mapped.");
        assert_eq!(record.row.message_count, 6);
    }

    #[test]
    fn claude_pasted_fixture_titles_the_operators_words_not_the_wrapper() {
        // #10027: a paste is stored wrapped in <pasted_content>. The blanket '<' rule used to
        // drop it (title fell through to the assistant); unwrapping must show the words, never
        // the raw tag, and the <system-reminder> row after it must stay hidden.
        let record = decode_claude(&fixture("claude-pasted.jsonl")).unwrap();
        assert_eq!(
            record.row.title,
            "Okay, on the slanted lines they zigzag. Make them straight."
        );
        assert!(!record.row.title.contains("<pasted_content"));
        assert_eq!(record.row.last_message, "Straightening them now.");
    }

    #[test]
    fn codex_fixture_decodes_meta_context_and_messages() {
        let record = decode_codex(&fixture("codex.jsonl")).unwrap();
        assert_eq!(record.row.id, "codex-fixture");
        assert_eq!(record.row.title, "Build the Sessions pane");
        assert_eq!(record.row.model, "gpt-5.5");
        assert_eq!(record.row.branch, "seat/codex");
        assert_eq!(record.row.message_count, 2);
    }

    #[test]
    fn current_kimi_binding_checks_native_state_and_renders_messages() {
        let root = std::env::temp_dir().join(format!("kimi-binding-{}", rand::random::<u64>()));
        let project = root.join("project");
        let session = root.join(".kimi-code/sessions/wd_fixture/kimi-id");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(session.join("agents/main")).unwrap();
        let wire = session.join("agents/main/wire.jsonl");
        std::fs::write(&wire, include_str!("../../../test/fixtures/handoff/kimi-wire.jsonl")).unwrap();
        std::fs::write(session.join("state.json"), serde_json::json!({"id":"kimi-id", "cwd":project}).to_string()).unwrap();
        assert_eq!(runner_file(&root, &project, "kimi-id"), Some((wire.clone(), "kimi")));
        assert!(runner_file(&root, &root, "kimi-id").is_none());
        let record = decode_kimi(&wire, String::new()).unwrap();
        assert_eq!(record.row.id, "kimi-id");
        assert_eq!(record.row.model, "configured-model");
        assert_eq!(record.row.last_message, "[redacted]");
        std::fs::write(session.join("state.json"), serde_json::json!({"id":"foreign", "cwd":project}).to_string()).unwrap();
        assert!(runner_file(&root, &project, "kimi-id").is_none());
        assert!(decode_kimi(&wire, String::new()).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn kimi_fixture_decodes_context_rows_without_inventing_model() {
        let record = decode_kimi(
            &fixture("kimi.jsonl"),
            "/Users/test/.agent-bus/worktrees/trantor/kimi".into(),
        )
        .unwrap();
        assert_eq!(record.row.title, "Inspect the board");
        assert_eq!(record.row.model, "");
        assert_eq!(record.row.branch, "seat/kimi");
        assert_eq!(record.row.message_count, 2);
    }

    #[test]
    fn opencode_fixture_decodes_exported_sqlite_row() {
        let raw = fs::read_to_string(fixture("opencode.jsonl")).unwrap();
        let value: Value = serde_json::from_str(raw.trim()).unwrap();
        let record = open_code_row(&value).unwrap();
        assert_eq!(record.row.title, "Stage the changes");
        assert_eq!(record.row.model, "glm-5.3-flash");
        assert_eq!(record.row.branch, "seat/glm");
        assert_eq!(record.row.message_count, 7);
    }

    #[test]
    fn opencode_boot_fixture_skips_the_crew_prompt_for_title_and_preview() {
        // The crew boot prompt (bin/crew-runner.mjs) pools as a seat's first user row AND as
        // OpenCode's own derived title; neither may surface (#5842). The stored forms are
        // QUOTED — normalization must peel the wrapping quotes before the prefix match — and
        // the runner's message envelope ("NEW BUS MESSAGE for you: …") is not speech either.
        let raw = fs::read_to_string(fixture("opencode-boot.jsonl")).unwrap();
        let value: Value = serde_json::from_str(raw.trim()).unwrap();
        let record = open_code_row(&value).unwrap();
        assert_eq!(record.row.title, "Make the pane calmer");
        assert_eq!(record.row.last_message, "Done — the dot is gone.");
        assert!(!record.row.title.contains("You just joined"));
        assert!(!record.row.last_message.contains("You just joined"));
        assert!(!record.row.last_message.contains("NEW BUS MESSAGE"));
    }

    #[test]
    fn opencode_store_field_fallback_is_role_aware_and_normalized() {
        // No messages array: title and preview come from the store fields, and the preview's
        // injection check runs with the LAST ROW'S REAL ROLE, on the normalized text.
        let value: Value = serde_json::from_str(
            r#"{"id":"ses_store","directory":"/tmp","title":"x","first_user":"\"You just joined (your arrival was already announced on the bus). 1) relay_inbox\"","last_message":"\"NEW BUS MESSAGE for you: [laptop:trantor] — hold.\"","last_role":"user","message_count":2,"model":"","updated_at":1}"#,
        )
        .unwrap();
        let record = open_code_row(&value).unwrap();
        assert_eq!(record.row.title, "untitled");
        assert_eq!(record.row.last_message, "");
    }

    #[test]
    fn codex_fixture_without_user_text_falls_back_to_assistant_never_the_id() {
        let record = decode_codex(&fixture("codex-no-user.jsonl")).unwrap();
        assert_eq!(record.row.title, "Resumed the session and read the board.");
        assert_ne!(record.row.title, record.row.id);
        assert!(!record.row.title.contains("01a05eca"));
        assert_eq!(record.row.last_message, "Standing by.");
    }

    #[test]
    fn codex_fixture_with_no_messages_titles_untitled_never_the_id() {
        let record = decode_codex(&fixture("codex-silent.jsonl")).unwrap();
        assert_eq!(record.row.title, "untitled");
        assert!(!record.row.title.contains("01a05eca"));
    }

    #[test]
    fn scope_is_exact_and_rejects_similar_project_names() {
        let row = SessionRow {
            id: "s".into(),
            harness: "codex".into(),
            title: "t".into(),
            last_message: String::new(),
            message_count: 0,
            model: String::new(),
            branch: String::new(),
            updated_at: 0,
            cwd: format!(
                "{}/.agent-bus/worktrees/trantor/codex",
                home_dir().display()
            ),
        };
        assert!(in_scope(&row, "trantor", "project"));
        assert!(!in_scope(&row, "trantor-old", "project"));
    }

    #[test]
    fn transcript_content_preserves_line_breaks() {
        let value = serde_json::json!([
            {"type": "input_text", "text": "first line\nsecond line"},
            {"type": "output_text", "text": "third line"}
        ]);
        assert_eq!(
            full_text_content(&value),
            "first line\nsecond line\nthird line"
        );
    }
}

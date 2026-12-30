//! Live AskUserQuestion state exported by the Claude hook.
use crate::bounded::Bounded as _;
use notify::Watcher;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::Emitter;

static WATCHING: AtomicBool = AtomicBool::new(false);
static DRILL_SEQUENCE: AtomicU64 = AtomicU64::new(0);
static DRILL_WORKSPACES: OnceLock<Mutex<BTreeSet<String>>> = OnceLock::new();
const STALE_AFTER_MS: u64 = 30_000;
const DRILL_PANE_RETRY_MS: u64 = 500;
const DRILL_PANE_RETRIES: usize = 30;

#[derive(Clone, Debug, Deserialize)]
struct AskSidecar {
    session_id: String,
    #[allow(dead_code)]
    project: String,
    cwd: String,
    tool_use_id: Option<String>,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    ask: Option<AskDeclared>,
    #[serde(default)]
    questions: Vec<AskQuestion>,
    #[serde(default)]
    detail: Option<AskDetail>,
    #[serde(default)]
    event: String,
    #[serde(default)]
    visible_ts: Option<u64>,
    #[allow(dead_code)]
    ts: u64,
}

/// What a permission or elicitation sidecar says is being asked (#15141): the command or path for
/// a permission, the server's message and sign-in link for an elicitation.
#[derive(Clone, Debug, Default, Deserialize)]
struct AskDetail {
    #[serde(default)]
    summary: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    url: String,
    /// A form elicitation whose one field is a string enum (#15735): the values, in schema order.
    #[serde(default)]
    values: Vec<String>,
}

/// The declared ask (#7776): the question and its options as offered, passed through untouched
/// so the chips render exactly what the session declared.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct AskDeclared {
    question: String,
    #[serde(default)]
    options: Vec<AskDeclaredOption>,
    #[serde(default)]
    multi: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct AskDeclaredOption {
    label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    description: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AskQuestion {
    question: String,
    #[serde(default)]
    header: String,
    #[serde(default)]
    multi_select: bool,
    options: Vec<AskOption>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct AskAnswer {
    #[serde(default)]
    picks: Vec<i64>,
    #[serde(default)]
    other: Option<String>,
}

#[tauri::command]
pub(crate) fn answer_keystrokes(
    question: AskQuestion,
    picks: Vec<i64>,
    other: Option<String>,
) -> String {
    answers_keystrokes(vec![question], vec![AskAnswer { picks, other }])
}

/// Every answer of a multi question ask as one run: each question's keys in order, then the review Enter.
#[tauri::command]
pub(crate) fn answer_all_keystrokes(questions: Vec<AskQuestion>, answers: Vec<AskAnswer>) -> String {
    answers_keystrokes(questions, answers)
}

fn question_keystrokes(question: &AskQuestion, answer: AskAnswer) -> String {
    const DOWN: &str = "\x1b[B";
    let other = answer
        .other
        .map(|text| {
            text.chars()
                .filter(|ch| !ch.is_control())
                .collect::<String>()
        })
        .filter(|text| !text.trim().is_empty());
    let valid: BTreeSet<usize> = answer
        .picks
        .iter()
        .copied()
        .filter_map(|i| usize::try_from(i).ok())
        .filter(|i| *i < question.options.len())
        .collect();
    if valid.len() != answer.picks.len() || (valid.is_empty() && other.is_none()) {
        return String::new();
    }
    if !question.multi_select {
        if valid.len() + usize::from(other.is_some()) != 1 {
            return String::new();
        }
        if let Some(text) = other {
            return format!("{}{text}\r", DOWN.repeat(question.options.len()));
        }
        let Some(first) = valid.first() else {
            return String::new();
        };
        return format!("{}\r", DOWN.repeat(*first));
    }
    let mut keys = String::new();
    let mut at = 0;
    for i in valid {
        keys.push_str(&DOWN.repeat(i - at));
        keys.push(' ');
        at = i;
    }
    if let Some(text) = other {
        keys.push_str(&DOWN.repeat(question.options.len() - at));
        keys.push_str(&text);
        at = question.options.len();
    }
    keys.push_str(&DOWN.repeat(question.options.len() + 1 - at));
    keys.push('\r');
    keys
}

fn answers_keystrokes(questions: Vec<AskQuestion>, answers: Vec<AskAnswer>) -> String {
    if questions.is_empty() || questions.len() != answers.len() {
        return String::new();
    }
    let review = questions.len() > 1 || questions[0].multi_select;
    let mut keys = String::new();
    for (question, answer) in questions.iter().zip(answers) {
        let next = question_keystrokes(question, answer);
        if next.is_empty() {
            return String::new();
        }
        keys.push_str(&next);
    }
    if review {
        keys.push('\r');
    }
    keys
}

pub(crate) fn live_answer_keys(
    dir: &Path,
    session: &str,
    tool_id: Option<&str>,
    answers: Vec<AskAnswer>,
) -> Option<String> {
    answer_keys_for(session_sidecar(dir, session)?, tool_id, answers).ok()
}

fn answer_keys_for(
    ask: AskSidecar,
    tool_id: Option<&str>,
    answers: Vec<AskAnswer>,
) -> Result<String, &'static str> {
    if tool_id == Some("") { return Err("answer-tool-empty"); }
    if ask.tool_use_id.as_deref() != tool_id { return Err("answer-tool-changed"); }
    if !matches!(ask.kind.as_str(), "" | "AskUserQuestion") { return Err("answer-kind"); }
    if ask.questions.len() != answers.len() { return Err("answer-count"); }
    if answers.len() > 4 { return Err("answer-limit"); }
    Ok(answers_keystrokes(ask.questions, answers))
}

/// Sidecar kinds that are a terminal dialog, not a question card (#15166).
const DIALOG_KINDS: [&str; 2] = ["permission", "elicitation"];
const PROMPT_TITLE_MAX: usize = 300;

/// The closed option list the hook writes, as the ids the phone answers with. A label outside it
/// is never offered.
fn option_id(kind: &str, label: &str) -> Option<&'static str> {
    match (kind, label) {
        ("permission", "Allow once") => Some("allow"),
        ("permission", "Deny") => Some("deny"),
        ("elicitation", "Accept") => Some("accept"),
        ("elicitation", "Decline") => Some("decline"),
        _ => None,
    }
}

fn session_sidecar(dir: &Path, session: &str) -> Option<AskSidecar> {
    let mut parts = Path::new(session).components();
    if !matches!(parts.next(), Some(std::path::Component::Normal(_))) || parts.next().is_some() {
        return None;
    }
    parse_sidecar(&dir.join(format!("{session}.json"))).ok()
}

/// Answer id prefix for a value of an enum form elicitation (#15735): `value:<index>`.
const VALUE_PREFIX: &str = "value:";

fn dialog_options(ask: &AskSidecar) -> Vec<(String, String)> {
    let declared = ask.ask.as_ref().map(|ask| ask.options.as_slice()).unwrap_or_default();
    let values = enum_values(ask);
    let picks = values
        .iter()
        .enumerate()
        .map(|(index, value)| (format!("{VALUE_PREFIX}{index}"), value.clone()));
    let closed = declared[values.len()..]
        .iter()
        .filter(|option| values.is_empty() || option.label == "Decline")
        .filter_map(|option| Some((option_id(&ask.kind, &option.label)?.to_string(), option.label.clone())));
    picks.chain(closed).collect()
}

/// The enum values an elicitation offers as picks: only when the declared options open with
/// exactly those values, so a sidecar that disagrees with itself offers no value at all.
fn enum_values(ask: &AskSidecar) -> &[String] {
    let declared = ask.ask.as_ref().map(|ask| ask.options.as_slice()).unwrap_or_default();
    let values = ask.detail.as_ref().map(|detail| detail.values.as_slice()).unwrap_or_default();
    let agrees = ask.kind == "elicitation"
        && values.len() <= declared.len()
        && values.iter().zip(declared).all(|(value, option)| *value == option.label);
    if agrees { values } else { &[] }
}

/// Keys that fill an enum form's one field with value `index` and submit Accept, as measured on
/// Claude Code 2.1.83 (#15735): the form opens on the field row; Backspace unsets it so the list
/// cursor starts on the first value, Right expands the list, Down moves, Space selects and
/// collapses, Down moves to Accept, Enter submits.
fn enum_keys(index: usize) -> Vec<&'static str> {
    let mut keys = vec!["Backspace", "Right"];
    keys.extend(std::iter::repeat_n("Down", index));
    keys.extend(["Space", "Down", "Enter"]);
    keys
}

/// What the open sidecar means for the phone while the pane is blocked.
#[derive(Debug, PartialEq)]
pub(crate) enum OpenPrompt {
    /// No sidecar describes the block: only the screen can say what is asked.
    Unknown,
    /// An AskUserQuestion, with the question card built from the sidecar (None when the sidecar
    /// names no tool_use_id). An ordinary ask's transcript carries the same card; a Code Mode REPL
    /// script writes no AskUserQuestion row, so the mirror shows this one instead (#15696).
    Question(Option<serde_json::Value>),
    /// A permission or elicitation dialog, as the hub's `prompt` object.
    Dialog(serde_json::Value),
}

/// The transcript-shaped AskUserQuestion block for a sidecar's questions, parsed by the same code
/// that reads a transcript tool_use, so the phone renders and answers it as the usual question card.
fn question_block(id: &str, questions: &[AskQuestion]) -> Option<serde_json::Value> {
    let input = serde_json::json!({"questions": questions});
    let ask = crate::chat::parse_ask_questions(&input)?;
    let text = ask.first().map(|question| question.question.clone()).unwrap_or_default();
    Some(serde_json::json!({"kind": "tool", "text": text, "tool": "AskUserQuestion",
        "tool_id": id, "ask": ask}))
}

pub(crate) fn open_prompt(dir: &Path, session: &str) -> OpenPrompt {
    let Some(ask) = session_sidecar(dir, session) else {
        return OpenPrompt::Unknown;
    };
    if !DIALOG_KINDS.contains(&ask.kind.as_str()) {
        if ask.kind == "relay_ask" || ask.questions.is_empty() {
            return OpenPrompt::Unknown;
        }
        let id = ask.tool_use_id.as_deref().filter(|id| !id.is_empty());
        return OpenPrompt::Question(id.and_then(|id| question_block(id, &ask.questions)));
    }
    dialog_prompt(&ask)
}

fn dialog_prompt(ask: &AskSidecar) -> OpenPrompt {
    let options = dialog_options(ask);
    let Some(id) = ask.tool_use_id.as_deref().filter(|id| !id.is_empty() && !options.is_empty())
    else {
        return OpenPrompt::Unknown;
    };
    let detail = ask.detail.clone().unwrap_or_default();
    let body = if ask.kind == "permission" { detail.summary } else { detail.message };
    let text = [body.as_str(), detail.url.as_str()]
        .into_iter()
        .filter(|part| !part.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let title = ask.ask.as_ref().map(|ask| ask.question.as_str()).unwrap_or_default();
    let title: String = crate::panes::redact(title).chars().take(PROMPT_TITLE_MAX).collect();
    OpenPrompt::Dialog(serde_json::json!({
        "id": id,
        "kind": ask.kind,
        "title": title,
        "text": crate::panes::bound_text(&text),
        "options": options
            .iter()
            .map(|(id, label)| serde_json::json!({"id": id, "label": label}))
            .collect::<Vec<_>>(),
        "answerable": true,
        "since": ask.visible_ts.unwrap_or(ask.ts),
    }))
}

#[derive(Debug, PartialEq)]
pub(crate) enum ChoiceOutcome {
    Pressed,
    /// The dialog is gone, replaced, or the pane is no longer blocked: nothing was pressed.
    Stale,
    /// The dialog is live but does not offer this choice: nothing was pressed.
    NotOffered,
    Failed(String),
}

/// Carry out a phone's choice on a permission or elicitation dialog (#15166) with exactly one key:
/// Enter for allow or accept, Escape for deny, decline or cancel; or, for a value of an enum form
/// (#15735), the measured key sequence that picks it and submits Accept. Refuses unless the sidecar
/// still holds `id` and `blocked` still answers true. Never a digit or text.
pub(crate) fn live_choice(
    dir: &Path,
    session: &str,
    id: &str,
    choice: &str,
    blocked: impl FnOnce() -> bool,
    press: impl FnOnce(&[&'static str]) -> Result<(), String>,
) -> ChoiceOutcome {
    let Some(ask) = session_sidecar(dir, session) else {
        return ChoiceOutcome::Stale;
    };
    choice_for(ask, id, choice, blocked, press)
}

fn choice_for(
    ask: AskSidecar,
    id: &str,
    choice: &str,
    blocked: impl FnOnce() -> bool,
    press: impl FnOnce(&[&'static str]) -> Result<(), String>,
) -> ChoiceOutcome {
    let same = !id.is_empty() && ask.tool_use_id.as_deref() == Some(id);
    if !same || !DIALOG_KINDS.contains(&ask.kind.as_str()) {
        return ChoiceOutcome::Stale;
    }
    let offered = choice == "cancel" || dialog_options(&ask).iter().any(|(id, _)| *id == choice);
    if !offered {
        return ChoiceOutcome::NotOffered;
    }
    let keys = match choice {
        "allow" | "accept" => vec!["Enter"],
        "deny" | "decline" | "cancel" => vec!["Escape"],
        _ => match choice.strip_prefix(VALUE_PREFIX).and_then(|index| index.parse::<usize>().ok()) {
            Some(index) if format!("{VALUE_PREFIX}{index}") == choice => enum_keys(index),
            _ => return ChoiceOutcome::NotOffered,
        },
    };
    if !blocked() {
        return ChoiceOutcome::Stale;
    }
    match press(&keys) {
        Ok(()) => ChoiceOutcome::Pressed,
        Err(error) => ChoiceOutcome::Failed(error),
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct AskOption {
    label: String,
    #[serde(default)]
    description: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct OrchAsk {
    project: String,
    session_id: String,
    tool_use_id: Option<String>,
    open: bool,
    visible: bool,
    #[serde(skip_serializing)]
    permission_request: bool,
    kind: String,
    ask: Option<AskDeclared>,
    questions: Vec<AskQuestion>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dialog: Option<serde_json::Value>,
    ts: u64,
    #[serde(skip_serializing)]
    visible_ts: Option<u64>,
}

type AskMap = BTreeMap<PathBuf, OrchAsk>;

fn cwd_project(cwd: &str, bus_dir: &Path, dev_root: &str) -> Option<String> {
    let path = Path::new(cwd);
    if let Ok(relative) = path.strip_prefix(bus_dir.join("worktrees")) {
        let project = relative.components().next()?.as_os_str().to_str()?.trim();
        if !project.is_empty() && !project.starts_with('.') {
            return Some(project.to_string());
        }
    }
    crate::project_of_cwd(cwd, dev_root)
}

fn resolve_project_with(
    ask: &AskSidecar,
    session_rows: &str,
    bus_dir: &Path,
    dev_root: &str,
) -> Option<String> {
    session_rows
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('\t');
            let project = fields.next()?.trim();
            let session_id = fields.next()?.trim();
            (!project.is_empty() && session_id == ask.session_id).then(|| project.to_string())
        })
        .next_back()
        .or_else(|| cwd_project(&ask.cwd, bus_dir, dev_root))
}

fn parse_sidecar(path: &Path) -> Result<AskSidecar, String> {
    let raw = std::fs::read_to_string(path).map_err(|error| error.to_string())?;
    let ask: AskSidecar = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    if path.file_stem().and_then(|name| name.to_str()) != Some(ask.session_id.as_str()) {
        return Err("filename does not match session_id".into());
    }
    if ask.session_id.trim().is_empty() {
        return Err("session_id is required".into());
    }
    Ok(ask)
}

fn read_sidecar(
    path: &Path,
    project_for: impl Fn(&AskSidecar) -> Option<String>,
) -> Result<OrchAsk, String> {
    let ask = parse_sidecar(path)?;
    sidecar_offer(ask, project_for)
}

fn sidecar_offer(
    ask: AskSidecar,
    project_for: impl Fn(&AskSidecar) -> Option<String>,
) -> Result<OrchAsk, String> {
    let dialog = if DIALOG_KINDS.contains(&ask.kind.as_str()) {
        let OpenPrompt::Dialog(prompt) = dialog_prompt(&ask) else {
            return Err("no offered dialog choices".into());
        };
        Some(prompt)
    } else {
        if ask.questions.is_empty() {
            return Err("session_id and questions are required".into());
        }
        None
    };
    let project =
        project_for(&ask).ok_or_else(|| "session and cwd resolve no project".to_string())?;
    Ok(OrchAsk {
        project,
        session_id: ask.session_id,
        tool_use_id: ask.tool_use_id,
        open: true,
        visible: ask.visible_ts.is_some() || ask.event == "PermissionRequest",
        permission_request: ask.event == "PermissionRequest",
        kind: ask.kind,
        // Only the bounded, redacted dialog goes to the webview.
        ask: if dialog.is_none() { ask.ask } else { None },
        questions: if dialog.is_none() { ask.questions } else { Vec::new() },
        dialog,
        ts: ask.ts,
        visible_ts: ask.visible_ts,
    })
}

fn scan_with(
    dir: &Path,
    project_for: impl Fn(&AskSidecar) -> Option<String> + Copy,
    log: impl Fn(String),
) -> Result<AskMap, String> {
    let mut found = AskMap::new();
    let entries = std::fs::read_dir(dir).map_err(|error| error.to_string())?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        match read_sidecar(&path, project_for) {
            Ok(ask) => {
                found.insert(path, ask);
            }
            Err(error) => log(format!("ask ignored path={} error={error}", path.display())),
        }
    }
    Ok(found)
}

fn scan(dir: &Path) -> Result<AskMap, String> {
    let bus_dir = crate::desktop_bus_dir();
    let session_rows =
        std::fs::read_to_string(bus_dir.join("orch-sessions.txt")).unwrap_or_default();
    let dev_root = crate::identity::dev_root().to_string_lossy().into_owned();
    let found = scan_with(
        dir,
        |ask| resolve_project_with(ask, &session_rows, &bus_dir, &dev_root),
        |line| crate::app_trace(&line),
    )?;
    Ok(prune_stale_with(
        found,
        epoch_millis(),
        ask_pane_for_session,
        |line| crate::app_trace(&line),
    ))
}

fn epoch_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn prune_stale_with(
    mut found: AskMap,
    now_ms: u64,
    pane_for: impl Fn(&str) -> Result<Option<String>, String>,
    log: impl Fn(String),
) -> AskMap {
    found.retain(|path, ask| {
        // Without this file nobody can answer from the phone or the chat, so only a clear no removes it.
        if now_ms.saturating_sub(ask.ts) <= STALE_AFTER_MS || !matches!(pane_for(&ask.session_id), Ok(None)) {
            return true;
        }
        match std::fs::remove_file(path) {
            Ok(()) => {
                log(format!(
                    "ask stale removed session={} path={}",
                    ask.session_id,
                    path.display(),
                ));
                false
            }
            Err(error) => {
                log(format!(
                    "ask stale remove failed session={} path={} error={error}",
                    ask.session_id,
                    path.display(),
                ));
                true
            }
        }
    });
    found
}

fn reconcile(previous: &AskMap, current: &AskMap) -> Vec<OrchAsk> {
    let mut events = Vec::new();
    for (path, old) in previous {
        if current.get(path) != Some(old)
            && current.get(path).is_none_or(|ask| {
                ask.project != old.project
                    || ask.session_id != old.session_id
                    || ask.tool_use_id != old.tool_use_id
            })
        {
            let mut closed = old.clone();
            closed.open = false;
            events.push(closed);
        }
    }
    for (path, ask) in current {
        if previous.get(path) != Some(ask) {
            events.push(ask.clone());
        }
    }
    events
}

fn emit(window: &tauri::Window, ask: OrchAsk) -> bool {
    crate::app_trace(&format!(
        "ask received: project={} session={} tool={} open={} visible={}",
        ask.project,
        ask.session_id,
        ask.tool_use_id.as_deref().unwrap_or("null"),
        ask.open,
        ask.visible,
    ));
    if ask.open && ask.visible {
        crate::app_trace(&format!(
            "ask visible session={} via=permission-request ts={}",
            ask.session_id,
            ask.visible_ts.unwrap_or_else(epoch_millis),
        ));
    }
    window.emit("orch-ask", ask).is_ok()
}

fn ask_emitter(window: tauri::Window) -> tokio::sync::mpsc::UnboundedSender<OrchAsk> {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<OrchAsk>();
    tauri::async_runtime::spawn(async move {
        while let Some(ask) = rx.recv().await {
            if !emit(&window, ask) {
                crate::app_trace("ask emit failed");
            }
        }
    });
    tx
}

#[tauri::command]
pub fn ask_watch(window: tauri::Window) -> Result<(), String> {
    let dir = crate::desktop_bus_dir().join("asks");
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let replay = scan(&dir)?;
    let emit_tx = ask_emitter(window);
    for ask in replay.values().cloned() {
        if emit_tx.send(ask).is_err() {
            return Err("failed to emit orch-ask replay".into());
        }
    }
    if WATCHING.swap(true, Ordering::SeqCst) {
        return Ok(());
    }

    let (tx, rx) = std::sync::mpsc::channel();
    // Rule 8: the same platform-driven boundary as the file watcher (#6448).
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        crate::guard_boundary("notify asks watcher callback", || {
            if event.is_ok() {
                let _ = tx.send(());
            }
        });
    })
    .map_err(|error| {
        WATCHING.store(false, Ordering::SeqCst);
        error.to_string()
    })?;
    watcher
        .watch(&dir, notify::RecursiveMode::NonRecursive)
        .map_err(|error| {
            WATCHING.store(false, Ordering::SeqCst);
            error.to_string()
        })?;

    std::thread::spawn(move || {
        let mut known = replay;
        loop {
            match rx.recv_timeout(Duration::from_secs(1)) {
                Ok(()) => {
                    std::thread::sleep(Duration::from_millis(20));
                    while rx.try_recv().is_ok() {}
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
            let Ok(current) = scan(&dir) else { continue };
            let changes = reconcile(&known, &current);
            known = current;
            if changes.into_iter().any(|ask| emit_tx.send(ask).is_err()) {
                break;
            }
        }
        drop(watcher);
        WATCHING.store(false, Ordering::SeqCst);
    });
    Ok(())
}

fn pane_for_session(raw: &str, session_id: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    value
        .get("result")?
        .get("agents")?
        .as_array()?
        .iter()
        .filter(|agent| {
            agent
                .get("agent_session")
                .and_then(|session| session.get("kind"))
                .and_then(|kind| kind.as_str())
                == Some("id")
                && agent
                    .get("agent_session")
                    .and_then(|session| session.get("value"))
                    .and_then(|value| value.as_str())
                    == Some(session_id)
        })
        .filter_map(|agent| agent.get("pane_id").and_then(|pane| pane.as_str()))
        .next_back()
        .map(str::to_string)
}

fn live_pane_for_session(session_id: &str) -> Option<String> {
    ask_pane_for_session(session_id).ok().flatten()
}

/// Ok(None): herdr knows no such session. Err: herdr was late or gave no list, which says nothing about it.
fn ask_pane_for_session(session_id: &str) -> Result<Option<String>, String> {
    let output = crate::identity_env::command("herdr")
        .args(["agent", "list"])
        .env("PATH", crate::terminal_path())
        .output_within(crate::bounded::HERDR)
        .map_err(|error| error.to_string())?;
    pane_in_list(&String::from_utf8_lossy(&output.stdout), session_id)
}

fn pane_in_list(raw: &str, session_id: &str) -> Result<Option<String>, String> {
    let value: serde_json::Value = serde_json::from_str(raw.trim()).map_err(|error| error.to_string())?;
    if !value["result"]["agents"].is_array() {
        return Err("herdr gave no agent list".into());
    }
    Ok(pane_for_session(raw, session_id))
}

#[tauri::command]
pub fn ask_target(session_id: String) -> Option<String> {
    live_pane_for_session(session_id.trim())
}

/// Code Mode's inner tool calls carry a repl_ id even when the transcript has no question row.
pub(crate) fn repl_question(id: &str) -> bool {
    id.starts_with("repl_")
}

const STALE_PROMPT: &str = "The terminal prompt changed. Nothing was sent.";

// Record only the checks already made. A second pane or disk read could describe
// a different prompt. Never write screen, question, dialog or answer text to the log.
struct PromptTrace {
    context: String,
    stage: &'static str,
    status: String,
    sidecar: String,
    screen: String,
    /// The row the picker's cursor stands on, counted from its first choice.
    cursor: usize,
}

impl PromptTrace {
    fn new(generation: u64, session: &str, tool: Option<&str>) -> Self {
        Self {
            context: format!("session={session} tool={} generation={generation}", tool.unwrap_or("null")),
            stage: "initial",
            status: "unread".into(),
            sidecar: "sidecar=unread".into(),
            screen: "screen=unread".into(),
            cursor: 0,
        }
    }

    fn observe(&mut self, ask: &AskSidecar) {
        self.sidecar = format!(
            "sidecar_tool={:?} ask_ts={} visible={} visible_ts={:?} kind={:?} event={:?} questions={}",
            ask.tool_use_id, ask.ts, ask.visible_ts.is_some() || ask.event == "PermissionRequest",
            ask.visible_ts, ask.kind, ask.event, ask.questions.len(),
        );
    }

    fn line(&self, reason: &str) -> String {
        format!("ask stale reason={reason} stage={} {} status={} {} {}",
            self.stage, self.context, self.status, self.sidecar, self.screen)
    }

    fn stale(&self, reason: &str) -> String {
        crate::app_trace(&self.line(reason));
        STALE_PROMPT.into()
    }
}

/// Check the seat, worktree and harness session, including after the uncached pane lookup.
fn prompt_pane(
    generation: u64,
    session: &str,
    trace: &mut PromptTrace,
) -> Result<(crate::ChatBinding, String), String> {
    let binding = crate::live_chat_binding(generation)?;
    if binding.session_id != session {
        return Err(trace.stale("binding-session"));
    }
    if !binding.current() {
        return Err(trace.stale("binding-not-current"));
    }
    let (status, reported) = crate::herdr::agent_status_and_session(&binding.pane);
    trace.status = status.clone().unwrap_or_else(|| "missing".into());
    if reported.as_deref() != Some(session) {
        return Err(trace.stale(&format!("herdr-session reported={reported:?}")));
    }
    if crate::live_chat_binding(generation)? != binding {
        return Err(trace.stale("binding-after-lookup"));
    }
    Ok((binding, status.ok_or_else(|| trace.stale("herdr-status-missing"))?))
}

#[tauri::command]
pub(crate) async fn chat_prompt_screen(generation: u64, session_id: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut trace = PromptTrace::new(generation, &session_id, None);
        trace.stage = "preview";
        let (binding, status) = prompt_pane(generation, &session_id, &mut trace)?;
        if status != "blocked" {
            return Err(trace.stale("preview-not-blocked"));
        }
        let raw = crate::panes::visible_screen(&binding.pane);
        trace.screen = format!("screen=preview bytes={}", raw.len());
        trace.stage = "preview-recheck";
        let (current, status) = prompt_pane(generation, &session_id, &mut trace)?;
        if current != binding {
            return Err(trace.stale("preview-binding-changed"));
        }
        if status != "blocked" {
            return Err(trace.stale("preview-status-changed"));
        }
        Ok(crate::panes::screen_lines(&raw))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatPromptAnswer {
    generation: u64,
    project: String,
    session_id: String,
    tool_id: Option<String>,
    ts: u64,
    questions: Vec<AskQuestion>,
    dialog: Option<serde_json::Value>,
    choice: Option<String>,
    answers: Option<Vec<AskAnswer>>,
}

impl ChatPromptAnswer {
    // A replacement may reuse an elicitation id but reorder its enum. Check the whole
    // offer, even for a numeric pick, and the hook timestamp for older anonymous pickers.
    fn mismatch(&self, ask: &OrchAsk) -> Option<&'static str> {
        if self.project != ask.project { return Some("offer-project"); }
        if self.session_id != ask.session_id { return Some("offer-session"); }
        if self.tool_id != ask.tool_use_id { return Some("offer-tool"); }
        if self.ts != ask.ts { return Some("offer-timestamp"); }
        if self.questions != ask.questions { return Some("offer-questions"); }
        if self.dialog != ask.dialog { return Some("offer-dialog"); }
        if ask.kind == "relay_ask" { return Some("offer-relay"); }
        None
    }

    fn trace(&self) -> PromptTrace {
        let mut trace = PromptTrace::new(self.generation, &self.session_id, self.tool_id.as_deref());
        trace.context.push_str(&format!(" request_ts={}", self.ts));
        trace
    }
}

fn send_prompt_answer(
    dir: &Path,
    mut request: ChatPromptAnswer,
    current: impl FnOnce(&mut PromptTrace) -> Result<(OrchAsk, VisibilityProof), String>,
    send: impl FnOnce(String) -> Result<(), String>,
    press: impl FnOnce(&[&'static str]) -> Result<(), String>,
) -> Result<(), String> {
    let session = &request.session_id;
    let id = request.tool_id.as_deref();
    let mut trace = request.trace();
    match (request.answers.take(), request.choice.take(), &request.dialog) {
        (Some(answers), None, None) => {
            let ask = session_sidecar(dir, session).ok_or_else(|| trace.stale("answer-sidecar-read"))?;
            trace.observe(&ask);
            let count = answers.len();
            let keys = answer_keys_for(ask, id, answers)
                .map_err(|reason| trace.stale(&format!("{reason} answers={count}")))?;
            if keys.is_empty() {
                return Err("Choose an offered answer.".into());
            }
            let (ask, proof) = current(&mut trace)?;
            if let Some(reason) = request.mismatch(&ask) {
                return Err(trace.stale(reason));
            }
            // The answer sequence always starts on question one. A user may have
            // inspected a later tab in Terminal before switching back to Chat.
            let tab = match proof {
                VisibilityProof::Hook => 0,
                VisibilityProof::Screen(tab) => tab,
            };
            // The keys count from the first choice. In the box for own words Left only moves in the text, and words that
            // are still there would stand before the new ones: Ctrl-U takes them out.
            let own_words = ask.questions.get(tab).is_some_and(|question| trace.cursor == question.options.len());
            let clear = if own_words { "\x15" } else { "" };
            send(format!("{clear}{}{}{keys}", "\x1b[A".repeat(trace.cursor), "\x1b[D".repeat(tab)))
        }
        (None, Some(choice), Some(_)) if choice != "cancel" => {
            let id = id.ok_or_else(|| trace.stale("dialog-id-missing"))?;
            let ask = session_sidecar(dir, session).ok_or_else(|| trace.stale("dialog-sidecar-read"))?;
            trace.observe(&ask);
            if ask.kind == "permission" {
                let (live, proof) = current(&mut trace)?;
                let VisibilityProof::Screen(cursor) = proof else { return Err(trace.stale("permission-proof")); };
                if let Some(reason) = request.mismatch(&live) { return Err(trace.stale(reason)); }
                let index = live.dialog.as_ref().and_then(|dialog| dialog["options"].as_array())
                    .and_then(|rows| rows.iter().position(|row| row["id"] == choice))
                    .ok_or("That choice is unavailable.")?;
                let arrow = if index < cursor { "\x1b[A" } else { "\x1b[B" };
                return send(arrow.repeat(index.abs_diff(cursor)) + "\r");
            }
            let mut reason = Some("dialog-sidecar");
            let blocked = || {
                match current(&mut trace) {
                    Ok((ask, _)) => {
                        reason = request.mismatch(&ask);
                        reason.is_none()
                    }
                    Err(error) => {
                        // A stale pane or sidecar was already logged by the failed check.
                        reason = (error != STALE_PROMPT).then_some("dialog-recheck");
                        false
                    }
                }
            };
            match choice_for(ask, id, &choice, blocked, press) {
                ChoiceOutcome::Pressed => Ok(()),
                ChoiceOutcome::Stale => Err(reason.map_or_else(|| STALE_PROMPT.into(), |why| trace.stale(why))),
                ChoiceOutcome::NotOffered => Err("That choice is unavailable.".into()),
                ChoiceOutcome::Failed(error) => Err(error),
            }
        }
        _ => Err("Choose an offered answer.".into()),
    }
}

#[derive(Debug, PartialEq)]
enum VisibilityProof {
    Hook,
    Screen(usize),
}

fn recent_picker_rows(pane: &str, lines: usize) -> String {
    let gate = crate::pane_access::gate(pane);
    let _held = crate::lock_or_recover(&gate);
    crate::identity_env::command("herdr")
        .args(["pane", "read", pane, "--source", "recent", "--lines"])
        .arg(lines.to_string())
        .args(["--format", "text"])
        .env("PATH", crate::terminal_path())
        .stdin(std::process::Stdio::null())
        .output_within(crate::bounded::HERDR)
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
        .unwrap_or_default()
}

// Claude Code adds a box gutter to every wrapped question row and a cursor to the active choice.
fn picker_layout(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, '\u{2500}'..='\u{257f}' | '❯')
}

fn compact(text: &str) -> String {
    text.chars().filter(|&ch| !picker_layout(ch)).collect()
}

// Navigation hints can wrap across three rows in a narrow pane. On the row for own words Enter submits instead of selects.
fn picker_footer(rows: &[&str]) -> Option<std::ops::Range<usize>> {
    for start in (0..rows.len()).rev() {
        let mut hint = String::new();
        for (offset, row) in rows[start..].iter().take(3).enumerate() {
            hint.push_str(&compact(row).to_ascii_lowercase());
            if hint.split('·').any(|key| matches!(key, "entertoselect" | "spacetoselect" | "entertosubmit")) {
                return Some(start..start + offset + 1);
            }
        }
    }
    None
}

fn picker_body(recent: &str) -> Result<Vec<&str>, &'static str> {
    let mut rows: Vec<_> = recent.lines().map(str::trim).filter(|row| !row.is_empty()).collect();
    // Pane status and shell rows below the newest selection hint are outside the picker.
    rows.truncate(picker_footer(&rows).ok_or("footer")?.start);
    let lower = picker_footer(&rows).map_or(0, |previous| previous.end);
    let body = &rows[lower..];
    let first = body.iter().rposition(|row| matches!(numbered_option(row), Some((1, _))))
        .ok_or("first-option")?;
    // Walk back from option one so a wrapped tab strip or an "Ask …" description
    // cannot cut the question short. Older plain pickers have no gutter.
    let title = &body[..first];
    let gutter = title.iter().rev().take_while(|row| row.starts_with(['╭', '│', '┃', '╰'])).count();
    let start = if gutter > 0 {
        first - gutter
    } else {
        title.iter().rposition(|row| row.starts_with("Ask ")).map_or(0, |i| i + 1)
    };
    Ok(rows.split_off(lower + start))
}

pub(crate) fn numbered_option(row: &str) -> Option<(usize, &str)> {
    let (number, label) = row.trim_start_matches(picker_layout).split_once('.')?;
    let index = number.parse().ok()?;
    Some((index, label.trim_start_matches(picker_layout).trim_start_matches(['☐', '☑', '◯', '○'])))
}

/// The screen's rows, without the session-name rule Claude Code draws under a dialog.
pub(crate) fn dialog_rows(screen: &str) -> Vec<&str> {
    let mut rows: Vec<_> = screen.lines().map(str::trim_end).filter(|row| !row.is_empty()).collect();
    while rows.last().is_some_and(|row| row.starts_with("────")) { rows.pop(); }
    rows
}

// PermissionRequest supplies identity and command, but Claude chooses the rows at render time.
// Read only the final, numbered dialog. Never interpret transcript lines as permission choices.
pub(crate) fn permission_rows(screen: &str) -> Option<(serde_json::Value, usize)> {
    let rows = dialog_rows(screen);
    let footer = rows.iter().rposition(|row| row.to_ascii_lowercase().contains("esc to cancel"))?;
    if footer + 1 != rows.len() { return None; }
    let first = rows[..footer].iter().rposition(|row| matches!(numbered_option(row), Some((1, _))))?;
    if first == 0 || !rows[first - 1].ends_with('?') { return None; }
    // Claude folds long paths right up to the pane margin, even in the middle of a word.
    let width = rows[..first].iter().rev().find(|line| line.starts_with("────"))
        .map(|line| line.chars().count());
    let mut hard_wrap = false;
    let mut labels = Vec::<String>::new();
    let mut selected = None;
    for line in &rows[first..footer] {
        let row = line.trim_start();
        if let Some((number, label)) = numbered_option(row) {
            if number != labels.len() + 1 || label.is_empty() { return None; }
            if row.starts_with('❯') && selected.replace(labels.len()).is_some() { return None; }
            labels.push(label.to_owned());
        } else {
            let label = labels.last_mut()?;
            if !hard_wrap { label.push(' '); }
            label.push_str(row);
        }
        hard_wrap = width == Some(line.chars().count() + 1)
            && row.split_whitespace().last().is_some_and(|word| word.contains('/'));
    }
    if labels.len() < 2 || !labels[0].starts_with("Yes") { return None; }
    let options: Vec<_> = labels.iter().enumerate().map(|(index, label)| {
        serde_json::json!({"id": format!("permission:{index}"), "label": crate::panes::bound_text(label)})
    }).collect();
    Some((options.into(), selected?))
}

fn permission_screen(pane: &str, trace: &mut PromptTrace) -> Result<(serde_json::Value, usize), String> {
    let raw = crate::panes::visible_screen(pane);
    trace.screen = format!("source=visible permission bytes={}", raw.len());
    let parsed = permission_rows(&raw).ok_or_else(|| trace.stale("permission-screen"))?;
    if !matches!(crate::herdr::pane_scroll(pane, None), Ok(scroll) if scroll.offset_from_bottom == 0) {
        return Err(trace.stale("permission-scroll"));
    }
    Ok(parsed)
}

#[tauri::command]
pub(crate) async fn chat_permission_options(generation: u64, session_id: String) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut trace = PromptTrace::new(generation, &session_id, None);
        trace.stage = "permission-preview";
        let (binding, status) = prompt_pane(generation, &session_id, &mut trace)?;
        if status != "blocked" { return Err(trace.stale("permission-status")); }
        let (options, _) = permission_screen(&binding.pane, &mut trace)?;
        if prompt_pane(generation, &session_id, &mut trace)? != (binding, status) {
            return Err(trace.stale("permission-changed"));
        }
        Ok(options)
    }).await.map_err(|error| error.to_string())?
}

fn picker_labels_match(rows: &[&str], options: &[AskOption]) -> bool {
    let mut lines = rows.iter().copied().peekable();
    !options.is_empty() && options.iter().enumerate().all(|(i, option)| {
        let Some((number, text)) = lines.by_ref().find_map(numbered_option) else { return false };
        if number != i + 1 { return false; }
        let label = compact(&option.label);
        let mut actual = compact(text);
        // Join only continuations of this label, never a later option.
        while actual.len() < label.len() && label.starts_with(&actual) {
            let Some(line) = lines.next_if(|line| numbered_option(line).is_none()) else { return false };
            actual.push_str(&compact(line));
        }
        !label.is_empty() && actual == label
    })
}

fn picker_cursor(rows: &[&str]) -> usize {
    rows.iter().find(|row| row.trim_start().starts_with('❯')).and_then(|row| numbered_option(row)).map_or(0, |(number, _)| number.saturating_sub(1))
}

// Only a question and its own numbered labels in the same tab count. The
// descriptions wrap freely and can mention labels from other questions.
fn picker_tab(rows: &[&str], questions: &[AskQuestion]) -> Result<usize, &'static str> {
    let first = rows.iter().position(|row| matches!(numbered_option(row), Some((1, _))))
        .ok_or("screen-question")?;
    let title = compact(&rows[..first].join(""));
    let mut matched_title = false;
    let mut tab = None;
    for (index, question) in questions.iter().enumerate() {
        let expected = compact(&question.question);
        if expected.is_empty() || title != expected { continue; }
        matched_title = true;
        if picker_labels_match(&rows[first..], &question.options) {
            if tab.is_some() { return Err("screen-ambiguous-tab"); }
            tab = Some(index);
        }
    }
    tab.ok_or(if matched_title { "screen-option" } else { "screen-question" })
}

/// PreToolUse can precede the picker. Herdr may report working or even done
/// while Claude Code is waiting for an answer.
fn check_visibility(
    ask: &OrchAsk,
    status: &str,
    recent: impl FnOnce(usize) -> String,
    offset_from_bottom: impl FnOnce() -> Option<u64>,
    trace: &mut PromptTrace,
) -> Result<VisibilityProof, &'static str> {
    if status == "blocked" && ask.visible && ask.kind != "AskUserQuestion" {
        return Ok(VisibilityProof::Hook);
    }
    let nested = ask.tool_use_id.as_deref().is_some_and(repl_question);
    let confirmed = ask.visible && ask.kind == "AskUserQuestion";
    let eligible = match status {
        "blocked" => true,
        "working" => nested || confirmed,
        "done" => confirmed,
        _ => false,
    };
    if !eligible { return Err("visibility-status"); }
    if ask.dialog.is_some() {
        return Err("visibility-dialog");
    }
    if ask.questions.is_empty() { return Err("visibility-no-question"); }
    // #17046: even a confirmed picker can extend above a short viewport.
    let raw = recent(120);
    let body = picker_body(&raw);
    let result = body.as_deref().map_err(|_| "screen-question")
        .and_then(|rows| picker_tab(rows, &ask.questions));
    let title_match = result.is_ok() || result == Err("screen-option");
    let option_match = result.is_ok();
    trace.screen = format!(
        "screen={} source=recent bytes={} lines={} picker_lines={} title_match={title_match} option_match={option_match} tab={:?}",
        if option_match { "matched" } else { "mismatch" },
        raw.len(), raw.lines().count(), body.as_ref().map_or(0, Vec::len), result.as_ref().ok(),
    );
    if raw.trim().is_empty() { return Err("screen-empty"); }
    if let Err(missing) = body {
        trace.screen.push_str(&format!(" missing={missing}"));
    }
    let tab = result?;
    trace.cursor = picker_cursor(body.as_deref().unwrap_or_default());
    // The history includes rows outside the viewport. Never send while the user is scrolled up.
    match offset_from_bottom() {
        Some(0) => Ok(VisibilityProof::Screen(tab)),
        Some(_) => Err("screen-scrolled"),
        None => Err("screen-scroll-unavailable"),
    }
}

// An idle pane can retain an old picker in history. Only the current viewport
// can confirm a pending PermissionRequest, with the selection hint still last.
fn check_idle_picker(
    ask: &OrchAsk,
    visible: impl FnOnce() -> String,
    offset: impl FnOnce() -> Option<u64>,
    trace: &mut PromptTrace,
) -> Result<VisibilityProof, &'static str> {
    if !ask.permission_request || !ask.visible || ask.kind != "AskUserQuestion"
        || ask.dialog.is_some() || ask.tool_use_id.as_deref().is_none_or(|id| id.trim().is_empty())
    {
        return Err("visibility-status");
    }
    let screen = visible();
    // Under the picker Claude Code draws a rule with the session's name.
    let rows: Vec<_> = dialog_rows(&screen).into_iter().map(str::trim).filter(|row| !row.is_empty()).collect();
    trace.screen = format!("source=visible lines={}", rows.len());
    if picker_footer(&rows).is_none_or(|footer| footer.end != rows.len()) {
        return Err("screen-footer");
    }
    let body = picker_body(&screen).map_err(|_| "screen-question")?;
    let tab = picker_tab(&body, &ask.questions)?;
    trace.cursor = picker_cursor(&body);
    match offset() {
        Some(0) => Ok(VisibilityProof::Screen(tab)),
        Some(_) => Err("screen-scrolled"),
        None => Err("screen-scroll-unavailable"),
    }
}

/// An open question whose note is gone can't be answered from the phone or the chat. The note is written
/// again from the transcript's question, only while that picker is live on the screen and untouched.
pub(crate) fn restore_note(
    dir: &Path,
    project: &str,
    session: &str,
    cwd: &Path,
    block: &serde_json::Value,
    screen: impl FnOnce() -> String,
    offset: impl FnOnce() -> Option<u64>,
) -> Result<(), &'static str> {
    if session_sidecar(dir, session).is_some() { return Err("note-open"); }
    let now = epoch_millis();
    let note = serde_json::json!({"session_id": session, "project": project, "cwd": cwd, "tool_use_id": block["tool_id"],
        "kind": "AskUserQuestion", "questions": block["ask"], "event": "PermissionRequest", "visible_ts": now, "ts": now});
    let ask: AskSidecar = serde_json::from_value(note.clone()).map_err(|_| "note-shape")?;
    let ask = sidecar_offer(ask, |_| Some(project.into())).map_err(|_| "note-empty")?;
    let screen = screen();
    // The keys for an answer count from the first choice of the first question.
    let untouched = dialog_rows(&screen).iter().any(|row| row.trim_start().starts_with('❯') && matches!(numbered_option(row), Some((1, _))));
    let mut trace = PromptTrace::new(0, session, ask.tool_use_id.as_deref());
    match check_idle_picker(&ask, || screen, offset, &mut trace)? {
        VisibilityProof::Screen(0) if untouched => {}
        _ => return Err("picker-touched"),
    }
    let path = dir.join(format!("{session}.json"));
    let part = dir.join(format!(".{session}.{}.tmp", std::process::id()));
    std::fs::write(&part, note.to_string()).and_then(|()| std::fs::rename(&part, &path)).map_err(|_| "note-write")?;
    crate::app_trace(&format!("ask note restored session={session}"));
    Ok(())
}

fn check_pane_visibility(
    ask: &OrchAsk,
    status: &str,
    pane: &str,
    trace: &mut PromptTrace,
) -> Result<VisibilityProof, &'static str> {
    if status == "idle" {
        return check_idle_picker(
            ask, || crate::panes::visible_screen(pane),
            || crate::herdr::pane_scroll(pane, None).ok().map(|scroll| scroll.offset_from_bottom),
            trace,
        );
    }
    check_visibility(
        ask, status,
        |lines| recent_picker_rows(pane, lines),
        || crate::herdr::pane_scroll(pane, None).ok().map(|scroll| scroll.offset_from_bottom),
        trace,
    )
}

/// Read-only counterpart of the screen check for a scratch pane without a Chat binding.
#[cfg(debug_assertions)]
pub fn probe_picker(pane: &str, path: &Path) -> Result<String, String> {
    let raw = parse_sidecar(path)?;
    let mut trace = PromptTrace::new(0, &raw.session_id, raw.tool_use_id.as_deref());
    trace.stage = "drill";
    trace.observe(&raw);
    let offer = |sidecar| sidecar_offer(sidecar, |ask| Some(ask.project.clone()));
    let ask = offer(raw)?;
    // Scratch panes may have no agent report. Only this read-only debug probe
    // accepts an explicit status, and its trace distinguishes that mode.
    let override_status = std::env::var("TRANTOR_DRILL_STATUS").ok().filter(|s| !s.trim().is_empty());
    let reported = if let Some(status) = override_status {
        trace.stage = "drill-status-override";
        trace.status = status;
        None
    } else {
        let report = crate::herdr::agent_status_and_session(pane);
        trace.status = report.0.clone().unwrap_or_else(|| "missing".into());
        if report.1.as_deref() != Some(&ask.session_id) {
            return Err(trace.line("herdr-session"));
        }
        Some(report)
    };
    let status = trace.status.clone();
    let proof = check_pane_visibility(&ask, &status, pane, &mut trace)
        .map_err(|reason| trace.line(reason))?;
    if reported.is_some_and(|before| crate::herdr::agent_status_and_session(pane) != before) {
        return Err(trace.line("screen-binding-changed"));
    }
    if offer(parse_sidecar(path)?)? != ask {
        return Err(trace.line("screen-sidecar-changed"));
    }
    Ok(format!("ask drill proof={proof:?} stage={} {} status={} {} {}",
        trace.stage, trace.context, trace.status, trace.sidecar, trace.screen))
}

#[tauri::command]
pub(crate) async fn chat_prompt_answer(request: ChatPromptAnswer) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let generation = request.generation;
        let binding = crate::live_chat_binding(generation)?;
        if request.project != binding.project {
            return Err(request.trace().stale("request-project"));
        }
        if request.session_id != binding.session_id {
            return Err(request.trace().stale("request-session"));
        }
        let bus = crate::desktop_bus_dir();
        let dir = bus.join("asks");
        let current = |trace: &mut PromptTrace| {
            trace.stage = "answer";
            let (live, status) = prompt_pane(generation, &binding.session_id, trace)?;
            if live != binding {
                return Err(trace.stale("answer-binding-changed"));
            }
            let rows = std::fs::read_to_string(bus.join("orch-sessions.txt")).unwrap_or_default();
            let root = crate::identity::dev_root();
            let read = |trace: &mut PromptTrace| {
                let path = dir.join(format!("{}.json", live.session_id));
                let raw = parse_sidecar(&path).map_err(|_| trace.stale("sidecar-read"))?;
                trace.observe(&raw);
                sidecar_offer(raw, |ask| resolve_project_with(ask, &rows, &bus, &root.to_string_lossy()))
                    .map_err(|why| trace.stale(&format!("sidecar-invalid detail={why:?}")))
            };
            let mut ask = read(trace)?;
            let mut options = None;
            let proof = if ask.kind == "permission" {
                if status != "blocked" || !ask.permission_request || !ask.visible {
                    return Err(trace.stale("permission-status"));
                }
                let (rows, cursor) = permission_screen(&live.pane, trace)?;
                options = Some(rows);
                VisibilityProof::Screen(cursor)
            } else {
                check_pane_visibility(&ask, &status, &live.pane, trace)
                    .map_err(|reason| trace.stale(reason))?
            };
            // The screen read is a separate herdr round trip. Recheck both sources
            // before a delayed read can authorize a replacement.
            if matches!(proof, VisibilityProof::Screen(_)) {
                trace.stage = "screen-recheck";
                let (again, after) = prompt_pane(generation, &live.session_id, trace)?;
                if again != live {
                    return Err(trace.stale("screen-binding-changed"));
                }
                if after != status {
                    return Err(trace.stale(&format!("screen-status-changed before={status}")));
                }
                if read(trace)? != ask {
                    return Err(trace.stale("screen-sidecar-changed"));
                }
            }
            crate::live_chat_binding(generation)?;
            if let (Some(rows), Some(dialog)) = (options, ask.dialog.as_mut()) {
                dialog["options"] = rows;
            }
            Ok((ask, proof))
        };
        send_prompt_answer(
            &dir,
            request,
            current,
            |keys| crate::ask_type::type_answer(&binding.pane, &keys),
            |keys| crate::panes::press_keys(&binding.pane, keys),
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

fn answer_session_with(
    session_id: &str,
    data: &str,
    pane_for: impl Fn(&str) -> Option<String>,
    send: impl Fn(&str, &str) -> Result<(), String>,
) -> Result<(), String> {
    let pane = pane_for(session_id)
        .ok_or_else(|| "No pane hosts this session — answer it in its terminal.".to_string())?;
    send(&pane, data)
}

fn answer_session_blocking(session_id: String, data: String) -> Result<(), String> {
    answer_session_with(
        session_id.trim(),
        &data,
        live_pane_for_session,
        |pane, text| crate::ask_answer(pane.to_string(), text.to_string()),
    )
}

#[tauri::command]
pub async fn ask_answer_session(session_id: String, data: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || answer_session_blocking(session_id, data))
        .await
        .map_err(|error| format!("question answer task failed: {error}"))?
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AskDrillSession {
    workspace: String,
    pane: String,
    agent: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AskDrillProbe {
    session_id: Option<String>,
    sidecar_exists: bool,
    sidecar_ts: Option<u64>,
    transcript_lines: usize,
    trace_seen: bool,
    open_events: usize,
    webview_event_ts: Option<u64>,
    card_mount_ts: Option<u64>,
    picker_visible: bool,
    buttons_enabled_ts: Option<u64>,
    answer_clicked_ts: Option<u64>,
    answer_resolved_ts: Option<u64>,
    answer_rejected: Option<String>,
    tool_result_matches: bool,
    pane_advanced: bool,
}

/// Drill Mode (#6800) stages its guided pass on a disposable `drill-*` project; the same prefix
/// rule the frontend refuses everything else by (drillSteps.ts).
const DRILL_MODE_PROJECT_PREFIX: &str = "drill-";

/// Every ask-drill command needs TRANTOR_ASK_DRILL set at launch. The variable either names the
/// project the headless drill runs on, or any value arms Drill Mode's own disposable `drill-`
/// stages. A real project never gets a drill session.
fn drill_enabled(project: &str) -> Result<(), String> {
    drill_enabled_with(project, std::env::var("TRANTOR_ASK_DRILL").ok().as_deref())
}

fn drill_enabled_with(project: &str, env: Option<&str>) -> Result<(), String> {
    let Some(expected) = env.map(str::trim).filter(|v| !v.is_empty()) else {
        return Err("ask drill is disabled (TRANTOR_ASK_DRILL not set)".into());
    };
    let is_stage = project.len() > DRILL_MODE_PROJECT_PREFIX.len()
        && project.starts_with(DRILL_MODE_PROJECT_PREFIX);
    if is_stage || expected == project {
        Ok(())
    } else {
        Err("ask drill is disabled for this project".into())
    }
}

fn herdr_output(args: &[&str], cwd: &Path) -> Result<serde_json::Value, String> {
    let output = crate::identity_env::command("herdr")
        .args(args)
        .current_dir(cwd)
        .env("PATH", crate::terminal_path())
        .output_at_last("preparing the drill")
        .map_err(|error| format!("herdr {}: {error}", args.join(" ")))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("herdr {}: {}", args.join(" "), stderr.trim()));
    }
    serde_json::from_str(stdout.trim())
        .map_err(|error| format!("herdr {} returned invalid JSON: {error}", args.join(" ")))
}

fn workspace_ids(value: &serde_json::Value) -> Option<(String, String)> {
    let result = value.get("result")?;
    let workspace = result
        .get("workspace")?
        .get("workspace_id")?
        .as_str()?
        .to_string();
    let pane = result
        .get("root_pane")?
        .get("pane_id")?
        .as_str()?
        .to_string();
    Some((workspace, pane))
}

fn close_workspace(workspace: &str, cwd: &Path) {
    let _ = herdr_output(&["workspace", "close", workspace], cwd);
}

fn start_agent_when_pane_ready<T>(
    mut start: impl FnMut() -> Result<T, String>,
    mut sleep: impl FnMut(Duration),
    trace: impl Fn(String),
) -> Result<T, String> {
    let started = std::time::Instant::now();
    for attempt in 0..=DRILL_PANE_RETRIES {
        match start() {
            Ok(value) => {
                trace(format!(
                    "drill pane ready after {} ms",
                    started.elapsed().as_millis()
                ));
                return Ok(value);
            }
            Err(error) if error.contains("agent_pane_busy") && attempt < DRILL_PANE_RETRIES => {
                sleep(Duration::from_millis(DRILL_PANE_RETRY_MS));
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!("bounded retry loop always returns")
}

fn ask_drill_start_blocking(project: String, marker: String) -> Result<AskDrillSession, String> {
    let project = project.trim();
    drill_enabled(project)?;
    if marker.is_empty()
        || marker.len() > 80
        || !marker
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return Err("ask drill marker is invalid".into());
    }
    let cwd =
        crate::project_dir(project).ok_or_else(|| format!("no local checkout for {project}"))?;
    let label = format!("trantor:ask-drill:{marker}");
    let created = herdr_output(
        &[
            "workspace",
            "create",
            "--cwd",
            cwd.to_string_lossy().as_ref(),
            "--label",
            &label,
            "--no-focus",
        ],
        &cwd,
    )?;
    let (workspace, pane) = workspace_ids(&created)
        .ok_or_else(|| "herdr workspace create returned no workspace or root pane".to_string())?;
    let sequence = DRILL_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let agent = format!("askdrill{}{}", std::process::id(), sequence);
    let question = format!("TRANTOR ASK DRILL {marker}: continue?");
    let advanced = format!("ASK-DRILL-ADVANCED {marker} Continue");
    let prompt = format!(
        "Call AskUserQuestion exactly once now. Ask the exact question '{question}' with header 'Drill' and two options: 'Continue' (description 'Advance the drill') and 'Stop' (description 'Stop the drill'). Print nothing before the tool call. After the operator answers, print exactly '{advanced}' and no other text."
    );
    let started = start_agent_when_pane_ready(
        || {
            herdr_output(
                &[
                    "agent",
                    "start",
                    &agent,
                    "--kind",
                    "claude",
                    "--pane",
                    &pane,
                    "--timeout",
                    "60000",
                    "--",
                    "--model",
                    "haiku",
                ],
                &cwd,
            )
        },
        std::thread::sleep,
        |line| crate::app_trace(&line),
    );
    if let Err(error) = started {
        close_workspace(&workspace, &cwd);
        return Err(error);
    }
    if let Err(error) = herdr_output(&["agent", "prompt", &agent, &prompt], &cwd) {
        close_workspace(&workspace, &cwd);
        return Err(error);
    }
    DRILL_WORKSPACES
        .get_or_init(|| Mutex::new(BTreeSet::new()))
        .lock()
        .map_err(|_| "ask drill workspace registry is poisoned".to_string())?
        .insert(workspace.clone());
    Ok(AskDrillSession {
        workspace,
        pane,
        agent,
    })
}

#[tauri::command]
pub async fn ask_drill_start(project: String, marker: String) -> Result<AskDrillSession, String> {
    tauri::async_runtime::spawn_blocking(move || ask_drill_start_blocking(project, marker))
        .await
        .map_err(|error| format!("ask drill start task failed: {error}"))?
}

fn value_contains(value: &serde_json::Value, needle: &str) -> bool {
    match value {
        serde_json::Value::String(text) => text.contains(needle),
        serde_json::Value::Array(items) => items.iter().any(|item| value_contains(item, needle)),
        serde_json::Value::Object(fields) => {
            fields.values().any(|item| value_contains(item, needle))
        }
        _ => false,
    }
}

fn transcript_facts(raw: &str, marker: &str) -> (bool, bool) {
    let mut ask_id = None;
    let mut answered = false;
    let advanced = format!("ASK-DRILL-ADVANCED {marker} Continue");
    for value in raw
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
    {
        let content = value
            .get("message")
            .and_then(|message| message.get("content"))
            .and_then(|content| content.as_array());
        for item in content.into_iter().flatten() {
            if item.get("type").and_then(|kind| kind.as_str()) == Some("tool_use")
                && item.get("name").and_then(|name| name.as_str()) == Some("AskUserQuestion")
                && value_contains(
                    item.get("input").unwrap_or(&serde_json::Value::Null),
                    marker,
                )
            {
                ask_id = item
                    .get("id")
                    .and_then(|id| id.as_str())
                    .map(str::to_string);
            }
            if item.get("type").and_then(|kind| kind.as_str()) == Some("tool_result")
                && item.get("tool_use_id").and_then(|id| id.as_str()) == ask_id.as_deref()
                && value_contains(item, "Continue")
            {
                answered = true;
            }
        }
    }
    (answered, raw.contains(&advanced))
}

fn claude_transcript(cwd: &Path, session_id: &str) -> PathBuf {
    let slug: String = cwd
        .to_string_lossy()
        .chars()
        .map(|character| {
            if character == '/' || character == '.' {
                '-'
            } else {
                character
            }
        })
        .collect();
    Path::new(&std::env::var("HOME").unwrap_or_default())
        .join(".claude/projects")
        .join(slug)
        .join(format!("{session_id}.jsonl"))
}

fn find_sidecar(marker: &str) -> Option<(PathBuf, AskSidecar)> {
    let dir = crate::desktop_bus_dir().join("asks");
    std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let raw = std::fs::read_to_string(&path).ok()?;
            let ask = serde_json::from_str::<AskSidecar>(&raw).ok()?;
            ask.questions
                .iter()
                .any(|question| question.question.contains(marker))
                .then_some((path, ask))
        })
        .next()
}

fn trace_timestamp(trace: &str, prefix: &str, session_id: &str) -> Option<u64> {
    trace
        .lines()
        .filter(|line| line.contains(prefix) && line.contains(&format!("session={session_id}")))
        .filter_map(|line| {
            line.split_whitespace()
                .find_map(|part| part.strip_prefix("ts="))?
                .parse::<u64>()
                .ok()
        })
        .min()
}

#[tauri::command]
pub fn ask_drill_probe(
    project: String,
    marker: String,
    session_id: Option<String>,
) -> Result<AskDrillProbe, String> {
    let project = project.trim();
    drill_enabled(project)?;
    let found = find_sidecar(&marker);
    let resolved_session = session_id
        .filter(|value| !value.trim().is_empty())
        .or_else(|| found.as_ref().map(|(_, ask)| ask.session_id.clone()));
    let sidecar_ts = found.as_ref().map(|(_, ask)| ask.ts);
    let sidecar_exists = resolved_session.as_ref().is_some_and(|sid| {
        crate::desktop_bus_dir()
            .join("asks")
            .join(format!("{sid}.json"))
            .is_file()
    });
    let cwd =
        crate::project_dir(project).ok_or_else(|| format!("no local checkout for {project}"))?;
    let transcript = resolved_session
        .as_deref()
        .and_then(|sid| std::fs::read_to_string(claude_transcript(&cwd, sid)).ok())
        .unwrap_or_default();
    let (tool_result_matches, pane_advanced) = transcript_facts(&transcript, &marker);
    let trace =
        std::fs::read_to_string(crate::desktop_bus_dir().join("app-trace.log")).unwrap_or_default();
    let trace_seen = resolved_session.as_deref().is_some_and(|sid| {
        trace.contains(&format!("ask received: project={project} session={sid}"))
    });
    let open_events = resolved_session.as_deref().map_or(0, |sid| {
        trace
            .lines()
            .filter(|line| {
                line.contains(&format!("ask received: project={project} session={sid}"))
                    && line.contains("open=true")
                    && line.contains("visible=false")
            })
            .count()
    });
    let webview_event_ts = resolved_session
        .as_deref()
        .and_then(|sid| trace_timestamp(&trace, "ask event in webview", sid));
    let card_mount_ts = resolved_session
        .as_deref()
        .and_then(|sid| trace_timestamp(&trace, "ask card mounted", sid));
    let picker_visible = resolved_session.as_deref().is_some_and(|sid| {
        trace
            .lines()
            .any(|line| line.contains("ask visible") && line.contains(&format!("session={sid}")))
    });
    let buttons_enabled_ts = resolved_session
        .as_deref()
        .and_then(|sid| trace_timestamp(&trace, "ask buttons enabled", sid));
    let answer_clicked_ts = resolved_session
        .as_deref()
        .and_then(|sid| trace_timestamp(&trace, "ask answer clicked", sid));
    let answer_resolved_ts = resolved_session
        .as_deref()
        .and_then(|sid| trace_timestamp(&trace, "ask answer resolved", sid));
    let answer_rejected = resolved_session.as_deref().and_then(|sid| {
        trace
            .lines()
            .rev()
            .find(|line| {
                line.contains("ask answer rejected") && line.contains(&format!("session={sid}"))
            })
            .map(str::to_string)
    });
    Ok(AskDrillProbe {
        session_id: resolved_session,
        sidecar_exists,
        sidecar_ts,
        transcript_lines: transcript.lines().count(),
        trace_seen,
        open_events,
        webview_event_ts,
        card_mount_ts,
        picker_visible,
        buttons_enabled_ts,
        answer_clicked_ts,
        answer_resolved_ts,
        answer_rejected,
        tool_result_matches,
        pane_advanced,
    })
}

#[tauri::command]
pub fn ask_drill_close(project: String, workspace: String) -> Result<(), String> {
    let project = project.trim();
    drill_enabled(project)?;
    let removed = DRILL_WORKSPACES
        .get_or_init(|| Mutex::new(BTreeSet::new()))
        .lock()
        .map_err(|_| "ask drill workspace registry is poisoned".to_string())?
        .remove(workspace.trim());
    if !removed {
        return Err("refusing to close a workspace this drill did not create".into());
    }
    let cwd =
        crate::project_dir(project).ok_or_else(|| format!("no local checkout for {project}"))?;
    herdr_output(&["workspace", "close", workspace.trim()], &cwd).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    #[test]
    fn ask_drill_needs_the_env_even_for_a_drill_mode_stage() {
        assert!(drill_enabled_with("drill-20260907-2104", None).is_err(), "no env, no drill");
        assert!(drill_enabled_with("drill-20260907-2104", Some("  ")).is_err());
        assert!(drill_enabled_with("drill-20260907-2104", Some("trantor")).is_ok());
        assert!(drill_enabled_with("drill-", Some("trantor")).is_err(), "the bare prefix is not a stage");
        assert!(drill_enabled_with("trantor", Some("trantor")).is_ok());
        assert!(drill_enabled_with("trantor", None).is_err());
        assert!(drill_enabled_with("example-project-a", Some("trantor")).is_err());
    }

    static NEXT_TEMP_DIR_ID: AtomicU64 = AtomicU64::new(0);

    fn temp_dir() -> PathBuf {
        let sequence = NEXT_TEMP_DIR_ID.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("trantor-asks-{}-{sequence}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_ask(dir: &Path, sid: &str, tool_id: Option<&str>, cwd: &str) -> PathBuf {
        let path = dir.join(format!("{sid}.json"));
        let value = serde_json::json!({
            "session_id": sid,
            "project": "diagnostic-only",
            "cwd": cwd,
            "tool_use_id": tool_id,
            "questions": [{
                "question": "Ship it?", "header": "Ship", "multiSelect": false,
                "options": [{ "label": "Yes", "description": "Proceed" }]
            }],
            "event": "PreToolUse",
            "visible_ts": null,
            "ts": 1,
        });
        fs::write(&path, value.to_string()).unwrap();
        path
    }

    fn write_dialog(dir: &Path, sid: &str, kind: &str, labels: &[&str], detail: serde_json::Value) {
        let options: Vec<_> = labels.iter().map(|l| serde_json::json!({ "label": l })).collect();
        let value = serde_json::json!({
            "session_id": sid, "project": "trantor", "cwd": "/tmp/trantor",
            "tool_use_id": "prompt_abc", "kind": kind,
            "ask": { "question": "Allow Bash?", "options": options, "multi": false },
            "questions": [], "detail": detail,
            "event": "PermissionRequest", "visible_ts": 9, "ts": 8,
        });
        fs::write(dir.join(format!("{sid}.json")), value.to_string()).unwrap();
    }

    fn prompt_request(ask: &OrchAsk) -> ChatPromptAnswer {
        ChatPromptAnswer {
            generation: 1,
            project: ask.project.clone(),
            session_id: ask.session_id.clone(),
            tool_id: ask.tool_use_id.clone(),
            ts: ask.ts,
            questions: ask.questions.clone(),
            dialog: ask.dialog.clone(),
            choice: ask.dialog.as_ref().map(|_| "value:0".into()),
            answers: ask.dialog.is_none().then(|| vec![AskAnswer { picks: vec![0], other: None }]),
        }
    }

    fn prompt_visible(ask: &OrchAsk, status: &str, screen: impl FnOnce() -> String) -> bool {
        check_visibility(ask, status, |_| screen(), || Some(0), &mut prompt_request(ask).trace()).is_ok()
    }

    #[test]
    fn stale_trace_distinguishes_screen_failures_without_logging_content() {
        let dir = temp_dir();
        let path = write_ask(&dir, "sid", Some("toolu_crew"), "/tmp/trantor");
        let mut raw = parse_sidecar(&path).unwrap();
        raw.kind = "AskUserQuestion".into();
        raw.event = "PermissionRequest".into();
        raw.visible_ts = Some(12);
        let ask = sidecar_offer(raw.clone(), |_| Some("trantor".into())).unwrap();
        let mut trace = prompt_request(&ask).trace();
        trace.stage = "answer";
        trace.status = "working".into();
        trace.observe(&raw);
        for (text, reason, title, option) in [
            ("", "screen-empty", false, false),
            ("private text\n1. Yes\nEnter to select", "screen-question", false, false),
            ("Ship it?\n1. private text\nEnter to select", "screen-option", true, false),
        ] {
            let failure = check_visibility(&ask, "working", |_| text.into(), || Some(0), &mut trace).unwrap_err();
            assert_eq!(failure, reason);
            let line = trace.line(failure);
            assert!(line.contains(&format!("reason={reason} stage=answer session=sid tool=toolu_crew")));
            assert!(line.contains("status=working"));
            assert!(line.contains(r#"visible=true visible_ts=Some(12) kind="AskUserQuestion" event="PermissionRequest""#));
            assert!(line.contains(&format!("title_match={title} option_match={option}")));
            assert!(!line.contains("private") && !line.contains("Ship it?") && !line.contains("Yes"));
        }
        let proof = check_visibility(&ask, "working", |_| "Ship it?\n1. Yes\nEnter to select".into(), || Some(0), &mut trace);
        assert_eq!(proof, Ok(VisibilityProof::Screen(0)));
        trace.stage = "screen-recheck";
        let line = trace.line("screen-sidecar-changed");
        assert!(line.contains("reason=screen-sidecar-changed stage=screen-recheck"));
        assert!(line.contains("screen=matched"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn chat_visibility_requires_the_live_picker_for_a_pre_tool_or_nested_ask() {
        let dir = temp_dir();
        let path = write_ask(&dir, "sid", Some("repl_inner"), "/tmp/trantor");
        let mut ask = read_sidecar(&path, |_| Some("trantor".into())).unwrap();
        let picker = || "Ship\n it?\n1. Yes\nEnter to select".to_string();
        assert!(!prompt_visible(&ask, "idle", picker));
        assert!(!prompt_visible(&ask, "working", || "Ship it?".into()));
        assert!(!prompt_visible(&ask, "blocked", || "different confirmation".into()));
        assert!(prompt_visible(&ask, "working", picker));
        assert!(prompt_visible(&ask, "blocked", picker));
        ask.tool_use_id = Some("ordinary".into());
        ask.visible = true;
        assert!(!prompt_visible(&ask, "working", picker));
        assert!(prompt_visible(&ask, "blocked", || panic!("hook confirms visibility")));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn chat_matches_a_question_wrapped_in_the_picker_gutter() {
        let dir = temp_dir();
        let path = write_ask(&dir, "sid", Some("toolu_drill"), "/tmp/trantor");
        let mut ask = read_sidecar(&path, |_| Some("trantor".into())).unwrap();
        ask.kind = "AskUserQuestion".into();
        ask.visible = true;
        ask.questions[0].question = concat!(
            "Which approach should the team take when preparing the next release ",
            "given the number of changes still waiting for approval ",
            "and the remaining time for review?"
        ).into();
        ask.questions[0].options = ["Freeze and batch review", "Keep merging", "Delay the release"]
            .map(|label| AskOption { label: label.into(), description: String::new() })
            .to_vec();
        let screen = [
            "  Ask · Drill",
            "  │ Which approach should the team take when preparing the next release",
            "  │ given the number of changes still waiting for approval",
            "  │ and the remaining time for review?",
            "  ❯ 1. Freeze and batch review",
            "       Review all pending changes together.",
            "    2. Keep merging",
            "    3. Delay the release",
            "    4. Type something else",
            "  ↑/↓ to navigate · enter to select · esc to cancel",
        ].join("\n");
        let mut trace = prompt_request(&ask).trace();
        let proof = check_visibility(
            &ask, "working", |_| screen.clone(), || Some(0), &mut trace,
        );
        assert_eq!(proof, Ok(VisibilityProof::Screen(0)), "{}", trace.screen);
        assert!(trace.screen.contains("title_match=true option_match=true"));
        let other = screen.replace("waiting for approval", "already approved");
        let proof = check_visibility(&ask, "working", |_| other.clone(), || Some(0), &mut trace);
        assert_eq!(proof, Err("screen-question"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn chat_matches_statusline_under_picker_with_a_trailing_shell_prompt() {
        // Captured statusline-under-picker pane with local identifiers anonymized.
        let screen = [
            "anyone entering AI keys. The capture worker would call the model on the server. Which model should it use?\" Three optio",
            "ns with one-sentence descriptions. Do nothing else.'",
            " ▐▛███▛█   Claude Code v2.1.341",
            "▝▜██████▀  Haiku 5.5 · Claude Ultra",
            " ▝▝   ▝▝   ~/development/trantor",
            "",
            "  ⎿  SessionStart:startup says: provider status",
            "     Additional startup details",
            "     balances",
            "",
            "❯ Use the AskUserQuestion tool now with ONE question. Header \"Drafting AI\". Question: \"Ticket drafting needs an AI",
            "  model, and Capture should use your Example sign-in rather than anyone entering AI keys. The capture worker would",
            "  call the model on the server. Which model should it use?\" Three options with one-sentence descriptions. Do nothing",
            "  else.",
            "",
            "───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
            "  Ask · Drafting AI",
            "",
            "  │ Ticket drafting needs an AI model, and Capture should use your Example sign-in rather than anyone entering AI",
            "  │ keys. The capture worker would call the model on the server. Which model should it use?",
            "  ❯ 1. Sonnet tier (Recommended)",
            "       Balanced quality and cost, a good fit for drafting tickets from captured notes at volume.",
            "    2. Haiku tier",
            "       Cheapest and fastest, best when drafts are short and speed matters more than nuance.",
            "    3. Opus tier",
            "       Most capable and most expensive, best when ticket quality matters more than cost per capture.",
            "    4. Type something else",
            "",
            "  ↑/↓ to navigate · enter to select · esc to cancel",
            "────────────────────────────────────────────────────────────── trantor · /tmp/example… ─",
            "  user@studio-mac example · ● bus 0 live                                                    /rc",
            "  ⏵⏵ auto mode on (shift+tab to cycle) · ⧉ Example mockups · ← 1 agent",
            "user@studio-mac drill16470 %",
        ].join("\n");
        let raw: AskSidecar = serde_json::from_value(serde_json::json!({
            "session_id": "sid", "project": "trantor", "cwd": "/tmp/trantor",
            "tool_use_id": "toolu_status", "kind": "AskUserQuestion",
            "event": "PermissionRequest", "visible_ts": 12, "ts": 11,
            "questions": [{
                "header": "Drafting AI", "question": "Ticket drafting needs an AI model, and Capture should use your Example sign-in rather than anyone entering AI keys. The capture worker would call the model on the server. Which model should it use?",
                "options": [
                    {"label": "Sonnet tier (Recommended)", "description": "Balanced quality and cost, a good fit for drafting tickets from captured notes at volume."},
                    {"label": "Haiku tier", "description": "Cheapest and fastest, best when drafts are short and speed matters more than nuance."},
                    {"label": "Opus tier", "description": "Most capable and most expensive, best when ticket quality matters more than cost per capture."},
                ]
            }]
        })).unwrap();
        let ask = sidecar_offer(raw, |ask| Some(ask.project.clone())).unwrap();
        let mut trace = prompt_request(&ask).trace();
        let proof = check_visibility(&ask, "working", |_| screen, || Some(0), &mut trace);
        assert_eq!(proof, Ok(VisibilityProof::Screen(0)), "{}", trace.screen);
        assert!(trace.screen.contains("lines=33 picker_lines=9 title_match=true option_match=true"));
    }

    #[test]
    fn chat_finds_single_and_tabbed_pickers_above_the_orchestrator_status() {
        let dir = temp_dir();
        let path = write_ask(&dir, "sid", Some("toolu_status"), "/tmp/trantor");
        let mut ask = read_sidecar(&path, |_| Some("trantor".into())).unwrap();
        ask.kind = "AskUserQuestion".into();
        ask.visible = true;
        let status = concat!(
            "\n  user@studio-mac project · ● bus 0 live                       /rc",
            "\n  ⏵⏵ auto mode on (shift+tab to cycle) · ⧉ Mockups · ← 1 agent",
        );
        let single = concat!(
            "  1. A numbered list in scrollback\n",
            "────────────────────────\n",
            "  Ask · Drafting AI\n\n",
            "  │ Ticket drafting needs a model. Which model should\n",
            "  │ the worker use?\n",
            "  ❯ 1. Claude (Recommended)\n",
            "       Use the worker key.\n",
            "    2. Another model\n",
            "    3. Decide later\n",
            "    4. Type something else\n\n",
            "  ↑/↓ to navigate · enter to select · esc to cancel\n",
            "──────── project · genesis: project ─",
        );
        let tabbed = concat!(
            "────────────────────────\n",
            "  Ask  Signing   Workflow   Platform   Submit\n\n",
            "  │ How should sessions reach the project?\n",
            "    1. Upload bundle to the bucket (Recommended)\n",
            "       After review, send the session bundle to the private bucket,\n",
            "       then fetch it on the other computer.\n",
            "  ❯ 2. Install Trantor locally\n",
            "       Hand off directly.\n",
            "    3. Bucket for quick shots only\n",
            "    4. Type something else\n\n",
            "  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel\n",
            "──────── project · genesis: project ─",
        );
        let question = |title: &str, labels: [&str; 3]| AskQuestion {
            question: title.into(),
            header: String::new(),
            multi_select: false,
            options: labels.map(|label| AskOption { label: label.into(), description: String::new() }).to_vec(),
        };
        ask.questions = vec![question("Ticket drafting needs a model. Which model should the worker use?",
            ["Claude (Recommended)", "Another model", "Decide later"])];
        let check = |ask: &OrchAsk, text: String| {
            check_visibility(ask, "working", |_| text, || Some(0), &mut prompt_request(ask).trace())
        };
        for suffix in ["", status] {
            assert_eq!(check(&ask, format!("{single}{suffix}")), Ok(VisibilityProof::Screen(0)));
        }
        let description = single.replace("Use the worker key.", "Ask the worker to show ‘enter to select’.");
        assert_eq!(check(&ask, description), Ok(VisibilityProof::Screen(0)));
        let no_rule = single.rsplit_once('\n').unwrap().0.replace("enter to select", "space to select");
        assert_eq!(check(&ask, format!("{no_rule}{status}")), Ok(VisibilityProof::Screen(0)));
        ask.questions.push(question("How should sessions reach the project?",
            ["Upload bundle to the bucket (Recommended)", "Install Trantor locally", "Bucket for quick shots only"]));
        for suffix in ["", status] {
            assert_eq!(check(&ask, format!("{single}\n{tabbed}{suffix}")), Ok(VisibilityProof::Screen(1)));
        }
        let wrapped = tabbed.replace("enter to select · esc to cancel", "enter to\n  select · esc to\n  cancel");
        assert_eq!(check(&ask, format!("{wrapped}{status}")), Ok(VisibilityProof::Screen(1)));
        let suffix = "additional pane output\n".repeat(30);
        assert_eq!(check(&ask, format!("{tabbed}\n{suffix}{status}")), Ok(VisibilityProof::Screen(1)));
        let changed = tabbed.replace("Install Trantor locally", "Skip installation");
        assert_eq!(check(&ask, format!("{tabbed}\n{changed}{status}")), Err("screen-option"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn chat_checks_the_newest_picker_even_when_no_option_is_visible() {
        let dir = temp_dir();
        let path = write_ask(&dir, "sid", Some("toolu_tall"), "/tmp/trantor");
        let mut ask = read_sidecar(&path, |_| Some("trantor".into())).unwrap();
        ask.kind = "AskUserQuestion".into();
        ask.visible = true;
        let tail = format!("{}  3. Type something.\n  ↑/↓ to navigate · enter to select · esc to cancel",
            "  │    a long wrapped description\n".repeat(21));
        assert_eq!(tail.lines().count(), 23);
        let recent = format!("─── Ask  Ship ───\n  │ Ship it?\n  ❯ 1. Yes\n  2. No\n{tail}");
        ask.questions[0].options.push(AskOption { label: "No".into(), description: String::new() });
        let check = |history: &str| {
            check_visibility(&ask, "working", |_| history.into(), || Some(0), &mut prompt_request(&ask).trace())
        };
        assert_eq!(check(&recent), Ok(VisibilityProof::Screen(0)));
        for next in [
            recent.replace("Ship it?", "Something else?"),
            recent.replace("2. No", "2. Later"),
            format!("─── Ask  Ship ───\n  │ Other?\n{tail}"),
            format!("─── Ask  Ship ───\n  │ Ship it?\n{tail}"),
        ] {
            assert!(check(&format!("{recent}\n{next}")).is_err(), "old picker authorized a new one");
        }
        assert!(check(&format!("{recent}\nOther?\nEnter to select")).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn chat_checks_the_current_question_of_a_tabbed_picker() {
        let dir = temp_dir();
        let path = write_ask(&dir, "sid", Some("toolu_tabs"), "/tmp/trantor");
        let mut ask = read_sidecar(&path, |_| Some("trantor".into())).unwrap();
        ask.kind = "AskUserQuestion".into();
        ask.visible = true;
        ask.questions[0].header = "Workflow".into();
        let mut second = ask.questions[0].clone();
        second.header = "Signing".into();
        second.question = "Sign the build?".into();
        second.options[0].label = "Sign locally".into();
        ask.questions.push(second);
        let tab = |question: &str, label: &str| format!(
            "────────\n  Ask  Workflow   Signing   Submit\n\n  │ {question}\n  ❯ 1. {label}\n       Description\n    2. Type something else\n\n  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel\n──── Project ─");
        let check = |text: String| {
            check_visibility(&ask, "working", |_| text, || Some(0), &mut prompt_request(&ask).trace())
        };
        assert_eq!(check(tab("Ship it?", "Yes")), Ok(VisibilityProof::Screen(0)));
        assert_eq!(check(tab("Sign the build?", "Sign locally")), Ok(VisibilityProof::Screen(1)));
        assert_eq!(check(tab("Sign the build?", "Sign\n       locally")), Ok(VisibilityProof::Screen(1)));
        assert!(check(tab("Sign the build?", "Yes")).is_err());
        assert!(check(tab("Do not sign. Sign the build?", "Sign locally")).is_err());
        assert!(check(format!("{}\n{}", tab("Ship it?", "Yes"), tab("Changed?", "Yes"))).is_err());
        let mut updated: serde_json::Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        updated["questions"] = serde_json::json!(ask.questions);
        updated["kind"] = serde_json::json!("AskUserQuestion");
        updated["visible_ts"] = serde_json::json!(12);
        fs::write(&path, updated.to_string()).unwrap();
        let current = read_sidecar(&path, |_| Some("trantor".into())).unwrap();
        let mut request = prompt_request(&current);
        request.answers.as_mut().unwrap().push(AskAnswer { picks: vec![0], other: None });
        let proof = check(tab("Sign the build?", "Sign locally")).unwrap();
        let mut sent = String::new();
        send_prompt_answer(&dir, request, |_| Ok((current, proof)),
            |keys| { sent = keys; Ok(()) }, |_| panic!("unexpected dialog")).unwrap();
        assert_eq!(sent, "\x1b[D\r\r\r");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn chat_matches_a_tall_picker_with_the_title_above_the_visible_rows() {
        let dir = temp_dir();
        let path = dir.join("sid.json");
        let title = concat!(
            "Which of the following approaches should the team take when preparing the next release ",
            "for review, given the existing schedule and the number of changes still waiting for ",
            "approval from reviewers across the different teams?"
        );
        let sidecar = serde_json::json!({
            "session_id": "sid", "project": "trantor", "cwd": "/tmp/trantor",
            "tool_use_id": "toolu_tall", "kind": "AskUserQuestion",
            "event": "PermissionRequest", "visible_ts": 12, "ts": 11,
            "questions": [{
                "header": "Release", "question": title,
                "options": [{"label": "Continue"}, {"label": "Pause"}, {"label": "Reschedule"}]
            }]
        });
        fs::write(&path, sidecar.to_string()).unwrap();
        let read = || read_sidecar(&path, |_| Some("trantor".into()));
        let ask = read().unwrap();
        let mut rows = Vec::new();
        for (index, option) in ask.questions[0].options.iter().enumerate() {
            let cursor = if index == 0 { "❯" } else { " " };
            rows.push(format!("{cursor} {}. {}", index + 1, option.label));
            rows.extend(["    Details for this option", "    wrap across the pane", "    and take several rows",
                "    when the terminal", "    is narrow.", ""].map(String::from));
        }
        rows.extend(["4. Type something.", "Enter to select"].map(String::from));
        assert_eq!(rows.len(), 23);
        let visible = rows.join("\n");
        let wrapped = title.replace("the team", "the\n  ┃ team").replace("still waiting", "still\n  │ waiting");
        let recent = format!("  ╭ {wrapped}\n  ╰────\n\n{visible}");
        let mut request = prompt_request(&ask);
        request.answers.as_mut().unwrap()[0].picks = vec![1];
        let mut sent = String::new();
        send_prompt_answer(
            &dir,
            request,
            |trace| {
                let current = read()?;
                let proof = check_visibility(&current, "working", |_| recent.clone(), || Some(0), trace);
                assert_eq!(proof, Ok(VisibilityProof::Screen(0)), "{}", trace.screen);
                assert!(trace.screen.contains("source=recent"));
                Ok((current, proof.unwrap()))
            },
            |keys| { sent = keys; Ok(()) },
            |_| panic!("unexpected dialog"),
        ).unwrap();
        assert_eq!(sent, "\x1b[B\r");

        // A previous complete picker in scrollback cannot answer a new one with identical choices.
        let mut trace = prompt_request(&ask).trace();
        let replaced = format!("{recent}\nWhich other project should continue?\n{visible}");
        let proof = check_visibility(&ask, "working", |_| replaced, || Some(0), &mut trace);
        assert_eq!(proof, Err("screen-question"));
        let proof = check_visibility(&ask, "working", |_| format!("{recent}\nDone"), || Some(0), &mut trace);
        assert_eq!(proof, Ok(VisibilityProof::Screen(0)));
        let proof = check_visibility(&ask, "working", |_| "Ready".into(), || Some(0), &mut trace);
        assert_eq!(proof, Err("screen-question"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn chat_checks_the_captured_picker_before_sending_an_answer() {
        // #17046, Claude Code 2.1.341. The session title rule is below the selection hint.
        let before = include_str!("fixtures/ask-picker/pane-200.txt");
        let open = [
            include_str!("fixtures/ask-picker/pane-201.txt"),
            include_str!("fixtures/ask-picker/pane-203.txt"),
        ];
        let dir = temp_dir();
        let path = dir.join("sid.json");
        let sidecar = serde_json::json!({
            "session_id": "sid", "project": "trantor", "cwd": "/tmp/trantor",
            "tool_use_id": "repl_capture", "kind": "AskUserQuestion",
            "event": "PermissionRequest", "visible_ts": 12, "ts": 11,
            "questions": [{
                "header": "Chat test", "multiSelect": false,
                "question": "Chat answer capture test: please answer this in the Chat tab (if Chat fails, the app should now jump you to the Terminal; answer there and tell me it failed).",
                "options": [
                    {"label": "Chat worked", "description": "I picked this in Chat and it went through"},
                    {"label": "Chat failed", "description": "Chat failed and I answered in the Terminal"}
                ]
            }]
        });
        fs::write(&path, sidecar.to_string()).unwrap();
        let read = || read_sidecar(&path, |_| Some("trantor".into()));
        let ask = read().unwrap();
        let send = |history: &str, status: &str, pick: i64, offset: Option<u64>| {
            let mut request = prompt_request(&ask);
            request.answers.as_mut().unwrap()[0].picks = vec![pick];
            let mut sent = None;
            let result = send_prompt_answer(
                &dir,
                request,
                |trace| {
                    let current = read()?;
                    let recent = |limit| {
                        assert_eq!(limit, 120);
                        let rows: Vec<_> = history.lines().collect();
                        rows[rows.len().saturating_sub(limit)..].join("\n")
                    };
                    let proof = check_visibility(&current, status, recent, || offset, trace)?;
                    Ok((current, proof))
                },
                |keys| { sent = Some(keys); Ok(()) },
                |_| panic!("unexpected dialog"),
            );
            (result, sent)
        };
        assert_eq!(picker_body(before), Err("footer"));
        for screen in open {
            let rows = picker_body(screen).unwrap();
            assert_eq!(rows.len(), 8);
            assert_eq!(picker_tab(&rows, &ask.questions), Ok(0));
            assert_eq!(send(screen, "done", 0, Some(0)), (Ok(()), Some("\r".into())));
            assert_eq!(send(screen, "working", 1, Some(0)), (Ok(()), Some("\x1b[B\r".into())));
            // At 23 rows the captured picker fits. Extra output can push it entirely above the viewport.
            let lines: Vec<_> = screen.lines().collect();
            let visible = lines[lines.len() - 23..].join("\n");
            assert_eq!(send(&visible, "done", 1, Some(0)), (Ok(()), Some("\x1b[B\r".into())));
            let overflow = format!("{screen}{}", "status row\n".repeat(23));
            assert_eq!(send(&overflow, "done", 1, Some(0)), (Ok(()), Some("\x1b[B\r".into())));
            assert_eq!(send(&overflow, "done", 1, Some(1)), (Err("screen-scrolled".into()), None));
            assert_eq!(send(&overflow, "done", 1, None), (Err("screen-scroll-unavailable".into()), None));
        }
        // #18588, Claude Code 2.1.358: an answer that was typed but never submitted. The hint on that row says submit.
        let rows: Vec<_> = open[0].lines().collect();
        let end = rows.iter().rposition(|row| row.contains("enter to select")).unwrap();
        let typed = rows[..end].join("\n").replace('❯', " ")
            + "\n  ❯ 3. The words of the first try.\n\n  ↑/↓ to navigate · enter to submit · ctrl+g to edit in Vim · esc to cancel";
        assert_eq!(send(&typed, "done", 1, Some(0)), (Ok(()), Some("\x15\x1b[A\x1b[A\x1b[B\r".into())));
        let replaced = format!("{}{}", open[0], open[1].replace("Chat failed", "Skip"));
        assert_eq!(send(&replaced, "done", 1, Some(0)), (Err("screen-option".into()), None));
        let (_, clipped) = open[0].split_once("1. Chat worked").unwrap();
        for (screen, missing) in [(before, "footer"), (clipped, "first-option")] {
            assert_eq!(send(screen, "done", 0, Some(0)), (Err("screen-question".into()), None));
            let mut trace = prompt_request(&ask).trace();
            let proof = check_visibility(&ask, "done", |_| screen.into(), || panic!("no picker"), &mut trace);
            assert_eq!(proof, Err("screen-question"));
            assert!(trace.screen.contains("picker_lines=0"));
            assert!(trace.screen.contains(&format!("missing={missing}")));
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn idle_answer_requires_the_live_picker_at_the_bottom() {
        let dir = temp_dir();
        let path = write_ask(&dir, "sid", Some("toolu_ship"), "/tmp/trantor");
        let mut raw: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        raw["kind"] = "AskUserQuestion".into();
        raw["event"] = "PermissionRequest".into();
        raw["visible_ts"] = 2.into();
        fs::write(&path, raw.to_string()).unwrap();
        let ask = read_sidecar(&path, |_| Some("trantor".into())).unwrap();
        let screen = "Ask · Ship\nShip it?\n❯ 1. Yes\n  Proceed\nenter to select · esc to cancel";
        assert!(!prompt_visible(&ask, "idle", || screen.into()));
        let answer = |text: &str, offset, current: &OrchAsk| {
            let mut sent = String::new();
            let result = send_prompt_answer(
                &dir, prompt_request(&ask),
                |trace| {
                    let proof = check_idle_picker(current, || text.into(), || offset, trace)?;
                    Ok((current.clone(), proof))
                },
                |keys| { sent = keys; Ok(()) },
                |_| panic!("unexpected dialog"),
            );
            (result, sent)
        };
        for stale in [
            "Ready".into(), format!("{screen}\nDone"), screen.replace("Ship it?", "Other?"),
            screen.replace("Yes", "No"), screen.replace("enter to select", "Continue"),
        ] {
            let (result, sent) = answer(&stale, Some(0), &ask);
            assert!(result.is_err() && sent.is_empty());
        }
        for offset in [None, Some(1)] {
            let (result, sent) = answer(screen, offset, &ask);
            assert!(result.is_err() && sent.is_empty());
        }
        for changed in [
            OrchAsk { permission_request: false, ..ask.clone() },
            OrchAsk { session_id: "another".into(), ..ask.clone() },
            OrchAsk { tool_use_id: Some("toolu_other".into()), ..ask.clone() },
        ] {
            let (result, sent) = answer(screen, Some(0), &changed);
            assert!(result.is_err() && sent.is_empty());
        }
        let (result, sent) = answer(screen, Some(0), &ask);
        result.unwrap();
        assert_eq!(sent, "\r");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn chat_answers_a_confirmed_deploy_picker_while_herdr_reports_done() {
        // #17046: Deploy text from the Chat screenshot and matching Claude Code 2.1.341
        // tool input, laid out in the picker format captured in #16623.
        let screen = [
            "  Ask · Deploy",
            "",
            "  │ The per-person projects and suggested-project features are built and tested (service 133/133 tests, app builds).",
            "  │ Shall I deploy the capture service now? It adds a projects column on people, a table remembering which site went",
            "  │ to which project, and three new routes. I'd release the app as 0.1.41 right after.",
            "  ❯ 1. Yes, deploy and release",
            "       Apply the two database migrations, deploy the capture service, check it live, then release the app as 0.1.41.",
            "    2. Not yet",
            "       Hold the deploy and the app release. Everything stays merged on main, nothing goes live.",
            "    3. Type something else",
            "",
            "  ↑/↓ to navigate · enter to select · esc to cancel",
        ].join("\n");
        let dir = temp_dir();
        let path = dir.join("sid.json");
        let sidecar = serde_json::json!({
            "session_id": "sid", "project": "trantor", "cwd": "/tmp/trantor",
            "tool_use_id": "toolu_deploy", "kind": "AskUserQuestion",
            "event": "PermissionRequest", "visible_ts": 12, "ts": 11,
            "questions": [{
                "header": "Deploy",
                "question": "The per-person projects and suggested-project features are built and tested (service 133/133 tests, app builds). Shall I deploy the capture service now? It adds a projects column on people, a table remembering which site went to which project, and three new routes. I'd release the app as 0.1.41 right after.",
                "options": [{"label": "Yes, deploy and release"}, {"label": "Not yet"}]
            }]
        });
        fs::write(&path, sidecar.to_string()).unwrap();
        let read = || read_sidecar(&path, |_| Some("trantor".into()));
        let mut ask = read().unwrap();
        let mut request = prompt_request(&ask);
        request.answers.as_mut().unwrap()[0].picks = vec![1];
        let mut sent = String::new();
        send_prompt_answer(
            &dir,
            request,
            |trace| {
                let current = read()?;
                let proof = check_visibility(&current, "done", |_| screen.clone(), || Some(0), trace)?;
                assert_eq!(proof, VisibilityProof::Screen(0));
                assert!(trace.screen.contains("source=recent"));
                Ok((current, proof))
            },
            |keys| { sent = keys; Ok(()) },
            |_| panic!("unexpected dialog"),
        ).unwrap();
        assert_eq!(sent, "\x1b[B\r");
        assert!(!prompt_visible(&ask, "done", || "Ready".into()));
        assert!(!prompt_visible(&ask, "done", || screen.replace("0.1.41", "0.1.42")));
        assert!(!prompt_visible(&ask, "done", || screen.replace("Not yet", "Skip")));
        assert!(!prompt_visible(&ask, "idle", || screen.clone()));
        ask.visible = false;
        ask.tool_use_id = Some("repl_inner".into());
        assert!(!prompt_visible(&ask, "done", || screen.clone()));
        ask.visible = true;
        ask.kind = "permission".into();
        assert!(!prompt_visible(&ask, "done", || screen));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn chat_answers_a_visible_question_while_the_pane_still_reports_working() {
        let dir = temp_dir();
        let path = dir.join("sid.json");
        let sidecar = serde_json::json!({
            "session_id": "sid", "project": "trantor", "cwd": "/tmp/trantor",
            "tool_use_id": "toolu_crew", "kind": "AskUserQuestion",
            "event": "PermissionRequest", "visible_ts": 12, "ts": 11,
            "questions": [{
                "header": "Crew seats", "question": "How many seats?",
                "options": [{"label": "One"}, {"label": "Two"}, {"label": "Three"}]
            }]
        });
        fs::write(&path, sidecar.to_string()).unwrap();
        let read = || read_sidecar(&path, |_| Some("trantor".into()));
        let mut ask = read().unwrap();
        let picker = || "How many\n seats?\n❯ 1. One\n  2. Two\n  3. Three\nEnter to select".to_string();
        assert!(!prompt_visible(&ask, "idle", picker));
        assert!(!prompt_visible(&ask, "working", || "Different question? 1. One".into()));
        assert!(!prompt_visible(&ask, "working", || "How many seats?".into()));
        let mut request = prompt_request(&ask);
        request.answers.as_mut().unwrap()[0].picks = vec![1];
        let mut sent = String::new();
        send_prompt_answer(
            &dir,
            request,
            |_| {
                let current = read()?;
                prompt_visible(&current, "working", picker)
                    .then_some((current, VisibilityProof::Screen(0)))
                    .ok_or_else(|| STALE_PROMPT.to_string())
            },
            |keys| {
                sent = keys;
                Ok(())
            },
            |_| panic!("unexpected dialog"),
        )
        .unwrap();
        assert_eq!(sent, "\x1b[B\r");
        ask.visible = false;
        assert!(!prompt_visible(&ask, "working", picker));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn chat_prompt_rechecks_a_replaced_question_and_a_reordered_enum_before_writing() {
        let dir = temp_dir();
        let _lock = crate::lock_or_recover(&crate::local_sessions::BUS_DIR_TEST_LOCK);
        struct RestoreBus(Option<std::ffi::OsString>);
        impl Drop for RestoreBus {
            fn drop(&mut self) {
                match &self.0 {
                    Some(value) => unsafe { std::env::set_var("AGENT_BUS_DIR", value) },
                    None => unsafe { std::env::remove_var("AGENT_BUS_DIR") },
                }
            }
        }
        let _restore = RestoreBus(std::env::var_os("AGENT_BUS_DIR"));
        unsafe { std::env::set_var("AGENT_BUS_DIR", &dir) };
        let path = write_ask(&dir, "sid", Some("tool"), "/tmp/trantor");
        let read = || read_sidecar(&path, |_| Some("trantor".into()));
        let ask = read().unwrap();
        let reject = |request| {
            assert!(send_prompt_answer(&dir, request, |_| read().map(|ask| (ask, VisibilityProof::Hook)),
                |_| panic!("stale question"), |_| panic!("stale dialog")).is_err());
        };
        send_prompt_answer(&dir, prompt_request(&ask), |_| read().map(|ask| (ask, VisibilityProof::Hook)), |data| {
            assert_eq!(data, "\r");
            Ok(())
        }, |_| panic!("unexpected dialog")).unwrap();
        let mut other_project = prompt_request(&ask);
        other_project.project = "other".into();
        reject(other_project);
        let mut changed_options = prompt_request(&ask);
        changed_options.questions[0].options[0].label = "No".into();
        reject(changed_options);
        let mut invalid = prompt_request(&ask);
        invalid.answers.as_mut().unwrap()[0].picks = vec![1];
        reject(invalid);
        write_ask(&dir, "sid", Some("new-tool"), "/tmp/trantor");
        reject(prompt_request(&ask));
        write_ask(&dir, "sid", None, "/tmp/trantor");
        let mut anonymous = prompt_request(&read().unwrap());
        anonymous.ts += 1;
        reject(anonymous);
        let offer = |values: [&str; 2]| {
            write_dialog(&dir, "sid", "elicitation", &[values[0], values[1], "Decline"],
                serde_json::json!({"values": values}));
        };
        offer(["one", "two"]);
        let old = read().unwrap();
        offer(["two", "one"]);
        reject(prompt_request(&old));
        let mut forged = prompt_request(&read().unwrap());
        forged.choice = Some("cancel".into());
        reject(forged);
        let current = prompt_request(&read().unwrap());
        send_prompt_answer(&dir, current, |_| read().map(|ask| (ask, VisibilityProof::Hook)), |_| panic!("unexpected text"), |keys| {
            assert_eq!(keys, enum_keys(0));
            Ok(())
        }).unwrap();
        let current = prompt_request(&read().unwrap());
        assert!(send_prompt_answer(&dir, current, |_| Err("unblocked".into()),
            |_| panic!("unblocked"), |_| panic!("unblocked")).is_err());
        let log = fs::read_to_string(dir.join("app-trace.log")).unwrap();
        assert!(log.contains("ask stale reason=offer-questions"));
        assert!(log.contains("ask stale reason=dialog-recheck"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn permission_rows_follow_the_screen_and_recheck_every_label_before_sending() {
        let dir = temp_dir();
        write_dialog(&dir, "sid", "permission", &["Allow once", "Deny"], serde_json::json!({}));
        let screen = "Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and switch to auto mode · auto mode\n      handles these prompts for you\n   3. No\n tab to amend · esc to cancel";
        let (rows, cursor) = permission_rows(screen).unwrap();
        assert_eq!(rows[1]["label"], "Yes, and switch to auto mode · auto mode handles these prompts for you");
        let mut ask = read_sidecar(&dir.join("sid.json"), |_| Some("trantor".into())).unwrap();
        ask.dialog.as_mut().unwrap()["options"] = rows;
        let mut request = prompt_request(&ask);
        request.choice = Some("permission:1".into());
        send_prompt_answer(&dir, request, |_| Ok((ask.clone(), VisibilityProof::Screen(cursor))),
            |keys| { assert_eq!(keys, "\x1b[B\r"); Ok(()) }, |_| panic!("unexpected key")).unwrap();
        let mut stale = prompt_request(&ask);
        stale.choice = Some("permission:1".into());
        ask.dialog.as_mut().unwrap()["options"][1]["label"] = "Always allow".into();
        assert!(send_prompt_answer(&dir, stale, |_| Ok((ask, VisibilityProof::Screen(cursor))),
            |_| panic!("changed"), |_| panic!("changed")).is_err());
        let four = screen.replace("2. Yes", "2. Always allow this directory\n   3. Yes").replace("3. No", "4. No");
        assert_eq!(permission_rows(&four).unwrap().0[3]["label"], "No");
        let path = "   2. Yes, and always allow access to /project/worktree";
        let wrapped = format!("{}\n{}", "─".repeat(path.len() + 1),
            four.replace("   2. Always allow this directory", &format!("{path}\n      s/app from this project")));
        assert_eq!(permission_rows(&wrapped).unwrap().0[1]["label"],
            "Yes, and always allow access to /project/worktrees/app from this project");
        assert!(permission_rows(&screen.replace("2.", "5.")).is_none());
        assert!(permission_rows(&format!("{screen}\nReady")).is_none());
        assert!(permission_rows(&screen.replace("❯", "")).is_none());
        assert!(permission_rows(include_str!("fixtures/pane-mode/permission-prompt.txt")).is_some());
        fs::remove_dir_all(dir).unwrap();
    }

    /// Dialogs replay alongside questions, with only the safe dialog fields exposed.
    #[test]
    fn dialog_sidecars_are_read_with_empty_questions_and_are_not_question_cards() {
        let dir = temp_dir();
        write_dialog(&dir, "sid-perm", "permission", &["Allow once", "Deny"],
            serde_json::json!({ "tool": "Bash", "summary": "touch scratch-marker.txt" }));
        write_dialog(&dir, "sid-url", "elicitation", &["Decline"], serde_json::json!({
            "server": "scratch", "message": "Sign in to the scratch server.", "fields": 0,
            "mode": "url", "url": "https://example.com/scratch-sign-in" }));
        let mut bare: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("sid-perm.json")).unwrap()).unwrap();
        bare["session_id"] = serde_json::json!("sid-bare");
        bare.as_object_mut().unwrap().remove("questions");
        fs::write(dir.join("sid-bare.json"), bare.to_string()).unwrap();

        let parsed = parse_sidecar(&dir.join("sid-bare.json")).unwrap();
        assert_eq!(parsed.kind, "permission");
        assert!(parsed.questions.is_empty());

        let OpenPrompt::Dialog(permission) = open_prompt(&dir, "sid-perm") else {
            panic!("a permission sidecar is a dialog");
        };
        assert_eq!(permission["id"], "prompt_abc");
        assert_eq!(permission["kind"], "permission");
        assert_eq!(permission["title"], "Allow Bash?");
        assert_eq!(permission["text"], "touch scratch-marker.txt");
        assert_eq!(permission["answerable"], true);
        assert_eq!(permission["since"], 9);
        assert_eq!(permission["options"][0], serde_json::json!({ "id": "allow", "label": "Allow once" }));
        assert_eq!(permission["options"][1], serde_json::json!({ "id": "deny", "label": "Deny" }));

        let OpenPrompt::Dialog(url) = open_prompt(&dir, "sid-url") else {
            panic!("an elicitation sidecar is a dialog");
        };
        assert_eq!(url["text"], "Sign in to the scratch server.\nhttps://example.com/scratch-sign-in");
        assert_eq!(url["options"], serde_json::json!([{ "id": "decline", "label": "Decline" }]));

        let logged = std::cell::RefCell::new(Vec::new());
        let cards = scan_with(&dir, |_| Some("trantor".to_string()), |line| logged.borrow_mut().push(line)).unwrap();
        assert_eq!(cards.len(), 3);
        assert!(cards.values().all(|a| a.questions.is_empty() && a.ask.is_none()));
        assert_eq!(cards[&dir.join("sid-perm.json")].dialog.as_ref(), Some(&permission));
        assert_eq!(cards[&dir.join("sid-url.json")].dialog.as_ref(), Some(&url));
        assert!(logged.borrow().is_empty(), "and is not logged as a broken ask on every scan");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn open_prompt_tells_dialogs_from_questions_and_from_nothing() {
        let dir = temp_dir();
        assert_eq!(open_prompt(&dir, "sid-none"), OpenPrompt::Unknown);
        assert_eq!(open_prompt(&dir, "../sid-none"), OpenPrompt::Unknown);
        write_ask(&dir, "sid-ask", Some("tool-1"), "/tmp/trantor");
        assert_eq!(open_prompt(&dir, "sid-ask"), OpenPrompt::Question(Some(serde_json::json!({
            "kind": "tool", "text": "Ship it?", "tool": "AskUserQuestion", "tool_id": "tool-1",
            "ask": [{"header": "Ship", "question": "Ship it?", "multiSelect": false,
                "options": [{"label": "Yes", "description": "Proceed"}]}]}))));
        write_ask(&dir, "sid-anon", None, "/tmp/trantor");
        assert_eq!(open_prompt(&dir, "sid-anon"), OpenPrompt::Question(None), "no tool_use_id, no answerable card");
        write_dialog(&dir, "sid-odd", "permission", &["Always allow"], serde_json::json!({}));
        assert_eq!(open_prompt(&dir, "sid-odd"), OpenPrompt::Unknown, "no known option, no buttons");
        write_dialog(&dir, "sid-relay", "relay_ask", &[], serde_json::json!({}));
        assert_eq!(open_prompt(&dir, "sid-relay"), OpenPrompt::Unknown, "an idle bus question blocks nothing");
        let secret = format!("curl -H 'Authorization: Bearer {}' https://example.com", "a1B2".repeat(6));
        write_dialog(&dir, "sid-secret", "permission", &["Allow once", "Deny"],
            serde_json::json!({ "tool": "Bash", "summary": secret }));
        let OpenPrompt::Dialog(prompt) = open_prompt(&dir, "sid-secret") else {
            panic!("a permission sidecar is a dialog");
        };
        assert_eq!(prompt["text"], "curl -H 'Authorization: [REDACTED:bearer-token]' https://example.com");
        let event = read_sidecar(&dir.join("sid-secret.json"), |_| Some("trantor".into())).unwrap();
        let emitted = serde_json::to_value(event).unwrap();
        assert_eq!(emitted["dialog"], prompt);
        assert!(!emitted.to_string().contains(&"a1B2".repeat(6)));
        let _ = fs::remove_dir_all(dir);
    }

    /// #15166 (4): the sidecar must still hold the id and the pane must still be blocked.
    #[test]
    fn live_choice_presses_one_key_or_refuses() {
        let dir = temp_dir();
        write_dialog(&dir, "sid", "permission", &["Allow once", "Deny"], serde_json::json!({}));
        let pressed = std::cell::RefCell::new(Vec::new());
        let press = |keys: &[&'static str]| {
            pressed.borrow_mut().extend_from_slice(keys);
            Ok(())
        };
        assert_eq!(live_choice(&dir, "sid", "prompt_abc", "allow", || true, press), ChoiceOutcome::Pressed);
        assert_eq!(live_choice(&dir, "sid", "prompt_abc", "deny", || true, press), ChoiceOutcome::Pressed);
        assert_eq!(*pressed.borrow(), vec!["Enter", "Escape"]);
        pressed.borrow_mut().clear();
        assert_eq!(live_choice(&dir, "sid", "prompt_old", "allow", || true, press), ChoiceOutcome::Stale);
        assert_eq!(live_choice(&dir, "sid", "prompt_abc", "allow", || false, press), ChoiceOutcome::Stale);
        assert_eq!(live_choice(&dir, "other", "prompt_abc", "allow", || true, press), ChoiceOutcome::Stale);
        assert_eq!(live_choice(&dir, "sid", "prompt_abc", "accept", || true, press), ChoiceOutcome::NotOffered);
        assert_eq!(live_choice(&dir, "sid", "prompt_abc", "2", || true, press), ChoiceOutcome::NotOffered);
        assert!(pressed.borrow().is_empty(), "a refusal presses nothing");
        let _ = fs::remove_dir_all(dir);
    }

    /// #15735: a form whose one field is a string enum offers its values, and a value is the
    /// measured fill-and-Accept sequence; Decline stays one Escape.
    #[test]
    fn an_enum_form_offers_its_values_and_picks_one_with_the_measured_keys() {
        let dir = temp_dir();
        let detail = serde_json::json!({ "server": "drill-elicit", "message": "pick one", "fields": 1,
            "mode": "form", "field": "choice", "values": ["Continue", "Stop"] });
        write_dialog(&dir, "sid", "elicitation", &["Continue", "Stop", "Decline"], detail.clone());
        let OpenPrompt::Dialog(prompt) = open_prompt(&dir, "sid") else {
            panic!("an enum form is a dialog");
        };
        assert_eq!(prompt["options"], serde_json::json!([
            { "id": "value:0", "label": "Continue" }, { "id": "value:1", "label": "Stop" },
            { "id": "decline", "label": "Decline" }]));
        assert_eq!(prompt["answerable"], true);

        let pressed = std::cell::RefCell::new(Vec::<Vec<&'static str>>::new());
        let press = |keys: &[&'static str]| {
            pressed.borrow_mut().push(keys.to_vec());
            Ok(())
        };
        for choice in ["value:0", "value:1", "decline"] {
            assert_eq!(live_choice(&dir, "sid", "prompt_abc", choice, || true, press), ChoiceOutcome::Pressed);
        }
        assert_eq!(*pressed.borrow(), vec![
            vec!["Backspace", "Right", "Space", "Down", "Enter"],
            vec!["Backspace", "Right", "Down", "Space", "Down", "Enter"],
            vec!["Escape"],
        ]);
        pressed.borrow_mut().clear();
        for choice in ["value:2", "value:01", "value:-1", "value:", "accept", "Continue"] {
            assert_eq!(live_choice(&dir, "sid", "prompt_abc", choice, || true, press),
                ChoiceOutcome::NotOffered, "{choice:?}");
        }
        assert_eq!(live_choice(&dir, "sid", "prompt_abc", "value:0", || false, press), ChoiceOutcome::Stale);
        assert!(pressed.borrow().is_empty(), "a refusal presses nothing");

        write_dialog(&dir, "sid", "elicitation", &["Stop", "Continue", "Decline"], detail.clone());
        let OpenPrompt::Dialog(odd) = open_prompt(&dir, "sid") else { panic!("still a dialog") };
        assert_eq!(odd["options"], serde_json::json!([{ "id": "decline", "label": "Decline" }]),
            "values that disagree with the declared options offer no value");
        write_dialog(&dir, "sid", "permission", &["Continue", "Stop", "Deny"], detail);
        let OpenPrompt::Dialog(perm) = open_prompt(&dir, "sid") else { panic!("still a dialog") };
        assert_eq!(perm["options"], serde_json::json!([{ "id": "deny", "label": "Deny" }]),
            "only an elicitation carries values");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn declared_ask_and_kind_pass_through_and_older_sidecars_carry_none() {
        let dir = temp_dir();
        let project_for = |_: &AskSidecar| Some("trantor".to_string());
        let legacy = write_ask(&dir, "sid-legacy", Some("tool-legacy"), "/tmp/trantor");
        let mut declared_value: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&legacy).unwrap()).unwrap();
        declared_value["session_id"] = serde_json::json!("sid-declared");
        declared_value["kind"] = serde_json::json!("AskUserQuestion");
        declared_value["ask"] = serde_json::json!({
            "question": "Ship it?",
            "options": [{ "label": "Yes", "description": "Proceed" }, { "label": "No" }],
            "multi": true
        });
        fs::write(dir.join("sid-declared.json"), declared_value.to_string()).unwrap();
        let found = scan_with(&dir, project_for, |_| {}).unwrap();
        let by_session = |sid: &str| found.values().find(|ask| ask.session_id == sid).unwrap();
        let declared = by_session("sid-declared");
        assert_eq!(declared.kind, "AskUserQuestion");
        let ask = declared.ask.as_ref().unwrap();
        assert_eq!(ask.question, "Ship it?");
        assert!(ask.multi);
        assert_eq!(ask.options.len(), 2);
        assert_eq!(ask.options[1].description, None);
        let emitted = serde_json::to_value(declared).unwrap();
        assert_eq!(emitted["ask"]["options"][0]["label"], "Yes");
        assert!(emitted["ask"]["options"][1].get("description").is_none());
        let legacy_ask = by_session("sid-legacy");
        assert_eq!(legacy_ask.kind, "");
        assert!(legacy_ask.ask.is_none());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn temp_directory_reconciles_create_replace_and_delete() {
        let dir = temp_dir();
        let project_for = |_: &AskSidecar| Some("trantor".to_string());
        let empty = scan_with(&dir, project_for, |_| {}).unwrap();
        let path = write_ask(&dir, "sid-one", Some("tool-one"), "/tmp/trantor");
        let first = scan_with(&dir, project_for, |_| {}).unwrap();
        let opened = reconcile(&empty, &first);
        assert_eq!(opened.len(), 1);
        assert!(opened[0].open);

        let mut visible_value: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        visible_value["event"] = serde_json::json!("PermissionRequest");
        visible_value["visible_ts"] = serde_json::json!(2);
        fs::write(&path, visible_value.to_string()).unwrap();
        let visible = scan_with(&dir, project_for, |_| {}).unwrap();
        let visibility_update = reconcile(&first, &visible);
        assert_eq!(visibility_update.len(), 1);
        assert!(visibility_update[0].open);
        assert!(visibility_update[0].visible);

        write_ask(&dir, "sid-one", Some("tool-two"), "/tmp/trantor");
        let replaced = scan_with(&dir, project_for, |_| {}).unwrap();
        let replacement = reconcile(&visible, &replaced);
        assert_eq!(replacement.len(), 2);
        assert!(!replacement[0].open);
        assert!(replacement[1].open);
        assert_eq!(replacement[1].tool_use_id.as_deref(), Some("tool-two"));

        fs::remove_file(path).unwrap();
        let gone = scan_with(&dir, project_for, |_| {}).unwrap();
        let closed = reconcile(&replaced, &gone);
        assert_eq!(closed.len(), 1);
        assert!(!closed[0].open);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn malformed_replacement_closes_cached_state_instead_of_sticking_open() {
        let dir = temp_dir();
        let project_for = |_: &AskSidecar| Some("trantor".to_string());
        let path = write_ask(&dir, "sid-one", None, "/tmp/trantor");
        let valid = scan_with(&dir, project_for, |_| {}).unwrap();
        fs::write(path, "not json").unwrap();
        let malformed = scan_with(&dir, project_for, |_| {}).unwrap();
        assert!(malformed.is_empty());
        assert_eq!(reconcile(&valid, &malformed).len(), 1);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn stale_dead_session_is_deleted_and_reconciles_closed() {
        let dir = temp_dir();
        let stale_path = write_ask(&dir, "stale-session", None, "/tmp/trantor");
        let live_path = write_ask(&dir, "live-session", None, "/tmp/trantor");
        let previous = scan_with(&dir, |_| Some("trantor".to_string()), |_| {}).unwrap();
        let logs = std::cell::RefCell::new(Vec::new());
        let current = prune_stale_with(
            previous.clone(),
            STALE_AFTER_MS + 2,
            |session| Ok((session == "live-session").then(|| "w2:p19".to_string())),
            |line| logs.borrow_mut().push(line),
        );
        assert!(!stale_path.exists());
        assert!(live_path.exists());
        assert_eq!(current.len(), 1);
        let closed = reconcile(&previous, &current);
        assert_eq!(closed.len(), 1);
        assert_eq!(closed[0].session_id, "stale-session");
        assert!(!closed[0].open);
        assert!(logs.into_inner()[0].contains("ask stale removed"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn an_open_question_without_its_note_gets_it_back_from_the_transcript() {
        let dir = temp_dir();
        let block = serde_json::json!({"kind": "tool", "tool": "AskUserQuestion", "tool_id": "toolu_1", "ask": [
            {"header": "Clinic", "question": "Which clinic should the pictures come from?", "multiSelect": false,
                "options": [{"label": "Demo clinic", "description": "Made-up patients."}, {"label": "Skip them", "description": ""}]},
            {"header": "Names", "question": "Swap the names?", "multiSelect": false, "options": [{"label": "Yes", "description": ""}, {"label": "No", "description": ""}]}]});
        let screen = "────────────────────────\n  Ask  Clinic   Names   Submit\n\n  │ Which clinic should the pictures come from?\n  ❯ 1. Demo clinic\n       Made-up patients.\n    2. Skip them\n    3. Type something else\n\n  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel\n";
        let restore = |screen: &str, offset| restore_note(&dir, "harbor", "sid", Path::new("/tmp/harbor"), &block, || screen.into(), || offset);
        assert!(restore("", Some(0)).is_err());
        assert!(restore(&screen.replace("Demo clinic", "Another clinic"), Some(0)).is_err(), "another question");
        assert!(restore(&screen.replace("❯ 1. Demo clinic", "  1. Demo clinic").replace("  2. Skip", "❯ 2. Skip"), Some(0)).is_err(), "someone is choosing on the Mac");
        assert!(restore(screen, Some(3)).is_err(), "scrolled up");
        assert!(restore(&format!("{screen}more output\n"), Some(0)).is_err(), "the picker is no longer the last thing");
        assert!(session_sidecar(&dir, "sid").is_none());
        // As Claude Code 2.1.358 draws it, with the session's name under the picker.
        let named = format!("› Message from @helper: two points to check\n{screen}──────────────────── harbor · Studio phase 2: navigation ─\n");
        assert_eq!(restore(&named, Some(0)), Ok(()));
        let keys = live_answer_keys(&dir, "sid", Some("toolu_1"), vec![AskAnswer { picks: vec![1], other: None }, AskAnswer { picks: vec![0], other: None }]);
        assert_eq!(keys.as_deref(), Some("\x1b[B\r\r\r"));
        assert_eq!(restore(screen, Some(0)), Err("note-open"), "a note that is there is never replaced");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn an_open_question_survives_a_mac_too_busy_to_say_whether_its_session_lives() {
        let dir = temp_dir();
        let path = write_ask(&dir, "busy-session", None, "/tmp/trantor");
        let previous = scan_with(&dir, |_| Some("trantor".to_string()), |_| {}).unwrap();
        for unclear in ["", "{}", "herdr is not reachable"] {
            let current = prune_stale_with(previous.clone(), STALE_AFTER_MS + 2, |session| pane_in_list(unclear, session), |_| {});
            assert_eq!(current.len(), 1, "{unclear}");
            assert!(path.exists(), "{unclear}");
        }
        assert_eq!(pane_in_list(r#"{"result":{"agents":[]}}"#, "busy-session"), Ok(None));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn session_map_wins_then_cwd_falls_back_for_checkout_and_worktree() {
        let ask = AskSidecar {
            session_id: "mapped-session".into(),
            project: "untrusted".into(),
            cwd: "/dev/other/deep/path".into(),
            tool_use_id: None,
            kind: String::new(),
            ask: None,
            questions: Vec::new(),
            detail: None,
            event: "PreToolUse".into(),
            visible_ts: None,
            ts: 0,
        };
        assert_eq!(
            resolve_project_with(
                &ask,
                "other\tother-session\ntrantor\tmapped-session\n",
                Path::new("/bus"),
                "/dev",
            )
            .as_deref(),
            Some("trantor"),
        );

        let mut checkout = ask.clone();
        checkout.session_id = "unmapped".into();
        checkout.cwd = "/dev/trantor/apps/desktop".into();
        assert_eq!(
            resolve_project_with(&checkout, "", Path::new("/bus"), "/dev").as_deref(),
            Some("trantor"),
        );
        checkout.cwd = "/bus/worktrees/trantor/codex".into();
        assert_eq!(
            resolve_project_with(&checkout, "", Path::new("/bus"), "/dev").as_deref(),
            Some("trantor"),
        );
    }

    #[test]
    fn herdr_agent_list_routes_by_reported_session() {
        let raw = r#"{"result":{"agents":[
          {"pane_id":"w2:p8","agent_session":{"kind":"id","value":"orch"}},
          {"pane_id":"w2:p19","agent_session":{"kind":"id","value":"drill"}}
        ]}}"#;
        assert_eq!(pane_for_session(raw, "drill").as_deref(), Some("w2:p19"));
        assert_eq!(pane_for_session(raw, "missing"), None);
    }

    #[test]
    fn answer_routes_by_session_and_sends_immediately() {
        let steps = std::cell::RefCell::new(Vec::new());
        answer_session_with(
            "session-one",
            "\r",
            |_| {
                steps.borrow_mut().push("resolve".to_string());
                Some("w2:p19".to_string())
            },
            |pane, _| {
                steps.borrow_mut().push(format!("send:{pane}"));
                Ok(())
            },
        )
        .unwrap();
        let steps = steps.into_inner();
        assert_eq!(steps[0], "resolve");
        assert_eq!(steps[1], "send:w2:p19");
    }

    #[test]
    fn drill_reads_real_herdr_workspace_shape() {
        let value = serde_json::json!({
            "result": {
                "workspace": { "workspace_id": "w9" },
                "root_pane": { "pane_id": "w9:p1" }
            }
        });
        assert_eq!(workspace_ids(&value), Some(("w9".into(), "w9:p1".into())));
    }

    #[test]
    fn drill_retries_only_the_transient_agent_pane_busy_error() {
        let attempts = std::cell::Cell::new(0);
        let sleeps = std::cell::Cell::new(0);
        let traces = std::cell::RefCell::new(Vec::new());
        let started = start_agent_when_pane_ready(
            || {
                let attempt = attempts.get();
                attempts.set(attempt + 1);
                if attempt < 2 {
                    Err("agent_pane_busy: target is not an available shell".to_string())
                } else {
                    Ok("started")
                }
            },
            |_| sleeps.set(sleeps.get() + 1),
            |line| traces.borrow_mut().push(line),
        )
        .unwrap();
        assert_eq!(started, "started");
        assert_eq!(attempts.get(), 3);
        assert_eq!(sleeps.get(), 2);
        assert!(traces.borrow()[0].starts_with("drill pane ready after "));

        let fatal_attempts = std::cell::Cell::new(0);
        let error = start_agent_when_pane_ready(
            || {
                fatal_attempts.set(fatal_attempts.get() + 1);
                Err::<(), _>("agent_start_failed: bad model".to_string())
            },
            |_| panic!("a non-busy error must not sleep"),
            |_| {},
        )
        .unwrap_err();
        assert_eq!(error, "agent_start_failed: bad model");
        assert_eq!(fatal_attempts.get(), 1);
    }

    #[test]
    fn drill_reads_webview_and_mount_timestamps_from_trace() {
        let trace = concat!(
            "x ask event in webview session=s1 open=true ts=110\n",
            "x ask card mounted session=s1 tool=t1 ts=125\n",
        );
        assert_eq!(
            trace_timestamp(trace, "ask event in webview", "s1"),
            Some(110)
        );
        assert_eq!(trace_timestamp(trace, "ask card mounted", "s1"), Some(125));
    }

    #[test]
    fn drill_matches_the_ask_result_and_post_answer_advance() {
        let raw = concat!(
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_drill","name":"AskUserQuestion","input":{"questions":[{"question":"TRANTOR ASK DRILL warm-1: continue?"}]}}]}}"#,
            "\n",
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_drill","content":"Continue"}]}}"#,
            "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"ASK-DRILL-ADVANCED warm-1 Continue"}]}}"#,
            "\n",
        );
        assert_eq!(transcript_facts(raw, "warm-1"), (true, true));
        assert_eq!(transcript_facts(raw, "cold-1"), (false, false));
    }
}

#[cfg(test)]
#[path = "asks_answer_tests.rs"]
mod answer_tests;

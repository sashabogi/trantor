//! Phone chat relay (#12130): the transcript decoder and herdr remain the owners of chat and delivery.
use crate::{asks, chat, herdr, hub, identity, local_sessions, panes, screen_prompt, session_check};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU8, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant, SystemTime},
};
use tokio::sync::mpsc;
use tauri::Emitter;

#[path = "remote_crew.rs"]
mod crew;
#[path = "remote_history.rs"]
pub(crate) mod history;
#[path = "remote_controls.rs"]
mod controls;

const WINDOW: usize = 400;
const PUBLISH_BYTES: usize = 64 * 1024;
const CLAIM_RENEW_INTERVAL: Duration = Duration::from_secs(30);
const TICK: Duration = Duration::from_millis(1500);
const UNKNOWN_PROMPT_TITLE: &str = "The session is waiting on a prompt in its terminal";
static ENABLED: OnceLock<AtomicBool> = OnceLock::new();
static EVENTS: OnceLock<mpsc::UnboundedSender<RelayEvent>> = OnceLock::new();
static CONNECTIONS: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);
static SETTING_WRITE: Mutex<()> = Mutex::new(());

fn preference(config: &Value) -> bool {
    config
        .get("relayChatToPhone")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

fn enabled() -> &'static AtomicBool {
    ENABLED.get_or_init(|| AtomicBool::new(relay_chat_get().unwrap_or(false)))
}

#[tauri::command]
pub(crate) fn relay_chat_get() -> Result<bool, String> {
    let config = read_config(&crate::desktop_bus_dir().join("config.json"))?;
    Ok(preference(&config))
}

pub(crate) fn read_config(path: &Path) -> Result<Value, String> {
    match std::fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str(&raw).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(e.to_string()),
    }
}

fn save_preference(path: &Path, on: bool) -> Result<(), String> {
    save_preference_for(path, "relayChatToPhone", on)
}

fn save_preference_for(path: &Path, key: &str, on: bool) -> Result<(), String> {
    let mut config = read_config(path)?;
    config
        .as_object_mut()
        .ok_or("config.json is not an object")?
        .insert(key.into(), json!(on));
    crate::config_file::write(path, &config)
}

pub(crate) fn save_setting(key: &str, on: bool) -> Result<(), String> {
    let _guard = crate::lock_or_recover(&SETTING_WRITE);
    save_preference_for(&crate::desktop_bus_dir().join("config.json"), key, on)
}

#[tauri::command]
pub(crate) fn relay_chat_set(on: bool) -> Result<bool, String> {
    let _guard = crate::lock_or_recover(&SETTING_WRITE);
    save_preference(&crate::desktop_bus_dir().join("config.json"), on)?;
    enabled().store(on, Ordering::SeqCst);
    Ok(on)
}

trait Hub {
    fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> impl std::future::Future<Output = Result<(u16, Value), String>> + Send;
}

struct LiveHub {
    base: String,
}
impl Hub for LiveHub {
    async fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Result<(u16, Value), String> {
        // hub_request signs the exact body through identity::sign and recovers local enrollment.
        let response = hub::hub_request(
            self.base.clone(),
            method.into(),
            path.into(),
            body.map(|v| v.to_string()),
        )
        .await?;
        let value = serde_json::from_str(&response.body).map_err(|e| format!("{path}: {e}"))?;
        Ok((response.status, value))
    }
}

fn require_ok(status: u16, body: &Value) -> Result<(), String> {
    if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(format!(
            "hub HTTP {status}: {}",
            body.get("error").unwrap_or(body)
        ))
    }
}

// #12161: a claimed prompt may carry photo attachments. The hub stores the bytes; the relay
// downloads them to ~/.agent-bus/attachments/<project>/<id>-<n>.jpg and appends the absolute
// paths to the prompt text — Claude Code reads image paths it is named.
trait AttachmentFetcher {
    fn fetch(&self, path: &str) -> impl std::future::Future<Output = Result<(u16, Vec<u8>), String>> + Send;
}

struct LiveFetcher {
    base: String,
}
impl AttachmentFetcher for LiveFetcher {
    async fn fetch(&self, path: &str) -> Result<(u16, Vec<u8>), String> {
        identity::request_bytes_capped(&hub::owner_identity(), &self.base, path, ATTACHMENT_BYTES_MAX).await
    }
}

const JPEG_MAGIC: [u8; 3] = [0xff, 0xd8, 0xff];
// Mirrors the hub's per-image cap: the hub refuses uploads over 2 MiB, so anything larger in a
// claim is not a photo this app sent (#12161 review: the download was previously uncapped).
const ATTACHMENTS_MAX: usize = 4;
const ATTACHMENT_BYTES_MAX: usize = 2 * 1024 * 1024;
// Delivered images are read by the agent within minutes of the prompt landing; a day is a
// generous TTL for the local copies (#12161 review: successful sends used to accumulate forever).
const ATTACHMENT_TTL: Duration = Duration::from_secs(24 * 60 * 60);

fn sanitize_file_stem(raw: &str) -> String {
    // Alphanumeric, dash and underscore only: the stem joins a fixed directory as ONE component,
    // so no separator (and no "..") can ever survive into a path.
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') { c } else { '_' })
        .collect();
    if cleaned.is_empty() { "prompt".into() } else { cleaned }
}

fn prompt_id_string(prompt: &Value) -> String {
    match &prompt["id"] {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        _ => String::new(),
    }
}

fn attachments_dir(project: &str) -> PathBuf {
    // The project name comes from the hub's claim payload and joins the attachments root as ONE
    // path component, so it is sanitized exactly like the id stem — no separator, no "..",
    // never absolute (#12161 review: it used to join verbatim and could escape the root).
    crate::desktop_bus_dir().join("attachments").join(sanitize_file_stem(project))
}

fn remove_files(paths: &[PathBuf]) {
    for path in paths { let _ = std::fs::remove_file(path); }
}

async fn download_attachments(
    fetcher: &impl AttachmentFetcher,
    prompt: &Value,
    dir: &Path,
) -> Result<Vec<PathBuf>, String> {
    let metas = prompt["attachments"].as_array().map(Vec::as_slice).unwrap_or_default();
    if metas.len() > ATTACHMENTS_MAX {
        return Err(format!("at most {ATTACHMENTS_MAX} attachments"));
    }
    if metas.is_empty() {
        return Ok(Vec::new());
    }
    let id = prompt_id_string(prompt);
    let stem = sanitize_file_stem(&id);
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut paths = Vec::new();
    for n in 0..metas.len() {
        // A failure after some files landed must leave no orphaned halves behind.
        let fetched = fetcher.fetch(&format!("/session/attachment?id={id}&n={n}")).await;
        let (status, bytes) = match fetched {
            Ok(pair) => pair,
            Err(error) => { remove_files(&paths); return Err(error); }
        };
        if status != 200 {
            remove_files(&paths);
            return Err(format!("hub HTTP {status} fetching attachment {n}"));
        }
        if bytes.len() > ATTACHMENT_BYTES_MAX {
            remove_files(&paths);
            return Err(format!("attachment {n} is over the {ATTACHMENT_BYTES_MAX} byte cap"));
        }
        if !bytes.starts_with(&JPEG_MAGIC) {
            remove_files(&paths);
            return Err(format!("attachment {n} is not a JPEG"));
        }
        let file = dir.join(format!("{stem}-{n}.jpg"));
        if let Err(e) = std::fs::write(&file, &bytes) {
            let _ = std::fs::remove_file(&file);
            remove_files(&paths);
            return Err(e.to_string());
        }
        paths.push(file);
    }
    Ok(paths)
}

/// Delete attachment files older than the TTL, across every project directory (#12161 review:
/// the Mac never cleaned its downloads up). Returns how many files were removed.
fn prune_attachments(root: &Path, ttl: Duration, now: std::time::SystemTime) -> usize {
    let mut removed = 0;
    let Ok(projects) = std::fs::read_dir(root) else { return 0 };
    for project in projects.flatten() {
        let Ok(files) = std::fs::read_dir(project.path()) else { continue };
        for file in files.flatten() {
            let path = file.path();
            if !path.is_file() { continue; }
            let stale = file.metadata().ok()
                .and_then(|m| m.modified().ok())
                .is_some_and(|modified| now.duration_since(modified).map(|age| age > ttl).unwrap_or(false));
            if stale && std::fs::remove_file(&path).is_ok() { removed += 1; }
        }
    }
    removed
}

fn prompt_with_attachments(text: &str, files: &[PathBuf]) -> String {
    if files.is_empty() {
        return text.to_string();
    }
    let list = files
        .iter()
        .map(|p| p.display().to_string())
        .collect::<Vec<_>>()
        .join("\n");
    format!("{text}\n\nAttached images:\n{list}")
}

async fn deliver_prompt_claimed<F, Fut>(
    fetcher: &impl AttachmentFetcher,
    prompt: Value,
    seat: local_sessions::HerdrSeat,
    dir: &Path,
    deliver: F,
) -> Value
where
    F: FnOnce(String, String) -> Fut,
    Fut: std::future::Future<Output = panes::PromptDelivery>,
{
    let files = match download_attachments(fetcher, &prompt, dir).await {
        Ok(files) => files,
        Err(error) => {
            return prompt_result(panes::PromptDelivery {
                outcome: "stalled",
                error: Some(format!("The photo could not be fetched from your hub; nothing was typed. {error}")),
            });
        }
    };
    let text = prompt_with_attachments(prompt["text"].as_str().unwrap_or_default(), &files);
    prompt_result(deliver(seat.surface.clone(), text).await)
}

fn hub_base(project: &str) -> String {
    identity::hub_for_project(project)
        .trim_end_matches('/')
        .to_string()
}

fn hosted() -> Result<Vec<local_sessions::HerdrSeat>, String> {
    let raw = match std::fs::read_to_string(crate::desktop_bus_dir().join("crew-windows.txt")) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.to_string()),
    };
    Ok(local_sessions::parse_herdr_seats(&raw)
        .into_iter()
        .filter(|seat| seat.kind == "orch")
        .collect())
}

/// A question asked from inside a Code Mode REPL script: Claude Code gives its inner tool calls a
/// `repl_` tool_use_id.
fn is_repl_question(block: &Value) -> bool {
    block["tool_id"].as_str().is_some_and(asks::repl_question)
}

#[derive(Default)]
struct Mirror {
    session: String,
    agent: String,
    path: PathBuf,
    tail: chat::TranscriptTail,
    size: Option<u64>,
    total: usize,
    turns: Vec<Value>,
    meta: chat::ChatMeta,
    working: Option<bool>,
    controls: Value,
    controls_sampled: u64,
    last_mode: Option<(std::time::Instant, &'static str)>,
    /// herdr's blocked bit for the seat's pane, sampled every tick (#15166).
    blocked: bool,
    /// The pending prompt the phone is shown while blocked; None while the session takes input.
    prompt: Option<Value>,
    /// The sidecar's question card while the pane is blocked on an AskUserQuestion (#15696).
    question: Option<Value>,
    /// When the current blocked spell with no sidecar began: its id and `since` hold while it lasts.
    unknown_since: Option<u64>,
    note_checked: u64,
    have: usize,
    verify_have: bool,
    published: Vec<Value>,
    dirty: bool,
    connection: u64,
    /// The transcript read error now in effect, so a lasting one is logged once, not every tick.
    read_error: Option<String>,
}

fn redact_mirror_text(value: &mut Value) {
    match value {
        Value::String(text) => *text = panes::redact(text),
        Value::Array(values) => values.iter_mut().for_each(redact_mirror_text),
        Value::Object(values) => values.values_mut().for_each(redact_mirror_text),
        _ => {}
    }
}

/// Only completion facts leave the desktop; full output stays in its transcript.
fn attach_result(block: &mut Value, result: &chat::ChatToolResult) {
    block["done"] = json!(true);
    let exit_code = result.exit_code.or_else(|| {
        (block["tool"] == "Bash").then(|| crate::transcript_facts::bash_exit_code(&result.preview, !result.ok)).flatten()
    });
    let failed = !result.ok || exit_code.is_some_and(|code| code != 0);
    block["failed"] = json!(failed);
    if let Some(object) = block.as_object_mut() { object.remove("error"); }
    if failed {
        if let Some(line) = result.preview.lines().map(str::trim).find(|line| {
            !line.is_empty() && !line.strip_prefix("Exit code ")
                .is_some_and(|code| code.trim().parse::<i32>().is_ok())
        }) {
            block["error"] = json!(panes::redact(line).chars().take(300).collect::<String>());
        }
    }
    if block["tool"] == "AskUserQuestion" {
        block["answer"] = json!(panes::redact(&result.preview));
    }
}

impl Mirror {
    /// The log line a transcript read deserves: one when an error starts or changes, one when it
    /// clears, nothing while the state holds. example-project-n's missing transcript printed
    /// the same line every 1.5s for weeks (373,889 lines in app-stderr.log).
    fn note_read(&mut self, project: &str, result: &Result<bool, String>) -> Option<String> {
        match result {
            Err(error) if self.read_error.as_deref() != Some(error.as_str()) => {
                self.read_error = Some(error.clone());
                Some(format!("phone relay transcript {project}: {error} (logged once until it changes)"))
            }
            Ok(_) if self.read_error.take().is_some() => Some(format!("phone relay transcript {project}: readable again")),
            _ => None,
        }
    }

    fn reconnected(&mut self, connection: u64) {
        if self.connection != connection {
            self.connection = connection;
            self.refresh();
        }
    }

    fn refresh(&mut self) {
        self.verify_have = self.have > 0;
        self.dirty = true;
    }

    fn read(&mut self, session: &str, path: &Path) -> Result<bool, String> {
        // Publish the new binding even while its transcript has not been created yet.
        if self.session != session || self.path != path {
            *self = Self {
                session: session.into(), path: path.into(), connection: self.connection,
                dirty: true, ..Self::default()
            };
        }
        let size = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
        if self.size.is_some_and(|old| size < old) {
            *self = Self {
                session: session.into(), path: path.into(), connection: self.connection,
                dirty: true, ..Self::default()
            };
        }
        if self.size == Some(size) {
            return Ok(false);
        }
        let (_, lines, raw_total) = self.tail.read_new_lines(path).map_err(|e| e.to_string())?;
        let snapshot = chat::decode_chat_lines_with_context_window(
            lines,
            raw_total,
            chat::read_context_window(),
        );
        chat::merge_chat_meta(&mut self.meta, snapshot.meta);
        for turn in snapshot.turns {
            let mut value = serde_json::to_value(turn).map_err(|e| e.to_string())?;
            redact_mirror_text(&mut value);
            value["idx"] = json!(self.total);
            self.total += 1;
            self.turns.push(value);
        }
        for turn in &mut self.turns {
            if let Some(blocks) = turn["blocks"].as_array_mut() {
                for block in blocks {
                    if block["kind"] != "tool" { continue; }
                    if let Some(result) = snapshot.results.iter().rev().find(|r| block["tool_id"] == r.tool_id) {
                        attach_result(block, result);
                    }
                }
            }
        }
        if self.turns.len() > WINDOW {
            self.turns.drain(..self.turns.len() - WINDOW);
        }
        self.size = Some(self.tail.byte_offset);
        self.dirty = true;
        Ok(true)
    }

    /// One tick's reading of the pane: the blocked bit and the prompt behind it. A change marks the
    /// mirror dirty so it posts without waiting for a transcript write. Unreachable herdr changes nothing.
    fn observe(
        &mut self,
        session: &str,
        statuses: Option<&HashMap<String, String>>,
        pane: &str,
        now_ms: u64,
        open: impl FnOnce() -> asks::OpenPrompt,
        screen: impl FnOnce() -> String,
    ) {
        let Some(statuses) = statuses else {
            self.working = None;
            return;
        };
        let status = statuses.get(pane).map(String::as_str);
        self.working = status.map(|status| status == "working");
        let blocked = status == Some("blocked");
        // herdr reports a Code Mode pane "working" for the whole time a REPL script waits on an
        // AskUserQuestion (measured on p2N, #15696 drill), so a repl_ question card is read
        // whatever herdr says. Dialogs and unknown blocks still need the blocked bit.
        let sidecar = match open() {
            opened if blocked => Some(opened),
            asks::OpenPrompt::Question(Some(block)) if is_repl_question(&block) => {
                Some(asks::OpenPrompt::Question(Some(block)))
            }
            _ => None,
        };
        if !matches!(sidecar, Some(asks::OpenPrompt::Unknown)) {
            self.unknown_since = None;
        }
        let (prompt, question) = match sidecar {
            None => (None, None),
            Some(asks::OpenPrompt::Question(block)) => (None, block),
            // With several tools at once the note can be about another one, so the screen's own rows win.
            Some(asks::OpenPrompt::Dialog(prompt)) if prompt["kind"] == "permission" => {
                let since = prompt["since"].as_u64().unwrap_or(now_ms);
                (Some(screen_prompt::read(&screen()).map_or(prompt, |live| live.offer(session, since))), None)
            }
            Some(asks::OpenPrompt::Dialog(prompt)) => (Some(prompt), None),
            Some(asks::OpenPrompt::Unknown) => {
                let since = *self.unknown_since.get_or_insert(now_ms);
                let screen = screen();
                (Some(screen_prompt::read(&screen).map_or_else(|| json!({"id": format!("unknown_{session}_{since}"), "kind": "unknown",
                    "title": UNKNOWN_PROMPT_TITLE, "text": panes::screen_lines(&screen),
                    "options": [], "answerable": false, "since": since}), |live| live.offer(session, since))), None)
            }
        };
        if blocked != self.blocked || prompt != self.prompt || question != self.question {
            self.dirty = true;
        }
        self.blocked = blocked;
        self.prompt = prompt;
        self.question = question;
    }

    /// The question the conversation stopped at, when nothing has answered it.
    fn open_question(&self) -> Option<&Value> {
        // Messages of other agents and queued ones still arrive while it waits; only the agent going on ends it.
        let asked = self.turns.iter().rev().find(|turn| turn["role"] == "assistant")?;
        asked["blocks"].as_array()?.iter().rev().find(|block| {
            block["tool"] == "AskUserQuestion" && block["answer"].is_null() && block["done"] != true
                && block["ask"].as_array().is_some_and(|ask| !ask.is_empty()) && !is_repl_question(block)
        })
    }

    /// The turns the hub is sent: the transcript's, plus the sidecar's question card on the last
    /// turn when no transcript block carries that tool_id. Code Mode writes no AskUserQuestion row
    /// while a REPL script waits on one (#15696); an ordinary ask's own block always wins, so it
    /// is never shown twice.
    fn outgoing(&self) -> Vec<Value> {
        let mut turns = self.turns.clone();
        let Some(block) = &self.question else {
            return turns;
        };
        let carried = turns.iter().any(|turn| {
            turn["blocks"].as_array().is_some_and(|blocks| {
                blocks.iter().any(|old| {
                    old["tool"] == "AskUserQuestion" && old["tool_id"] == block["tool_id"]
                })
            })
        });
        if !carried {
            if let Some(blocks) = turns.last_mut().and_then(|turn| turn["blocks"].as_array_mut()) {
                blocks.push(block.clone());
            }
        }
        turns
    }

    fn observe_agent(&mut self, session: &str, agent: &str) {
        if self.session == session && self.agent != agent {
            self.agent = agent.into();
            self.dirty = true;
        }
    }

    fn payload(&self, project: &str, whole: bool) -> Value {
        let outgoing = self.outgoing();
        let mut turns = Vec::new();
        let mut bytes = 0;
        for turn in &outgoing {
            let old = self.published.iter().find(|old| old["idx"] == turn["idx"]);
            let missing = turn["idx"].as_u64().is_some_and(|idx| idx as usize >= self.have);
            if !whole && !missing && old == Some(turn) { continue; }
            let size = turn.to_string().len();
            // A turn is atomic; a single oversized turn still has to make progress.
            if !turns.is_empty() && bytes + size > PUBLISH_BYTES { break; }
            bytes += size;
            turns.push(turn);
        }
        json!({"project": project, "session": self.session, "total": self.total, "turns": turns,
            "prompt": self.prompt,
            "meta": {"working": self.working, "blocked": self.blocked, "agent": self.agent,
                "model": self.meta.model, "context": self.meta.context, "controls": self.controls}})
    }

    async fn publish(
        &mut self,
        project: &str,
        hub: &impl Hub,
        on: &AtomicBool,
    ) -> Result<(), String> {
        if !self.dirty || !on.load(Ordering::SeqCst) {
            return Ok(());
        }
        if self.verify_have {
            let mut url = reqwest::Url::parse("http://hub/session/chat").map_err(|e| e.to_string())?;
            url.query_pairs_mut().append_pair("project", project).append_pair("cursor", "1");
            let path = format!("{}?{}", url.path(), url.query().unwrap_or(""));
            let (status, body) = hub.request("GET", &path, None).await?;
            require_ok(status, &body)?;
            self.have = if body["session"].as_str() == Some(&self.session) {
                self.have.min(body["have"].as_u64().unwrap_or(0) as usize)
            } else { 0 };
            if self.have == 0 { self.published.clear(); }
            self.verify_have = false;
        }
        for attempt in 0..2 {
            if !on.load(Ordering::SeqCst) {
                return Ok(());
            }
            let payload = self.payload(project, self.have == 0);
            let sent = payload["turns"].as_array().cloned().unwrap_or_default();
            let (status, body) = hub.request("POST", "/session/chat", Some(payload)).await?;
            require_ok(status, &body)?;
            self.have = body
                .get("have")
                .and_then(Value::as_u64)
                .ok_or("chat response missing have")? as usize;
            if self.have == 0 && self.total > 0 {
                self.published.clear();
                if attempt == 1 {
                    return Err("hub requested another whole chat window".into());
                }
                continue;
            }
            for turn in sent {
                if !turn["idx"].as_u64().is_some_and(|idx| (idx as usize) < self.have) { continue; }
                self.published.retain(|old| old["idx"] != turn["idx"]);
                self.published.push(turn);
            }
            self.published.retain(|old| self.turns.iter().any(|turn| turn["idx"] == old["idx"]));
            self.dirty = self.payload(project, false)["turns"].as_array().is_some_and(|turns| !turns.is_empty());
            return Ok(());
        }
        Ok(())
    }
}

#[derive(Debug)]
enum RelayEvent {
    Ack {
        base: String,
        body: Value,
    },
    Pickup {
        base: String,
        project: Option<String>,
        include_starts: bool,
    },
    Prompt {
        base: String,
        project: String,
        id: Value,
    },
}

fn queue(event: RelayEvent) {
    if let Some(sender) = EVENTS.get() {
        let _ = sender.send(event);
    }
}

pub(crate) fn stream_connected(base: &str) {
    let mut connections = crate::lock_or_recover(&CONNECTIONS);
    *connections
        .get_or_insert_with(HashMap::new)
        .entry(base.into())
        .or_default() += 1;
    drop(connections);
    queue(RelayEvent::Pickup {
        base: base.into(),
        project: None,
        include_starts: true,
    });
}

pub(crate) fn stream_event(base: &str, raw: &str) {
    if !enabled().load(Ordering::SeqCst) {
        return;
    }
    let Ok(event) = serde_json::from_str::<Value>(raw) else {
        return;
    };
    // Archived chats do not require a running seat or a project window.
    if event["type"] == "history.requested" {
        history::requested(base, &event);
        return;
    }
    if event["type"] != "chat.prompt" {
        return;
    }
    if let (Some(project), Some(id)) = (event["project"].as_str(), event.get("id")) {
        queue(RelayEvent::Prompt {
            base: base.into(),
            project: project.into(),
            id: id.clone(),
        });
    }
}

async fn claim_and_execute<F, Fut>(
    hub: &impl Hub,
    host: &str,
    project: &str,
    id: Value,
    on: &AtomicBool,
    machine: &str,
    deliver: F,
) -> Result<Option<Value>, String>
where
    F: FnOnce(Value, ClaimExecution) -> Fut,
    Fut: std::future::Future<Output = Value>,
{
    if !on.load(Ordering::SeqCst) {
        return Ok(None);
    }
    let (status, body) = hub
        .request(
            "POST",
            "/session/prompt/claim",
            Some(json!({"id": id, "host": host, "machine": machine})),
        )
        .await?;
    if status == 409 {
        return Ok(None);
    }
    require_ok(status, &body)?;
    let prompt = &body["prompt"];
    let is_crew = prompt["kind"] == "crew";
    let error = if prompt["id"] != id
        || prompt["project"] != project
        || (!is_crew && prompt["kind"] != "answer" && !prompt["text"].is_string())
    {
        Some("Hub claim returned an invalid prompt; nothing was executed.")
    } else if !on.load(Ordering::SeqCst) {
        Some("Relay chat to my phone was turned off; nothing was executed.")
    } else {
        None
    };
    let mut result = match error {
        Some(error) if is_crew => crew::failure(error),
        Some(error) => json!({"outcome": "not_ready", "error": error}),
        None => {
            let execution = ClaimExecution::default();
            execute_with_renewal(hub, host, &id, deliver(prompt.clone(), execution.clone()),
                execution, CLAIM_RENEW_INTERVAL).await
        },
    };
    if is_crew && result["outcome"] == "not_ready" {
        result = crew::failure(result["error"].as_str().unwrap_or(CLAIM_LOST));
    }
    result["id"] = id;
    result["host"] = json!(host);
    Ok(Some(result))
}

const CLAIM_LOST: &str = "The hub claim was lost before delivery; nothing was executed.";
const CLAIM_WAITING: u8 = 0;
const CLAIM_EXECUTING: u8 = 1;
const CLAIM_CANCELLED: u8 = 2;

#[derive(Clone, Default)]
struct ClaimExecution(Arc<AtomicU8>);

impl ClaimExecution {
    fn begin(&self) -> bool {
        self.0.compare_exchange(CLAIM_WAITING, CLAIM_EXECUTING, Ordering::SeqCst, Ordering::SeqCst).is_ok()
    }

    fn cancel_before_start(&self) -> bool {
        self.0.compare_exchange(CLAIM_WAITING, CLAIM_CANCELLED, Ordering::SeqCst, Ordering::SeqCst).is_ok()
    }
}

// Keep claims alive while waiting for the project lock as well as while executing the operation.
async fn execute_with_renewal(
    hub: &impl Hub,
    host: &str,
    id: &Value,
    operation: impl std::future::Future<Output = Value>,
    execution: ClaimExecution,
    interval: Duration,
) -> Value {
    tokio::pin!(operation);
    let renewals = async {
        loop {
            tokio::time::sleep(interval).await;
            let result = hub.request("POST", "/session/prompt/claim",
                Some(json!({"id": id, "host": host, "renew": true}))).await;
            if matches!(&result, Ok((409, _))) {
                if execution.cancel_before_start() {
                    eprintln!("phone relay claim {id}: {CLAIM_LOST}");
                    return json!({"outcome": "not_ready", "error": CLAIM_LOST});
                }
                eprintln!("phone relay claim {id} lost after execution started; waiting for its result");
                return std::future::pending::<Value>().await;
            }
            if let Err(error) = result.and_then(|(status, body)| require_ok(status, &body)) {
                eprintln!("phone relay claim renewal: {error}");
            }
        }
    };
    tokio::select! {
        result = &mut operation => result,
        result = renewals => result,
    }
}

fn prompt_result(delivery: panes::PromptDelivery) -> Value {
    json!({"outcome": delivery.outcome, "error": delivery.error})
}

#[cfg(test)]
async fn claim_and_deliver<F, Fut>(
    hub: &impl Hub,
    host: &str,
    project: &str,
    id: Value,
    on: &AtomicBool,
    deliver: F,
) -> Result<Option<Value>, String>
where
    F: FnOnce(Value) -> Fut,
    Fut: std::future::Future<Output = panes::PromptDelivery>,
{
    claim_and_execute(hub, host, project, id, on, "", |prompt, _execution| async move {
        prompt_result(deliver(prompt).await)
    })
    .await
}

async fn deliver_answer<F, Fut>(prompt: &Value, dir: &Path, send: F) -> panes::PromptDelivery
where
    F: FnOnce(String, String) -> Fut,
    Fut: std::future::Future<Output = Result<(), String>>,
{
    let session = prompt["session"].as_str().unwrap_or_default();
    let tool_id = prompt["toolId"].as_str().unwrap_or_default();
    let answers = match prompt.get("answers") {
        Some(answers) => serde_json::from_value::<Vec<asks::AskAnswer>>(answers.clone()),
        None => {
            serde_json::from_value::<asks::AskAnswer>(prompt.clone()).map(|answer| vec![answer])
        }
    };
    let keys = answers
        .ok()
        .and_then(|answers| asks::live_answer_keys(dir, session, Some(tool_id), answers));
    let Some(keys) = keys else {
        return panes::PromptDelivery {
            outcome: "stale",
            error: Some("That question was already answered or replaced.".into()),
        };
    };
    if keys.is_empty() {
        return panes::PromptDelivery {
            outcome: "not_ready",
            error: Some("No answer was selected.".into()),
        };
    }
    match send(session.into(), keys).await {
        Ok(()) => panes::PromptDelivery {
            outcome: "delivered",
            error: None,
        },
        Err(error) => panes::PromptDelivery {
            outcome: "stalled",
            error: Some(error),
        },
    }
}

/// A choice on a question that was read from the screen: the same question must still be on it.
fn answer_screen(prompt: &Value, pane: &str, current: impl Fn() -> bool, begin: impl FnOnce() -> bool) -> Result<bool, String> {
    let text = |key: &str| prompt[key].as_str().unwrap_or_default();
    session_check::still(pane, current)?;
    if !matches!(herdr::pane_scroll(pane, None), Ok(scroll) if scroll.offset_from_bottom == 0) {
        return Err("The terminal on the Mac is scrolled up, so the question can't be checked. Nothing was typed.".into());
    }
    screen_prompt::answer(text("session"), text("toolId"), text("choice"), || panes::visible_screen_checked(pane), |keys| {
        if !begin() { return Err(CLAIM_LOST.into()); }
        herdr::send_text(pane, keys)
    })
}

fn screen_delivery(answered: Result<bool, String>) -> panes::PromptDelivery {
    let (outcome, error) = match answered {
        Ok(true) => ("delivered", None),
        Ok(false) => ("stale", Some("That prompt was already answered or replaced. Nothing was typed.".to_string())),
        Err(error) => ("stalled", Some(error)),
    };
    panes::PromptDelivery { outcome, error }
}

/// A claimed answer row that carries `choice` (#15166): one key on the live dialog, or a refusal.
fn deliver_choice(
    prompt: &Value,
    dir: &Path,
    blocked: impl FnOnce() -> bool,
    press: impl FnOnce(&[&'static str]) -> Result<(), String>,
) -> panes::PromptDelivery {
    let text = |key: &str| prompt[key].as_str().unwrap_or_default();
    let (outcome, error) = match asks::live_choice(
        dir, text("session"), text("toolId"), text("choice"), blocked, press,
    ) {
        asks::ChoiceOutcome::Pressed => ("delivered", None),
        asks::ChoiceOutcome::Stale => ("stale", Some(
            "That prompt was already answered or replaced. Nothing was typed.".to_string())),
        asks::ChoiceOutcome::NotOffered => ("not_ready", Some(
            "That choice is not offered for this prompt. Nothing was typed.".to_string())),
        asks::ChoiceOutcome::Failed(error) => ("stalled", Some(error)),
    };
    panes::PromptDelivery { outcome, error }
}

async fn ack(hub: &impl Hub, body: Value) -> Result<(), String> {
    let (status, response) = hub
        .request("POST", "/session/prompt/ack", Some(body))
        .await?;
    // A lost or expired claim cannot be acknowledged later; retry only recoverable failures.
    if status == 409 {
        eprintln!("phone relay ack refused for a lost or finished claim: {response}");
        return Ok(());
    }
    require_ok(status, &response)
}

fn queued_path(project: &str) -> Result<String, String> {
    let query = reqwest::Url::parse_with_params(
        "http://localhost/session/prompts",
        &[("project", project), ("status", "queued")],
    );
    let url = query.map_err(|error| error.to_string())?;
    Ok(format!(
        "{}?{}",
        url.path(),
        url.query().unwrap_or_default()
    ))
}

async fn deliver_claimed(prompt: Value, seat: local_sessions::HerdrSeat, base: String, execution: ClaimExecution) -> Value {
    if prompt["kind"] == "control" {
        return controls::deliver(&prompt, &seat, &execution).await;
    }
    if prompt["kind"] == "crew" {
        return crew::deliver(&prompt, &seat, enabled(), &crew::LiveRunner, &execution).await;
    }
    let bound_seat = seat.clone();
    let expected = prompt["session"].as_str().unwrap_or_default().to_string();
    let found = tokio::task::spawn_blocking(move || {
        session_check::find(&bound_seat.surface, || {
            chat::ChatBinding::resolve(&bound_seat.project, &bound_seat.agent, None)
                .filter(|b| b.matches_request(&bound_seat.project, &bound_seat.surface, Some(&expected)))
        })
    }).await.unwrap_or(session_check::Found::Unknown);
    let binding = match found {
        session_check::Found::Here(binding) => binding,
        // #17631: with nothing running there is no other session to protect, so the hub can hold it.
        session_check::Found::Gone => return prompt_result(panes::prompt_delivery(Ok(herdr::PromptOutcome::NoAgent))),
        session_check::Found::Changed => return json!({"outcome":"not_ready", "error":"The session changed; refresh before sending."}),
        session_check::Found::Unknown => return json!({"outcome":"not_ready", "error":session_check::BUSY}),
    };
    if prompt["kind"] == "answer" {
        if binding.agent != "claude" {
            return json!({"outcome":"not_ready", "error":"Answer this prompt in the session's terminal on the Mac."});
        }
        let pane = seat.surface.clone();
        let current = tokio::task::spawn_blocking(move || still_hosted(&seat))
            .await
            .unwrap_or(false);
        if !current || !enabled().load(Ordering::SeqCst) {
            return prompt_result(panes::prompt_delivery(Ok(herdr::PromptOutcome::NoAgent)));
        }
        if prompt["toolId"].as_str().is_some_and(|id| id.starts_with(screen_prompt::ID_PREFIX)) {
            let answered = tokio::task::spawn_blocking(move || answer_screen(&prompt, &pane, || binding.current(), || execution.begin()))
                .await.unwrap_or_else(|error| Err(error.to_string()));
            return prompt_result(screen_delivery(answered));
        }
        if prompt["choice"].as_str().is_some_and(|choice| !choice.is_empty()) {
            let pressed = tokio::task::spawn_blocking(move || {
                deliver_choice(
                    &prompt,
                    &crate::desktop_bus_dir().join("asks"),
                    || pane_blocked(&pane),
                    |keys| {
                        session_check::still(&pane, || binding.current())?;
                        if !execution.begin() { return Err(CLAIM_LOST.into()); }
                        panes::press_keys(&pane, keys)
                    },
                )
            })
            .await;
            return prompt_result(pressed.unwrap_or_else(|error| panes::PromptDelivery {
                outcome: "stalled",
                error: Some(error.to_string()),
            }));
        }
        return prompt_result(
            deliver_answer(
                &prompt,
                &crate::desktop_bus_dir().join("asks"),
                |session, keys| async move {
                    tokio::task::spawn_blocking(move || session_check::still(&binding.pane, || binding.current()))
                        .await.map_err(|error| error.to_string())??;
                    if !execution.begin() { return Err(CLAIM_LOST.into()); }
                    asks::ask_answer_session(session, keys).await
                },
            )
            .await,
        );
    }
    let dir = attachments_dir(&prompt_project(&prompt));
    deliver_prompt_claimed(
        &LiveFetcher { base },
        prompt,
        seat,
        &dir,
        move |surface, text| async move {
            tokio::task::spawn_blocking(move || {
                if !enabled().load(Ordering::SeqCst) {
                    return panes::PromptDelivery {
                        outcome: "not_ready",
                        error: Some("Phone relay is off; nothing was typed.".into()),
                    };
                }
                if !binding.current() && herdr::agent_status(&surface).is_some() {
                    return panes::PromptDelivery {
                        outcome: "not_ready",
                        error: Some("The session changed; refresh before sending.".into()),
                    };
                }
                if binding.current() && still_hosted_surface(&surface) {
                    if !execution.begin() {
                        return panes::PromptDelivery { outcome: "not_ready", error: Some(CLAIM_LOST.into()) };
                    }
                    panes::for_phone(panes::deliver_prompt(&surface, &text))
                } else {
                    panes::prompt_delivery(Ok(herdr::PromptOutcome::NoAgent))
                }
            })
            .await
            .unwrap_or_else(|error| panes::PromptDelivery {
                outcome: "stalled",
                error: Some(error.to_string()),
            })
        },
    )
    .await
}

fn prompt_project(prompt: &Value) -> String {
    prompt["project"].as_str().unwrap_or_default().to_string()
}

fn still_hosted_surface(surface: &str) -> bool {
    hosted()
        .ok()
        .is_some_and(|seats| seats.iter().any(|s| s.surface == surface))
}

fn still_hosted(seat: &local_sessions::HerdrSeat) -> bool {
    hosted()
        .ok()
        .is_some_and(|seats| seats.iter().any(|s| s == seat))
}

fn project_lock(
    locks: &mut HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    project: &str,
) -> Arc<tokio::sync::Mutex<()>> {
    locks.entry(project.into()).or_default().clone()
}

async fn hosted_claim<F, Fut>(
    hub: &impl Hub,
    host: &str,
    project: &str,
    id: Value,
    on: &AtomicBool,
    machine: &str,
    seats: &[local_sessions::HerdrSeat],
    deliver: F,
) -> Result<Option<Value>, String>
where
    F: FnOnce(Value, local_sessions::HerdrSeat, ClaimExecution) -> Fut,
    Fut: std::future::Future<Output = Value>,
{
    let Some(seat) = seats
        .iter()
        .find(|s| s.kind == "orch" && s.project == project)
        .cloned()
    else {
        return Ok(None);
    };
    claim_and_execute(hub, host, project, id, on, machine, |prompt, execution| deliver(prompt, seat, execution)).await
}

fn start_addressed_here(prompt: &Value, machine: &str) -> bool {
    prompt["kind"] == "crew" && prompt["action"] == "start"
        && !machine.is_empty() && prompt["machine"].as_str() == Some(machine)
}

async fn unhosted_start_claim<F, Fut>(
    hub: &impl Hub, host: &str, project: &str, id: Value,
    on: &AtomicBool, machine: &str, deliver: F,
) -> Result<Option<Value>, String>
where
    F: FnOnce(Value, ClaimExecution) -> Fut,
    Fut: std::future::Future<Output = Value>,
{
    let (status, body) = hub.request("GET", &queued_path(project)?, None).await?;
    require_ok(status, &body)?;
    let eligible = body["prompts"].as_array().is_some_and(|rows| rows.iter().any(|p|
        p["id"] == id && p["project"] == project && start_addressed_here(p, machine)));
    if !eligible { return Ok(None); }
    claim_and_execute(hub, host, project, id, on, machine, deliver).await
}

/// #13918: a queued row is this Mac's to claim only when it names no machine or names this Mac's
/// label. An unlabelled Mac claims unaddressed rows only, so a remotehost-addressed command never
/// runs here even when the hub would let the claim through.
fn addressed_here(prompt: &Value, label: &str) -> bool {
    match prompt["machine"].as_str().unwrap_or_default() {
        "" => true,
        m => !label.is_empty() && m == label,
    }
}

async fn prompt_worker(mut events: mpsc::UnboundedReceiver<RelayEvent>, app: tauri::AppHandle) {
    let mut pending_acks: VecDeque<(String, Value)> = VecDeque::new();
    let mut locks = HashMap::new();
    loop {
        // Expired downloads are swept on the idle tick; the walk is a directory listing of a
        // handful of files, so running it every turn costs nothing measurable.
        prune_attachments(
            &crate::desktop_bus_dir().join("attachments"),
            ATTACHMENT_TTL,
            std::time::SystemTime::now(),
        );
        // Retry only the acknowledgment: a lost reply must never cause a second delivery.
        for _ in 0..pending_acks.len() {
            if let Some((base, body)) = pending_acks.pop_front() {
                if let Err(error) = ack(&LiveHub { base: base.clone() }, body.clone()).await {
                    eprintln!("phone relay ack: {error}");
                    pending_acks.push_back((base, body));
                }
            }
        }
        let event = match tokio::time::timeout(TICK, events.recv()).await {
            Ok(Some(event)) => event,
            Ok(None) => return,
            Err(_) => continue,
        };
        let event = match event {
            RelayEvent::Ack { base, body } => {
                pending_acks.push_back((base, body));
                continue;
            }
            event => event,
        };
        if !enabled().load(Ordering::SeqCst) {
            continue;
        }
        let seats = match tokio::task::spawn_blocking(hosted).await {
            Ok(Ok(seats)) => seats,
            _ => continue,
        };
        match event {
            RelayEvent::Pickup { base, project, include_starts } => {
                let machine = crate::agent_cli::local_machine_label();
                if include_starts && !machine.is_empty() {
                    let hub = LiveHub { base: base.clone() };
                    if let Ok((200, body)) = hub.request("GET", "/session/prompts?status=queued", None).await {
                        for prompt in body["prompts"].as_array().into_iter().flatten() {
                            if start_addressed_here(prompt, &machine) {
                                if let (Some(project), Some(id)) = (prompt["project"].as_str(), prompt.get("id")) {
                                    if hub_base(project) == base {
                                        queue(RelayEvent::Prompt { base: base.clone(), project: project.into(), id: id.clone() });
                                    }
                                }
                            }
                        }
                    }
                }
                for seat in seats
                    .iter()
                    .filter(|seat| project.as_ref().is_none_or(|p| p == &seat.project))
                {
                    if !enabled().load(Ordering::SeqCst) {
                        break;
                    }
                    if hub_base(&seat.project) != base {
                        continue;
                    }
                    let hub = LiveHub { base: base.clone() };
                    let result = match queued_path(&seat.project) {
                        Ok(path) => hub.request("GET", &path, None).await,
                        Err(error) => Err(error),
                    };
                    match result {
                        Ok((status, body)) if (200..300).contains(&status) => {
                            if let Some(prompts) = body["prompts"].as_array() {
                                for prompt in prompts {
                                    if prompt["project"] == seat.project && addressed_here(prompt, &machine) {
                                        if let Some(id) = prompt.get("id") {
                                            queue(RelayEvent::Prompt {
                                                base: base.clone(),
                                                project: seat.project.clone(),
                                                id: id.clone(),
                                            });
                                        }
                                    }
                                }
                            }
                        }
                        other => eprintln!("phone relay queued pickup: {other:?}"),
                    }
                }
            }
            RelayEvent::Prompt { base, project, id } => {
                if hub_base(&project) != base {
                    continue;
                }
                let lock = project_lock(&mut locks, &project);
                let app = app.clone();
                tokio::spawn(async move {
                    // Claim promptly so a queued command does not expire behind a slow one.
                    let seats = tokio::task::spawn_blocking(hosted).await;
                    let Ok(Ok(seats)) = seats else {
                        return;
                    };
                    if !seats.iter().any(|s| s.kind == "orch" && s.project == project) {
                        let _guard = lock.lock().await;
                        match unhosted_start_claim(
                            &LiveHub { base: base.clone() }, &hub::owner_identity(), &project, id,
                            enabled(), &crate::agent_cli::local_machine_label(),
                            |prompt, execution| async move {
                                crew::start_project(&prompt, enabled(), &crew::StartRunner, &execution).await
                            },
                        ).await {
                            Ok(Some(body)) => queue(RelayEvent::Ack { base, body }),
                            Ok(None) => {},
                            Err(error) => eprintln!("phone project start: {error}"),
                        }
                        return;
                    }
                    let result = hosted_claim(
                        &LiveHub { base: base.clone() },
                        &hub::owner_identity(),
                        &project,
                        id,
                        enabled(),
                        &crate::agent_cli::local_machine_label(),
                        &seats,
                        {
                            let base = base.clone();
                            move |prompt, seat, execution| async move {
                                let _guard = lock.lock().await;
                                let control = prompt["kind"] == "control";
                                let project = seat.project.clone();
                                let result = deliver_claimed(prompt, seat, base, execution).await;
                                if control { let _ = app.emit("session-controls-changed", project); }
                                result
                            }
                        },
                    )
                    .await;
                    match result {
                        Ok(Some(body)) => queue(RelayEvent::Ack { base, body }),
                        Ok(None) => {}
                        Err(error) => eprintln!("phone relay claim: {error}"),
                    }
                });
            }
            RelayEvent::Ack { .. } => unreachable!(),
        }
    }
}

fn epoch_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn pane_blocked(pane: &str) -> bool {
    herdr::agent_statuses().is_some_and(|map| map.get(pane).is_some_and(|status| status == "blocked"))
}

// On macOS Instant measures awake uptime. Slow samples advance both clocks together.
#[derive(Default)]
struct SampleClock {
    previous: Option<(SystemTime, Instant)>,
}

impl SampleClock {
    fn woke(&mut self, wall: SystemTime, uptime: Instant) -> bool {
        let Some((last_wall, last_uptime)) = self.previous.replace((wall, uptime)) else {
            return false;
        };
        let elapsed = wall.duration_since(last_wall).unwrap_or_default();
        elapsed.saturating_sub(uptime.saturating_duration_since(last_uptime)) >= TICK * 4
    }
}

fn sample_hosted_mirror(
    mirrors: &mut HashMap<(String, String), Mirror>,
    key: (String, String),
    connection: u64,
    woke: bool,
    send: impl FnOnce(RelayEvent),
) -> &mut Mirror {
    use std::collections::hash_map::Entry;
    let entry = mirrors.entry(key);
    // A new stream already queued pickup for the whole hub. A surviving one needs only this seat.
    let resume = woke && matches!(&entry, Entry::Occupied(e) if e.get().connection == connection);
    let new = matches!(&entry, Entry::Vacant(_));
    if new || resume {
        let (base, project) = entry.key();
        send(RelayEvent::Pickup {
            base: base.clone(),
            project: Some(project.clone()),
            include_starts: new,
        });
    }
    let mirror = entry.or_default();
    if resume {
        mirror.refresh();
    }
    mirror.reconnected(connection);
    mirror
}

pub(crate) fn start(app: tauri::AppHandle) {
    let (sender, receiver) = mpsc::unbounded_channel();
    if EVENTS.set(sender).is_err() {
        return;
    }
    tauri::async_runtime::spawn(prompt_worker(receiver, app.clone()));
    tauri::async_runtime::spawn(crew::roster_worker());
    tauri::async_runtime::spawn(async move {
        let mut mirrors: HashMap<(String, String), Mirror> = HashMap::new();
        let mut clock = SampleClock::default();
        let mut next_streams = Instant::now();
        loop {
            if !enabled().load(Ordering::SeqCst) {
                mirrors.clear();
                clock = SampleClock::default();
                tokio::time::sleep(TICK).await;
                continue;
            }
            if Instant::now() >= next_streams {
                next_streams = Instant::now() + Duration::from_secs(60);
                history::listen(&app).await;
            }
            let woke = clock.woke(SystemTime::now(), Instant::now());
            let sampled = tokio::task::spawn_blocking(move || {
                let seats = hosted()?;
                let connections = crate::lock_or_recover(&CONNECTIONS)
                    .clone()
                    .unwrap_or_default();
                let mut hosts = Vec::new();
                // #14775: one agent.list per tick; an agent.get per seat failed every tick on bare-shell panes
                let mut statuses = None;
                for seat in seats {
                    let base = hub_base(&seat.project);
                    let key = (base.clone(), seat.project.clone());
                    hosts.push(key.clone());
                    let connection = connections.get(&base).copied().unwrap_or(0);
                    let mirror = sample_hosted_mirror(&mut mirrors, key, connection, woke, queue);
                    if let Some(binding) = chat::ChatBinding::resolve(&seat.project, &seat.agent, None) {
                        let session = binding.session_id.clone();
                        {
                            let path = binding.path();
                            let read = mirror.read(&session, &path);
                            if let Some(line) = mirror.note_read(&seat.project, &read) {
                                eprintln!("{line}");
                            }
                        }
                        mirror.observe_agent(&session, &binding.agent);
                        if epoch_millis().saturating_sub(mirror.controls_sampled) >= 15_000 {
                            mirror.read_controls(&binding);
                            mirror.controls_sampled = epoch_millis();
                        }
                        let map = statuses.get_or_insert_with(herdr::agent_statuses);
                        mirror.observe(
                            &session, map.as_ref(), &seat.surface, epoch_millis(),
                            || if binding.agent == "claude" {
                                asks::open_prompt(&crate::desktop_bus_dir().join("asks"), &session)
                            } else { asks::OpenPrompt::Unknown },
                            || panes::visible_screen(&seat.surface),
                        );
                        if binding.agent == "claude" && epoch_millis().saturating_sub(mirror.note_checked) >= 10_000 {
                            if let Some(question) = mirror.open_question() {
                                let _ = asks::restore_note(
                                    &crate::desktop_bus_dir().join("asks"), &seat.project, &session, &binding.worktree, question,
                                    || panes::visible_screen(&seat.surface),
                                    || herdr::pane_scroll(&seat.surface, None).ok().map(|scroll| scroll.offset_from_bottom),
                                );
                                mirror.note_checked = epoch_millis();
                            }
                        }
                    } else {
                        *mirror = Mirror { connection, ..Mirror::default() };
                    }
                }
                mirrors.retain(|key, _| hosts.contains(key));
                Ok::<_, String>((mirrors, hosts))
            })
            .await;
            match sampled {
                Ok(Ok((next, hosts))) => {
                    mirrors = next;
                    for (base, project) in hosts {
                        hub::start_stream(app.clone(), base.clone()).await;
                        if let Some(mirror) = mirrors.get_mut(&(base.clone(), project.clone())) {
                            if !mirror.session.is_empty() {
                                if let Err(error) =
                                    mirror.publish(&project, &LiveHub { base }, enabled()).await
                                {
                                    eprintln!("phone relay publish {project}: {error}");
                                }
                            }
                        }
                    }
                }
                other => {
                    eprintln!(
                        "phone relay sampling: {}",
                        match other {
                            Ok(Err(error)) => error,
                            Err(error) => error.to_string(),
                            _ => String::new(),
                        }
                    );
                    mirrors = HashMap::new();
                }
            }
            tokio::time::sleep(TICK).await;
        }
    });
}

#[cfg(test)]
#[path = "remote_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "remote_delta_tests.rs"]
mod delta_tests;

#[cfg(test)]
#[path = "remote_provider_tests.rs"]
mod provider_tests;

#[cfg(test)]
mod wake_tests {
    use super::*;

    fn samples(times: &[(u64, u64)]) -> Vec<bool> {
        let mut clock = SampleClock::default();
        let start = Instant::now();
        times.iter().map(|&(wall, uptime)| {
            clock.woke(SystemTime::UNIX_EPOCH + Duration::from_secs(wall), start + Duration::from_secs(uptime))
        }).collect()
    }

    #[test]
    fn busy_machine_advances_both_clocks() {
        assert_eq!(samples(&[(0, 0), (90, 90), (94, 92)]), [false; 3]);
    }

    #[test]
    fn clock_set_back_rebases_the_next_sample() {
        assert_eq!(samples(&[(90, 0), (10, 2), (12, 4), (32, 6)]), [false, false, false, true]);
    }

    #[test]
    fn consecutive_sleeps_each_trigger_once() {
        assert_eq!(samples(&[(0, 0), (60, 2), (90, 4), (92, 6)]), [false, true, true, false]);
    }

    #[derive(Default)]
    struct IdleHub(Mutex<Vec<String>>);

    impl Hub for IdleHub {
        async fn request(&self, method: &str, path: &str, body: Option<Value>) -> Result<(u16, Value), String> {
            if method == "GET" {
                assert!(path.contains("cursor=1"));
                return Ok((200, json!({"session": "idle", "have": 1})));
            }
            assert_eq!((method, path), ("POST", "/session/chat"));
            let body = body.unwrap();
            assert_eq!(body["turns"], json!([]));
            self.0.lock().unwrap().push(body["project"].as_str().unwrap().to_owned());
            Ok((200, json!({"have": 1})))
        }
    }

    #[tokio::test]
    async fn surviving_stream_refreshes_each_hosted_mirror_once() {
        let hub = IdleHub::default();
        let on = AtomicBool::new(true);
        let key = |project: &str| ("hub".to_string(), project.to_string());
        let mut mirrors = HashMap::new();
        for project in ["a", "b", "gone"] {
            mirrors.insert(key(project), Mirror { session: "idle".into(), total: 1, connection: 7, have: 1, ..Mirror::default() });
        }
        let mut pickups = Vec::new();
        for woke in samples(&[(0, 0), (60, 2), (62, 4)]) {
            for project in ["a", "b"] {
                let mirror = sample_hosted_mirror(&mut mirrors, key(project), 7, woke, |event| {
                    let RelayEvent::Pickup { base, project: Some(name), include_starts: false } = event else {
                        panic!("wake pickup must be limited to a hosted project");
                    };
                    pickups.push((base, name));
                });
                assert_eq!(mirror.dirty, woke);
                assert_eq!(mirror.verify_have, woke);
                mirror.publish(project, &hub, &on).await.unwrap();
            }
        }
        assert_eq!(pickups, [key("a"), key("b")]);
        assert_eq!(hub.0.lock().unwrap().as_slice(), ["a", "b"]);
        assert!(!mirrors[&key("gone")].dirty);
    }

    #[test]
    fn simultaneous_reconnect_already_has_a_pickup() {
        let key = ("hub".to_string(), "demo".to_string());
        let mut mirrors = HashMap::from([(key.clone(), Mirror::default())]);
        let mirror = sample_hosted_mirror(&mut mirrors, key, 1, true, |_| panic!("duplicate pickup"));
        assert!(mirror.dirty);
        assert_eq!(mirror.connection, 1);
    }
}

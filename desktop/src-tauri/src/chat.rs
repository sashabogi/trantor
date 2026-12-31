#[allow(unused_imports)]
use super::*;

#[path = "chat_controls.rs"]
pub(crate) mod controls;

#[cfg(test)]
#[path = "chat_provider_tests.rs"]
mod provider_tests;

/// The session id of this project's orchestrator conversation. Resolution order is the
/// SYSTEM-CONTRACT §4 identity row: the pane's own herdr report, then `orch-sessions.txt`.
/// Never "the newest transcript": guessing between conversations is the adopt picker's job.
pub(crate) fn orch_session_id(project: &str) -> Option<String> {
    static SESSIONS: SessionMapCache = std::sync::Mutex::new(None);
    orch_session_id_in(
        &desktop_bus_dir(),
        project,
        || cached_agent_sessions(&SESSIONS, herdr::agent_sessions),
        |sid| {
            orchestrator_transcript_path(project, sid)
                .map(|p| p.exists())
                .unwrap_or(false)
        },
    )
}

/// pane id -> reported session, as of one `agent.list`; None inside means herdr was unreachable.
type SessionMap = Option<std::collections::HashMap<String, String>>;
type SessionMapCache = std::sync::Mutex<Option<(Instant, SessionMap)>>;

/// Share a three-second map across projects for read-only consumers (#14775).
/// Live Chat resolves its pane afresh before it grants input.
fn cached_agent_sessions(cache: &SessionMapCache, fetch: impl FnOnce() -> SessionMap) -> SessionMap {
    if let Some((at, map)) = lock_or_recover(cache).as_ref() {
        if at.elapsed() < Duration::from_secs(3) {
            return map.clone();
        }
    }
    let map = fetch();
    *lock_or_recover(cache) = Some((Instant::now(), map.clone()));
    map
}

fn orch_session_id_in(
    bus_dir: &std::path::Path,
    project: &str,
    sessions: impl FnOnce() -> SessionMap,
    transcript_exists: impl Fn(&str) -> bool,
) -> Option<String> {
    let rows = std::fs::read_to_string(bus_dir.join("crew-windows.txt")).unwrap_or_default();
    if let Some(pane) = orch_pane_from_rows(&rows, project) {
        if let Some(sid) = sessions().and_then(|m| m.get(&pane).cloned()) {
            // A pane report can be poisoned by an ephemeral claude run in the same pane (a plugin
            // update registers a sid with no transcript), so it only wins when its transcript exists.
            if transcript_exists(&sid) {
                return Some(sid);
            }
        }
    }
    let raw = std::fs::read_to_string(bus_dir.join("orch-sessions.txt")).ok()?;
    for line in raw.lines() {
        let mut it = line.split('\t');
        if it.next()? == project {
            let sid = it.next()?.trim();
            if !sid.is_empty() {
                return Some(sid.to_string());
            }
        }
    }
    None
}

/// One renderable piece of a turn, decoded from what a Claude transcript actually contains:
/// assistant text/thinking/tool_use, user text/tool_result/image. A raw TUI y/n prompt never
/// reaches the transcript; AskUserQuestion does, as an ordinary tool_use, and `ask` keeps it (#6094).
#[derive(Debug, Clone, Serialize)]
pub(crate) struct ChatBlock {
    /// "text" | "thinking" | "tool" | "image"
    pub(crate) kind: String,
    pub(crate) text: String,
    /// tool blocks only
    pub(crate) tool: Option<String>,
    pub(crate) tool_id: Option<String>,
    /// Set only when `tool == "AskUserQuestion"` and `input.questions` parses — the structured
    /// data the question card renders. None (never an empty vec) on a shape mismatch, so a
    /// surprise input falls back to the plain tool row rather than a broken card.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ask: Option<Vec<AskQuestion>>,
    /// The file an edit-family call targets (Edit/Write/MultiEdit/NotebookEdit), from the tool's
    /// own `file_path` input; the prompt timeline's changed-files line reads it (#14084). None
    /// for every other block.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) path: Option<String>,
    /// Tool-call facts: description (`say`), kind, absolute paths, counts and a diff preview.
    #[serde(flatten)]
    pub(crate) facts: crate::transcript_facts::ToolFacts,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct AskOption {
    pub(crate) label: String,
    pub(crate) description: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AskQuestion {
    pub(crate) header: String,
    pub(crate) question: String,
    pub(crate) multi_select: bool,
    pub(crate) options: Vec<AskOption>,
}

/// Parse an AskUserQuestion tool_use's `input.questions[]` into the question card's data. `?`
/// throughout: any missing/mistyped field means the shape does not match, and the caller falls
/// back to the plain tool row — a card built from a guess would show a person the wrong choices.
pub(crate) fn parse_ask_questions(input: &serde_json::Value) -> Option<Vec<AskQuestion>> {
    let arr = input.get("questions")?.as_array()?;
    let qs: Vec<AskQuestion> = arr
        .iter()
        .filter_map(|q| {
            let question = q.get("question")?.as_str()?.to_string();
            let header = q.get("header").and_then(|h| h.as_str()).unwrap_or("").to_string();
            let multi_select = q.get("multiSelect").and_then(|m| m.as_bool()).unwrap_or(false);
            let options = q
                .get("options")?
                .as_array()?
                .iter()
                .filter_map(|o| {
                    Some(AskOption {
                        label: o.get("label")?.as_str()?.to_string(),
                        description: o
                            .get("description")
                            .and_then(|d| d.as_str())
                            .unwrap_or("")
                            .to_string(),
                    })
                })
                .collect();
            Some(AskQuestion { header, question, multi_select, options })
        })
        .collect();
    if qs.is_empty() { None } else { Some(qs) }
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ChatTurn {
    pub(crate) role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) user_authored: Option<bool>,
    pub(crate) blocks: Vec<ChatBlock>,
    /// When the transcript row that opened this turn was recorded, epoch ms (#14084). A row with
    /// no readable timestamp stays None and the timeline renders no send time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ts: Option<u64>,
    /// A message the operator sent while the agent was mid-turn: recorded, not yet seen. Three
    /// states exist (sent, queued, seen) and the middle one must show; a dequeue marker clears it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) queued: Option<bool>,
    /// The user row of a message that waited in the queue: its queued bubble gives way to it (#18736).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) from_queue: Option<bool>,
    /// The reply is Claude Code's own notice that it stopped trying, with the cause (#18736).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) gave_up: Option<crate::api_retry::Cause>,
}

/// What the agent IS, taken from the transcript rather than asserted: the session itself wrote it,
/// so it is evidence. An empty field renders as absent, never as a default that looks like knowledge.
#[derive(Debug, Clone, Default, Serialize)]
pub(crate) struct ChatMeta {
    pub(crate) model: String,
    pub(crate) version: String,
    pub(crate) branch: String,
    pub(crate) context: ChatContext,
    /// When the newest turn began, epoch ms, from its first transcript row (#18736).
    #[serde(rename = "turnStarted", skip_serializing_if = "Option::is_none")]
    pub(crate) turn_started: Option<u64>,
    #[serde(skip)]
    pub(crate) guard: ContextGuard,
}

/// The context gauge's poison guard (#5572, SYSTEM-CONTRACT §4 "context %"): one usage row far
/// below the session's running max is an artifact, a sustained new level (five rows) re-baselines.
/// The same rule lives in hooks/lib/handoff.mjs so the baton and the gauge never disagree.
#[derive(Debug, Clone, Default)]
pub(crate) struct ContextGuard {
    pub(crate) max: u64,
    pub(crate) recent: Vec<u64>,
    /// A compaction was seen in this batch: whoever absorbs it starts over before its readings.
    pub(crate) reset: bool,
}

impl ContextGuard {
    const RING: usize = 5;
    const FLOOR_FRAC: f64 = 0.4;

    pub(crate) fn push(&mut self, tokens: u64) {
        if tokens == 0 {
            return;
        }
        self.recent.push(tokens);
        if self.recent.len() > Self::RING {
            self.recent.remove(0);
        }
        if tokens > self.max {
            self.max = tokens;
        }
    }

    /// A compaction starts the session over: readings before it say nothing about the window now.
    pub(crate) fn compacted(&mut self) {
        *self = ContextGuard { reset: true, ..ContextGuard::default() };
    }

    pub(crate) fn absorb(&mut self, other: &ContextGuard) {
        if other.reset {
            *self = ContextGuard::default();
        }
        for t in &other.recent {
            self.push(*t);
        }
        if other.max > self.max && !other.reset {
            self.max = other.max;
        }
    }

    pub(crate) fn report(&mut self) -> Option<u64> {
        let last = *self.recent.last()?;
        let floor = (self.max as f64 * Self::FLOOR_FRAC) as u64;
        if last >= floor {
            return Some(last);
        }
        if self.recent.len() == Self::RING && self.recent.iter().all(|r| *r < floor) {
            // Five in a row agree: reality changed. Re-baseline so the guard follows it.
            // `last` came out of the ring, so the max is never below it and the fallback never fires.
            self.max = self.recent.iter().copied().max().unwrap_or(last);
            return Some(last);
        }
        // A transient artifact: report the best recent evidence, never the poisoned row.
        Some(self.recent.iter().copied().max().unwrap_or(last))
    }
}

#[derive(Debug, Clone, Default, Serialize)]
pub(crate) struct ChatContext {
    pub(crate) tokens: Option<u64>,
    pub(crate) window: u64,
    pub(crate) frac: Option<f64>,
}

/// Text the harness injected into the conversation wearing the user's role (hook output, notices,
/// reminders). A closed list of known prefixes, not a length heuristic: a long message from a person
/// is still a message from a person, and a paste (which merely happens to start with a tag) is the
/// operator's own words — `unwrap_pasted` peels its wrapper instead of dropping it (#10027).
pub(crate) fn is_harness_injection(t: &str) -> bool {
    const MARKERS: &[&str] = &[
        "Stop hook feedback:",
        "[Request interrupted",
        "PostToolUse:",
        "PreToolUse:",
        "SessionStart:",
        "Caveat: The messages below",
        "<system-reminder",
        "<command-name>",
        "<environment_context",
        "<task-notification",
        "[SYSTEM NOTIFICATION",
        // What a script of the session reports back while it works, queued like a typed message (#18439).
        "<event kind=\"",
        "<event nonce=\"",
        "This session is being continued from a previous conversation",
        // The crew boot prompt (bin/crew-runner.mjs kicks every seat off with it). Matched as a
        // SHORT PREFIX on purpose: transcript stores truncate it at various lengths, and the full
        // sentence marker let the truncated tail leak into Sessions titles (#5842).
        "You just joined (your arrival was",
        "NEW BUS MESSAGE for you:",
        "NEW BUS MESSAGES for you:",
    ];
    let t = t.trim_start();
    MARKERS.iter().any(|m| t.starts_with(m)) || is_picture_scale_note(t)
}

/// Claude Code tells the model how far it scaled a picture down. Nobody reads that in the chat.
fn is_picture_scale_note(t: &str) -> bool {
    t.starts_with("[Image: original ") && t.contains(", displayed at ") && t.trim_end().ends_with(']') && !t.trim_end().contains('\n')
}

/// A paste typed into the terminal arrives wrapped in `<pasted_content id="…">…</pasted_content>`
/// (#10027): the wrapper is transport, not content — the operator typed what is inside it. Peel it
/// so chat and Sessions show the words, not the tag. Text without a wrapper passes through.
pub(crate) fn unwrap_pasted(t: &str) -> &str {
    let t = t.trim();
    let Some(rest) = t.strip_prefix("<pasted_content") else {
        return t;
    };
    let Some(gt) = rest.find('>') else {
        return t;
    };
    let inner = &rest[gt + 1..];
    inner.strip_suffix("</pasted_content>").unwrap_or(inner).trim()
}

pub(crate) fn chat_context(tokens: Option<u64>, window: u64) -> ChatContext {
    ChatContext {
        tokens,
        window,
        frac: tokens.and_then(|t| {
            if window > 0 {
                Some(t as f64 / window as f64)
            } else {
                None
            }
        }),
    }
}

pub(crate) fn read_context_window() -> u64 {
    let path = desktop_bus_dir().join("config.json");
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(_) => return 0,
    };
    match serde_json::from_str::<serde_json::Value>(&raw) {
        Ok(v) => v.get("contextWindow").and_then(|w| w.as_u64()).unwrap_or(0),
        Err(_) => 0,
    }
}

pub(crate) fn assistant_usage_tokens(v: &serde_json::Value) -> Option<u64> {
    let usage = v.get("message")?.get("usage")?;
    let mut seen = false;
    let total = [
        "input_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
    ]
    .iter()
    .filter_map(|k| {
        let n = usage.get(*k).and_then(|v| v.as_u64());
        if n.is_some() {
            seen = true;
        }
        n
    })
    .sum();
    if seen {
        Some(total)
    } else {
        None
    }
}

pub(crate) fn text_content(content: &serde_json::Value) -> String {
    match content {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Array(items) => items
            .iter()
            .filter_map(|b| match b.get("type").and_then(|t| t.as_str()) {
                Some("text") => b.get("text").and_then(|t| t.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// What the feed says when Claude Code compacts an idle session just before its prompt cache expires.
pub(crate) const IDLE_COMPACTION_NOTICE: &str = "Claude Code compacted this session while it sat idle, before its prompt cache expired. Earlier messages are now a summary.";

/// True for the informational row that marks an idle compaction. The plain `compact_boundary`
/// row that precedes it is the same for every compaction, so only this row tells the cases apart.
pub(crate) fn idle_compaction_row(v: &serde_json::Value) -> bool {
    v.get("type").and_then(|t| t.as_str()) == Some("system")
        && v.get("subtype").and_then(|s| s.as_str()) == Some("informational")
        && v.get("content")
            .and_then(|c| c.as_str())
            .is_some_and(|c| c.contains("Compacted while idle"))
}

// Explicit transcript authorship wins over legacy text envelopes, including pasted examples.
fn user_authored(v: &serde_json::Value, content: &serde_json::Value) -> bool {
    v["isMeta"] != true && v["promptSource"] != "system"
        && (v["promptSource"] == "typed" || v["isMeta"] == false
            || text_content(content).trim_start().starts_with("<pasted_content"))
}

fn retained_machine_text(text: &str) -> bool {
    let text = text.trim_start();
    ["Stop hook feedback:", "Stop hook blocking error from command",
        "Another Claude session sent a message:", "<cross-session-message", "<agent-message",
        "<teammate-message", "<trantor-inbox", "<system-reminder",
        "You have just taken over via handoff. ",
        "FIRST run `trantor claim` to claim the pending handoff and load your context. "]
        .iter().any(|prefix| text.starts_with(prefix))
}

// Tool traffic and injected context stay absent even when the record marks them as system input.
fn hidden_machine_text(text: &str) -> bool {
    let text = text.trim();
    if text.starts_with("<system-reminder") {
        if let Some((_, body)) = text.split_once('>') {
            let body = body.rsplit_once("</system-reminder").map_or(body, |(body, _)| body);
            return hidden_machine_text(body);
        }
    }
    is_picture_scale_note(text)
        || text.starts_with("Base directory for this skill")
        || text.starts_with("# AGENTS.md instructions")
        || text.starts_with("<event ")
        || text.starts_with("<task-notification")
        || text.starts_with("<system>authentic event nonces")
        || text.starts_with("<tools-used-before-summary>")
        || (is_harness_injection(text) && !retained_machine_text(text))
}

fn machine_note(v: &serde_json::Value, content: &serde_json::Value) -> Option<String> {
    if user_authored(v, content) { return None; }
    let text = text_content(content);
    if text.trim().is_empty() || hidden_machine_text(&text) { return None; }
    (v["isMeta"] == true || v["promptSource"] == "system" || retained_machine_text(&text)).then_some(text)
}

fn queued_personal_text(text: &str) -> bool {
    !text.trim().is_empty() && !hidden_machine_text(text) && !retained_machine_text(text)
}

pub(crate) fn bookkeeping_divider_text(v: &serde_json::Value, content: &serde_json::Value) -> Option<String> {
    if v.get("isMeta").and_then(|m| m.as_bool()).unwrap_or(false) {
        let text = text_content(content);
        return if text.trim().is_empty() || is_picture_scale_note(text.trim()) {
            None
        } else {
            Some(text)
        };
    }
    let serde_json::Value::String(s) = content else {
        return None;
    };
    if is_slash_command(s)
        || s.starts_with("<local-command-caveat>")
        || s.starts_with("<local-command-stdout>")
    {
        Some(s.clone())
    } else {
        None
    }
}

/// A slash-command record, not merely text starting with "/": a command's first token is one bare
/// name, an absolute path has more slashes in it. A bare starts_with('/') swallowed a file drop.
pub(crate) fn is_slash_command(s: &str) -> bool {
    let Some(rest) = s.strip_prefix('/') else {
        return false;
    };
    let token = rest.split_whitespace().next().unwrap_or("");
    !token.is_empty()
        && token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == ':')
}

pub(crate) fn merge_chat_meta(current: &mut ChatMeta, next: ChatMeta) {
    if !next.model.is_empty() {
        current.model = next.model;
    }
    if !next.version.is_empty() {
        current.version = next.version;
    }
    if !next.branch.is_empty() {
        current.branch = next.branch;
    }
    if next.context.window > 0 { current.context.window = next.context.window; }
    if next.turn_started.is_some() { current.turn_started = next.turn_started; }
    // Usage rows fold through the persistent guard (#5572): a batch is often ONE row, so the
    // poison filter must live across batches, in the meta the watcher carries — never in the
    // stateless per-batch decode alone.
    current.guard.absorb(&next.guard);
    let stale = if next.guard.reset { None } else { current.context.tokens };
    let tokens = current.guard.report().or(stale);
    current.context = chat_context(tokens, current.context.window);
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ChatToolResult {
    pub(crate) tool_id: String,
    pub(crate) ok: bool,
    pub(crate) preview: String,
    /// Bash only: the command's exit code when the result states it (#14327).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) exit_code: Option<i32>,
    /// Milliseconds between the tool_use row and its tool_result row, when both carry a time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ChatSnapshot {
    pub(crate) turns: Vec<ChatTurn>,
    pub(crate) results: Vec<ChatToolResult>,
    pub(crate) total: usize,
    pub(crate) meta: ChatMeta,
    /// RAW text of every user-role row, UNFILTERED (receipts read the record, not the display —
    /// five delivery false-alarms came from matching against harness-filtered turns; a
    /// bang-command's <bash-input> row, a /compact record, an isMeta row all vanish from
    /// display but all PROVE arrival).
    pub(crate) receipt_texts: Vec<String>,
    /// The batch contained a turn-boundary system row (`turn_duration` / `stop_hook_summary`).
    /// The status stream can freeze on `working` — a dead subscription never delivers the idle
    /// frame (#5993, 40 minutes stuck) — so the transcript itself carries the belt: the batch
    /// that SAYS the turn ended lets the frontend re-seed the status once, no polling.
    pub(crate) turn_ended: bool,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ChatRowsPayload {
    pub(crate) generation: u64,
    pub(crate) project: String,
    #[serde(rename = "sessionId")]
    pub(crate) session_id: String,
    pub(crate) after: usize,
    pub(crate) total: usize,
    pub(crate) turns: Vec<ChatTurn>,
    pub(crate) results: Vec<ChatToolResult>,
    pub(crate) meta: ChatMeta,
    #[serde(rename = "receiptTexts")]
    pub(crate) receipt_texts: Vec<String>,
    /// True when this batch carried the turn-boundary system row (#5993) — the frontend's one
    /// allowed moment to re-seed the pushed status without polling.
    pub(crate) turn_ended: bool,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ChatSessionChangedPayload {
    pub(crate) generation: u64,
    pub(crate) project: String,
    #[serde(rename = "sessionId")]
    pub(crate) session_id: String,
}

#[derive(Debug, Default)]
pub(crate) struct TranscriptTail {
    pub(crate) byte_offset: u64,
    pub(crate) line_offset: usize,
    pub(crate) pending: String,
    repl_dispatches: std::collections::HashMap<(String, String), String>,
    /// What the rows before the next batch left open. The reader of the tail decodes with it.
    pub(crate) carried: Carried,
}

impl TranscriptTail {
    pub(crate) fn reset(&mut self) {
        self.byte_offset = 0;
        self.line_offset = 0;
        self.pending.clear();
        self.repl_dispatches.clear();
        self.carried = Carried::default();
    }

    pub(crate) fn seed_from_raw(&mut self, raw: &str) {
        self.byte_offset = raw.len() as u64;
        let (complete, pending) = complete_line_count(raw);
        self.line_offset = complete;
        self.pending = pending;
        self.repl_dispatches = repl_dispatch_rows(complete_lines(raw));
        self.carried = Carried::from_lines(complete_lines(raw));
    }

    pub(crate) fn push_chunk(&mut self, chunk: &str) -> (usize, Vec<String>, usize) {
        let after = self.line_offset;
        if chunk.is_empty() {
            return (after, Vec::new(), self.line_offset);
        }
        let mut text = String::new();
        if !self.pending.is_empty() {
            text.push_str(&self.pending);
            self.pending.clear();
        }
        text.push_str(chunk);

        let complete = text.ends_with('\n');
        let mut parts: Vec<&str> = text.split('\n').collect();
        if !complete {
            self.pending = parts
                .pop()
                .unwrap_or_default()
                .trim_end_matches('\r')
                .to_string();
        } else if parts.last() == Some(&"") {
            parts.pop();
        }
        let lines = parts
            .into_iter()
            .map(|s| s.trim_end_matches('\r').to_string())
            .collect::<Vec<_>>();
        self.line_offset += lines.len();
        let mut decoded_lines: Vec<String> = self.repl_dispatches.values().cloned().collect();
        update_repl_dispatch_rows(&mut self.repl_dispatches, lines.iter().map(String::as_str));
        decoded_lines.extend(lines);
        (after, decoded_lines, self.line_offset)
    }

    pub(crate) fn read_new_lines(&mut self, path: &Path) -> std::io::Result<(usize, Vec<String>, usize)> {
        let mut f = std::fs::File::open(path)?;
        let len = f.metadata()?.len();
        if len < self.byte_offset {
            self.reset();
        }
        f.seek(SeekFrom::Start(self.byte_offset))?;
        let mut chunk = String::new();
        f.read_to_string(&mut chunk)?;
        self.byte_offset = f.stream_position()?;
        Ok(self.push_chunk(&chunk))
    }
}

pub(crate) fn complete_line_count(raw: &str) -> (usize, String) {
    if raw.is_empty() || raw.ends_with('\n') {
        return (raw.lines().count(), String::new());
    }
    let mut parts: Vec<&str> = raw.split('\n').collect();
    let pending = parts
        .pop()
        .unwrap_or_default()
        .trim_end_matches('\r')
        .to_string();
    (parts.len(), pending)
}

pub(crate) fn complete_lines(raw: &str) -> Vec<&str> {
    if raw.is_empty() {
        return Vec::new();
    }
    let mut parts: Vec<&str> = raw.split('\n').collect();
    if parts.last() == Some(&"") {
        parts.pop();
    } else {
        parts.pop();
    }
    parts
        .into_iter()
        .map(|s| s.trim_end_matches('\r'))
        .collect()
}

pub(crate) fn orchestrator_transcript_path(project: &str, sid: &str) -> Result<PathBuf, String> {
    if let Some((id, agent, path)) = recorded_orchestrator(&desktop_bus_dir(), project) {
        if id == sid {
            if let Some(path) = path.filter(|p| p.is_absolute()) { return Ok(path); }
            if agent != "claude" { return Err("The orchestrator has not recorded its transcript yet".into()); }
        }
    }
    let dir = project_dir(project).ok_or_else(|| format!("no local checkout for {project}"))?;
    Ok(chat_transcript_path(&dir, sid))
}

/// The transcript of the project's orchestrator, when that is Claude Code.
pub(crate) fn claude_orchestrator_transcript(project: &str) -> Option<PathBuf> {
    let sid = orch_session_id(project)?;
    let other = recorded_orchestrator(&desktop_bus_dir(), project).is_some_and(|(_, agent, _)| agent != "claude");
    if other { return None; }
    orchestrator_transcript_path(project, &sid).ok()
}

fn recorded_orchestrator(bus: &Path, project: &str) -> Option<(String, String, Option<PathBuf>)> {
    let raw = std::fs::read_to_string(bus.join("orch-sessions.txt")).ok()?;
    let mut fields = raw.lines().find(|line| line.split('\t').next() == Some(project))?.split('\t');
    fields.next()?;
    let id = fields.next()?.to_string();
    let agent = fields.next().filter(|s| !s.is_empty()).unwrap_or("claude").to_string();
    let path = fields.next().filter(|s| !s.is_empty()).map(PathBuf::from);
    Some((id, agent, path))
}

/// The record names a session, and its transcript is surely not there. An empty id is an agent that is just
/// starting, and a file nobody may look at is no proof.
fn never_written((id, agent, path): &(String, String, Option<PathBuf>), worktree: &Path) -> bool {
    let path = path.clone().or_else(|| (agent == "claude").then(|| chat_transcript_path(worktree, id)));
    !id.is_empty() && path.is_some_and(|path| matches!(path.try_exists(), Ok(false)))
}

/// One line when a wrong record is passed over, not one for each look every two seconds.
fn passed_over(project: &str, wrong: Option<String>, log: impl FnOnce(&str)) {
    static NAMED: std::sync::Mutex<BTreeMap<String, String>> = std::sync::Mutex::new(BTreeMap::new());
    let mut named = lock_or_recover(&NAMED);
    match wrong {
        None => { named.remove(project); }
        Some(line) if named.get(project) == Some(&line) => {}
        Some(line) => { log(&line); named.insert(project.into(), line); }
    }
}

fn chat_transcript_path(dir: &Path, sid: &str) -> PathBuf {
    let slug: String = dir
        .to_string_lossy()
        .chars()
        .map(|c| if c == '/' || c == '.' { '-' } else { c })
        .collect();
    let home = std::env::var("HOME").unwrap_or_default();
    std::path::Path::new(&home)
        .join(".claude/projects")
        .join(&slug)
        .join(format!("{sid}.jsonl"))
}

/// The transcript and input must agree on one local session. History can
/// use the durable map, but it cannot grant a live input handle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatBinding {
    pub(crate) project: String,
    pub(crate) machine: String,
    pub(crate) seat: String,
    pub(crate) pane: String,
    pub(crate) session_id: String,
    pub(crate) worktree: PathBuf,
    pub(crate) agent: String,
    pub(crate) transcript: PathBuf,
}

impl ChatBinding {
    pub(crate) fn resolve(project: &str, seat: &str, machine: Option<&str>) -> Option<Self> {
        Self::resolve_checked(project, seat, machine).ok()
    }

    /// `resolve`, with the check that failed, so the trace can name it (#19157).
    pub(crate) fn resolve_checked(project: &str, seat: &str, machine: Option<&str>) -> Result<Self, String> {
        let local = Self::local_machine(own_machine_names(), machine).ok_or("the session is on another machine")?;
        let bus = desktop_bus_dir();
        let rows = std::fs::read_to_string(bus.join("crew-windows.txt")).map_err(|e| format!("crew-windows.txt: {e}"))?;
        let seats = local_sessions::parse_herdr_seats(&rows);
        let row = seats.iter().find(|r| r.project == project && r.agent == seat).ok_or("no pane is recorded for this seat")?;
        if seats.iter().filter(|r| r.surface == row.surface).count() != 1 {
            return Err(format!("pane {} is recorded for more than one seat", row.surface));
        }
        let dir = match row.kind.as_str() {
            "orch" => project_dir(project).ok_or("the project has no folder")?,
            "herdr" => git_panel::seat_worktree(&bus, project, seat).map_err(|_| "the seat has no worktree")?,
            _ => return Err(format!("the pane is of kind {}", row.kind)),
        };
        let (session_id, harness, cwd) = herdr::chat_session(&row.surface)?;
        let worktree = dir.canonicalize().map_err(|e| format!("the project folder: {e}"))?;
        let orchestrator = row.kind == "orch";
        let (agent, transcript) = Self::source(&bus, project, &worktree, &session_id, &harness, orchestrator).ok_or_else(|| {
            let recorded = recorded_orchestrator(&bus, project).filter(|_| orchestrator);
            let recorded = recorded.map_or_else(|| "none".into(), |(id, kind, _)| format!("{id} ({kind})"));
            format!("no transcript fits: the pane reports {session_id} ({harness}), recorded is {recorded}")
        })?;
        if orchestrator {
            let wrong = recorded_orchestrator(&bus, project).filter(|(id, _, _)| *id != session_id);
            passed_over(project, wrong.map(|(id, kind, _)| format!(
                "chat record wrong project={project}: orch-sessions.txt names {id} ({kind}), which has no transcript; using {session_id} from pane {}", row.surface)), app_trace);
        }
        let binding = Self {
            project: project.to_string(),
            machine: local,
            seat: seat.to_string(),
            pane: row.surface.clone(),
            session_id,
            worktree,
            agent,
            transcript,
        };
        // A new conversation may have no transcript until the first prompt.
        // Older herdr replies without cwd need the worktree-specific file.
        if !binding.matches_worktree(cwd.as_deref()) {
            return Err(format!("the pane works in {}, not in the project folder", cwd.as_deref().unwrap_or(Path::new("an unknown folder")).display()));
        }
        Ok(binding)
    }

    fn source(bus: &Path, project: &str, worktree: &Path, session_id: &str, harness: &str, orchestrator: bool) -> Option<(String, PathBuf)> {
        Self::source_with(bus, project, worktree, session_id, harness, orchestrator, |agent| match agent {
            "claude" => Some(chat_transcript_path(worktree, session_id)).filter(|path| path.is_file()),
            _ => sessions::live_transcript_path(worktree, session_id, agent),
        })
    }

    /// `written` finds the transcript the pane's own session has in this project's folder.
    fn source_with(
        bus: &Path, project: &str, worktree: &Path, session_id: &str, harness: &str, orchestrator: bool,
        written: impl Fn(&str) -> Option<PathBuf>,
    ) -> Option<(String, PathBuf)> {
        let agent = if harness == "opencode" {
            sessions::open_code_pane_agent(bus, session_id, Some(worktree))?
        } else {
            harness.to_string()
        };
        let transcript = if orchestrator {
            let recorded = recorded_orchestrator(bus, project);
            // #19157: a record nobody ever wrote a line for doesn't outweigh the session the pane reports.
            let own = recorded.as_ref().filter(|record| never_written(record, worktree)).and_then(|_| written(&agent));
            match recorded {
                _ if own.is_some() => own?,
                Some((id, kind, path)) => {
                    if id != session_id || kind != agent { return None; }
                    path.or_else(|| (agent == "claude").then(|| chat_transcript_path(worktree, session_id)))?
                }
                None if agent == "claude" => chat_transcript_path(worktree, session_id),
                None => return None,
            }
        } else if agent == "claude" {
            chat_transcript_path(worktree, session_id)
        } else {
            sessions::live_transcript_path(worktree, session_id, &agent)?
        };
        if !transcript.is_absolute() { return None; }
        if matches!(agent.as_str(), "glm" | "deepseek")
            && transcript != bus.join("orchestrator-transcripts").join(format!("{session_id}.jsonl")) {
            return None;
        }
        let expected_claude = agent == "claude" && transcript == chat_transcript_path(worktree, session_id);
        if !expected_claude && !sessions::transcript_matches(&transcript, worktree, session_id, &agent) {
            return None;
        }
        Some((agent, transcript))
    }

    fn local_machine(names: Vec<String>, requested: Option<&str>) -> Option<String> {
        if requested.is_some_and(|id| !names.iter().any(|name| name == id)) {
            return None;
        }
        names.into_iter().next()
    }

    fn matches_worktree(&self, cwd: Option<&Path>) -> bool {
        match cwd {
            Some(path) => path.is_absolute() && path.canonicalize().ok().as_ref() == Some(&self.worktree),
            None => self.path().is_file(),
        }
    }

    pub(crate) fn path(&self) -> PathBuf {
        self.transcript.clone()
    }

    pub(crate) fn current(&self) -> bool {
        Self::resolve(&self.project, &self.seat, Some(&self.machine)).as_ref() == Some(self)
    }

    /// Why a view must let go of this session, or None to stay with it.
    pub(crate) fn lost(&self) -> Option<String> {
        self.lost_after(Self::resolve_checked(&self.project, &self.seat, Some(&self.machine)))
    }

    /// A herdr that answers too late says nothing about the session (#19157): the view stays. What it
    /// sends is checked again by `current` at that moment.
    fn lost_after(&self, now: Result<Self, String>) -> Option<String> {
        match now {
            Ok(found) if found == *self => None,
            Ok(found) => Some(format!("now session {} in pane {}", found.session_id, found.pane)),
            Err(error) if herdr::is_late(&error) => None,
            Err(error) => Some(error),
        }
    }

    pub(crate) fn matches_request(&self, project: &str, pane: &str, session: Option<&str>) -> bool {
        self.project == project && self.pane == pane && session == Some(self.session_id.as_str())
    }
}

/// Tool inputs are objects of wildly different shapes. The one-line summary is the field a person
/// would recognise, and everything else is noise in a chat.
pub(crate) fn tool_summary(name: &str, input: &serde_json::Value) -> String {
    let pick = |k: &str| {
        input
            .get(k)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let s = match name {
        "REPL" => input.get("description").and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| input.get("code").and_then(|v| v.as_str())
                .unwrap_or("").lines().next().unwrap_or(""))
            .to_string(),
        "Bash" => pick("command"),
        "Read" | "Write" | "Edit" | "NotebookEdit" => pick("file_path"),
        "Glob" | "Grep" => {
            let p = pick("pattern");
            let path = pick("path");
            if path.is_empty() {
                p
            } else {
                format!("{p}  in {path}")
            }
        }
        "WebFetch" => pick("url"),
        "Task" | "Agent" => pick("description"),
        // `input`'s only field is a `questions` ARRAY, so the generic first-string-field
        // fallback below finds nothing and used to render this row with an empty summary —
        // the first symptom the operator saw of #6094.
        "AskUserQuestion" => input
            .get("questions")
            .and_then(|q| q.as_array())
            .and_then(|a| a.first())
            .and_then(|q| q.get("question"))
            .and_then(|q| q.as_str())
            .unwrap_or("")
            .to_string(),
        _ => {
            // An unknown tool gets its first string field rather than a guess at which key matters.
            input
                .as_object()
                .and_then(|o| o.values().find_map(|v| v.as_str()))
                .unwrap_or("")
                .to_string()
        }
    };
    let s = s.replace('\n', " ");
    if s.chars().count() > 160 {
        s.chars().take(160).collect::<String>() + "…"
    } else {
        s
    }
}

pub(crate) fn preview_of(v: &serde_json::Value) -> String {
    let raw = match v {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Array(a) => a
            .iter()
            .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    };
    let raw = raw.trim();
    if raw.chars().count() > 2000 {
        raw.chars().take(2000).collect::<String>() + "\n…"
    } else {
        raw.to_string()
    }
}

// Keep only dispatch acknowledgements still waiting for an event, scoped to their session.
fn repl_dispatch_rows<'a>(lines: impl IntoIterator<Item = &'a str>) -> std::collections::HashMap<(String, String), String> {
    let mut pending = std::collections::HashMap::new();
    update_repl_dispatch_rows(&mut pending, lines);
    pending
}

fn repl_eval_key(row: &serde_json::Value, eval: &str) -> (String, String) {
    (row["sessionId"].as_str().unwrap_or_default().to_string(), eval.to_string())
}

fn update_repl_dispatch_rows<'a>(
    pending: &mut std::collections::HashMap<(String, String), String>,
    lines: impl IntoIterator<Item = &'a str>,
) {
    let mut poll_calls = std::collections::HashSet::new();
    for line in lines {
        if skippable_big_row(line) { continue; }
        let Ok(row) = serde_json::from_str::<serde_json::Value>(line) else { continue; };
        if let Some(events) = queued_repl_events(&row) {
            for (eval, _, output) in events {
                if row["operation"] == "enqueue" && !output.is_empty() {
                    pending.remove(&repl_eval_key(&row, &eval));
                }
            }
            continue;
        }
        let Some(blocks) = row["message"]["content"].as_array() else { continue; };
        for block in blocks {
            if block["type"] == "tool_use" && block["name"] == "Poll" {
                if let Some(id) = block["id"].as_str() { poll_calls.insert(id.to_string()); }
            }
            if block["type"] != "tool_result" { continue; }
            let raw = text_content(&block["content"]);
            if row["toolUseResult"]["asyncDispatched"] == true {
                if let Some(eval) = dispatched_eval(&raw) {
                    let context = serde_json::json!({"type": "user", "sessionId": row["sessionId"],
                        "message": {"content": [block]}, "toolUseResult": {"asyncDispatched": true}});
                    pending.insert(repl_eval_key(&row, eval), context.to_string());
                }
            } else if row["toolUseResult"].get("eventCount").is_some()
                || block["tool_use_id"].as_str().is_some_and(|id| poll_calls.contains(id)) {
                for (eval, _, _) in repl_events(&raw) {
                    pending.remove(&repl_eval_key(&row, &eval));
                }
            }
        }
    }
}

fn dispatched_eval(text: &str) -> Option<&str> {
    let id = text.trim().strip_prefix("(dispatched #")?.strip_suffix(')')?;
    (!id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())).then_some(id)
}

// Code Mode writes inner outputs outside message.content. Keep this fallback virtual-only.
fn virtual_result_preview(output: &serde_json::Value) -> String {
    let value = if let Some(file) = output.get("file").and_then(|f| f.get("content")) {
        file.clone()
    } else if output.get("stdout").is_some() || output.get("stderr").is_some() {
        serde_json::Value::String(["stdout", "stderr"].iter()
            .filter_map(|key| output[*key].as_str()).filter(|s| !s.is_empty())
            .collect::<Vec<_>>().join("\n"))
    } else if let Some(answers) = output.get("answers").and_then(|a| a.as_object()) {
        serde_json::Value::String(answers.iter().map(|(q, a)|
            format!("{q}: {}", a.as_str().map(String::from).unwrap_or_else(|| a.to_string())))
            .collect::<Vec<_>>().join("\n"))
    } else if let Some(content) = output.get("content") {
        content.clone()
    } else {
        output.clone()
    };
    let text = preview_of(&value);
    if text.is_empty() && !value.is_null() && !value.is_string() {
        preview_of(&serde_json::Value::String(value.to_string()))
    } else {
        text
    }
}

fn repl_events(text: &str) -> Vec<(String, bool, String)> {
    static EVENTS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(||
        regex::Regex::new(r#"(?s)<event\s+([^>]+)>(.*?)</event>"#).unwrap());
    static EVAL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(||
        regex::Regex::new(r#"\beval="([0-9]+)""#).unwrap());
    static BODY: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(||
        regex::Regex::new(r#"(?s)<(result|error|log)(?:\s[^>]*)?>(.*?)</(?:result|error|log)>"#).unwrap());
    EVENTS.captures_iter(text).filter_map(|event| {
        if !event[1].split_whitespace().any(|a| a == "kind=\"repl-eval\"") { return None; }
        let eval = EVAL.captures(&event[1])?[1].to_string();
        let parts: Vec<_> = BODY.captures_iter(&event[2]).collect();
        let ok = !parts.iter().any(|part| &part[1] == "error");
        let has_result = parts.iter().any(|part| &part[1] != "log");
        let body = parts.iter().filter(|part| !has_result || &part[1] != "log").map(|part| {
            part[2].replace("&lt;", "<").replace("&gt;", ">")
                .replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")
        }).collect::<Vec<_>>().join("\n");
        Some((eval, ok, preview_of(&serde_json::Value::String(body))))
    }).collect()
}

// Queue notifications can have stripped bodies; leave those dispatches pending for Poll.
fn queued_repl_events(row: &serde_json::Value) -> Option<Vec<(String, bool, String)>> {
    if row["type"] != "queue-operation" { return None; }
    let text = row["content"].as_str()?.trim();
    static ENVELOPE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(||
        regex::Regex::new(r#"(?s)^<event\s+[^>]+>.*?</event>$"#).unwrap());
    if !ENVELOPE.is_match(text) { return None; }
    let events = repl_events(text);
    (!events.is_empty()).then_some(events)
}

/// How a waiting message left the queue, as the marker's `tool`: a user row with it follows, or the
/// operator took it back into the input box. An absorbed one (`remove`) has none: its bubble stays.
const DELIVERED: &str = "delivered";
const TAKEN_BACK: &str = "taken_back";

/// What earlier rows of one transcript left open: the messages still waiting in the queue and the
/// start of the running turn. A batch of rows can end between a `dequeue` and its message (#18736).
#[derive(Debug, Clone, Default)]
pub(crate) struct Carried {
    waiting: Vec<String>,
    /// First row time of the turns seen last, newest at the end, by their prompt id.
    prompts: Vec<(String, u64)>,
    pub(crate) turn_started: Option<u64>,
}

impl Carried {
    pub(crate) fn from_lines<'a>(lines: impl IntoIterator<Item = &'a str>) -> Self {
        let mut carried = Self::default();
        for line in lines {
            if skippable_big_row(line) { continue; }
            if let Ok(row) = serde_json::from_str::<serde_json::Value>(line) { carried.read(&row); }
        }
        carried
    }

    /// Take one raw row in. Answers the messages of people and agents that left the queue with it.
    fn read(&mut self, row: &serde_json::Value) -> Vec<(String, Option<&'static str>)> {
        match row["type"].as_str() {
            Some("user") if row["isSidechain"] != true => { self.read_user(row); Vec::new() }
            Some("queue-operation") => self.read_queue(row["operation"].as_str(), row["content"].as_str()),
            _ => Vec::new(),
        }
    }

    fn read_user(&mut self, row: &serde_json::Value) {
        if let (Some(id), Some(ts)) = (row["promptId"].as_str(), sessions::chat_timestamp(row)) {
            let started = match self.prompts.iter().find(|(known, _)| known == id) {
                Some((_, started)) => *started,
                None => {
                    if self.prompts.len() == 8 { self.prompts.remove(0); }
                    self.prompts.push((id.to_string(), ts));
                    ts
                }
            };
            self.turn_started = Some(started);
        }
        // A queue cut off by a restart leaves messages behind that never went out, and the next
        // `dequeue` names none. The row itself says which one it was.
        if row["promptSource"] == "queued" {
            let text = text_content(&row["message"]["content"]);
            if let Some(at) = self.waiting.iter().position(|w| w.trim() == text.trim()) { self.waiting.remove(at); }
        }
    }

    fn read_queue(&mut self, op: Option<&str>, content: Option<&str>) -> Vec<(String, Option<&'static str>)> {
        let shown = queued_personal_text;
        match op {
            Some("enqueue") => {
                self.waiting.push(content.unwrap_or_default().to_string());
                Vec::new()
            }
            Some("remove") => {
                let Some(text) = content else { return Vec::new() };
                if let Some(at) = self.waiting.iter().position(|w| w == text) { self.waiting.remove(at); }
                if shown(text) { vec![(text.to_string(), None)] } else { Vec::new() }
            }
            // It names no message. Claude Code sends what a person wrote before the notices of its
            // tools and agents, the oldest first: 469 of 471 in the transcripts of one Mac.
            Some("dequeue") => {
                let Some(at) = (0..self.waiting.len()).min_by_key(|&i| queue_rank(&self.waiting[i])) else { return Vec::new() };
                let text = self.waiting.remove(at);
                if shown(&text) { vec![(text, Some(DELIVERED))] } else { Vec::new() }
            }
            // Arrow up: everything a person wrote goes back into the input box. Notices stay.
            Some("popAll") => {
                let (back, stay): (Vec<_>, Vec<_>) = std::mem::take(&mut self.waiting).into_iter().partition(|w| queue_rank(w) == 0);
                self.waiting = stay;
                back.into_iter().filter(|w| shown(w)).map(|w| (w, Some(TAKEN_BACK))).collect()
            }
            _ => Vec::new(),
        }
    }
}

/// 0 = a person's message, 1 = one from another agent, 2 = a notice of the harness.
fn queue_rank(text: &str) -> u8 {
    let t = text.trim_start();
    if is_harness_injection(t) { 2 } else if t.starts_with("<cross-session-message") || t.starts_with("<agent-message") { 1 } else { 0 }
}

/// Rows longer than this get a type probe before the full parse.
const BIG_ROW_BYTES: usize = 64 * 1024;

#[derive(serde::Deserialize)]
struct RowKind<'a> {
    #[serde(rename = "type", borrow)]
    kind: Option<std::borrow::Cow<'a, str>>,
}

/// Claude Code 2.1.300 records each API request's system prompt, tools and parameters in the
/// transcript. Those rows are huge and nothing here renders or counts them. For a long line only the
/// `type` is read (every other field is skipped without being built); a row whose type is not one
/// the decoder knows is dropped before the full parse. Short rows and unparseable ones fall through.
pub(crate) fn skippable_big_row(line: &str) -> bool {
    if line.len() < BIG_ROW_BYTES {
        return false;
    }
    match serde_json::from_str::<RowKind>(line) {
        Ok(row) => !matches!(
            row.kind.as_deref(),
            Some("user") | Some("assistant") | Some("system") | Some("queue-operation")
                | Some("response_item") | Some("session_meta") | Some("turn_context") | Some("event_msg") | None
        ),
        Err(_) => false,
    }
}

pub(crate) fn decode_chat_lines<I, S>(lines: I, total: usize) -> ChatSnapshot
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    decode_chat_lines_with_context_window(lines, total, read_context_window())
}

pub(crate) fn decode_chat_lines_with_context_window<I, S>(
    lines: I,
    total: usize,
    context_window: u64,
) -> ChatSnapshot
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    decode_carried_chat_lines(lines, total, context_window, &mut Carried::default())
}

/// Decode rows that follow others: `carried` holds what the earlier ones left open and is moved on.
pub(crate) fn decode_carried_chat_lines<I, S>(
    lines: I,
    total: usize,
    context_window: u64,
    carried: &mut Carried,
) -> ChatSnapshot
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut turns: Vec<ChatTurn> = Vec::new();
    let mut results: Vec<ChatToolResult> = Vec::new();
    // tool_use id -> (tool name, row time), so a later result can state its duration and exit code.
    let mut pending_calls: std::collections::HashMap<String, (String, Option<u64>)> = std::collections::HashMap::new();
    let mut repl_calls: std::collections::HashMap<(String, String), String> = std::collections::HashMap::new();
    let mut receipt_texts: Vec<String> = Vec::new();
    let mut turn_ended = false;
    let mut provider_seen = false;
    let mut meta = ChatMeta {
        context: chat_context(None, context_window),
        ..ChatMeta::default()
    };

    for line in lines {
        if skippable_big_row(line.as_ref()) {
            continue;
        }
        let v: serde_json::Value = match serde_json::from_str(line.as_ref()) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if !provider_seen && (matches!(v["type"].as_str(), Some("response_item" | "session_meta" | "turn_context" | "event_msg"))
            || v.get("role").is_some()) {
            meta.context = chat_context(None, 0);
            provider_seen = true;
        }
        let left = carried.read(&v);
        if carried.turn_started.is_some() { meta.turn_started = carried.turn_started; }
        let v = sessions::chat_row(v);
        if v["type"] == "provider_meta" {
            if let Some(value) = v["model"].as_str() { meta.model = value.into(); }
            if let Some(value) = v["version"].as_str() { meta.version = value.into(); }
            if let Some(value) = v["branch"].as_str() { meta.branch = value.into(); }
            if let Some(value) = v["window"].as_u64() { meta.context.window = value; }
            if let Some(value) = v["tokens"].as_u64() {
                meta.guard.push(value);
                meta.context = chat_context(meta.guard.report(), meta.context.window);
            }
            continue;
        }
        // The receipt channel: RAW arrival truth, before display filtering. Plain user rows
        // and queue enqueues both prove a send arrived, whatever the display decides to show.
        match v.get("type").and_then(|t| t.as_str()) {
            Some("user") => {
                if let Some(c) = v.get("message").and_then(|m| m.get("content")) {
                    let t = text_content(c);
                    if !t.trim().is_empty() {
                        receipt_texts.push(t);
                    }
                }
            }
            Some("queue-operation") => {
                if let Some(t) = v.get("content").and_then(|c| c.as_str()) {
                    if !t.trim().is_empty() {
                        receipt_texts.push(t.to_string());
                    }
                }
            }
            _ => {}
        }
        let role = match v.get("type").and_then(|t| t.as_str()) {
            Some("user") => "user",
            Some("assistant") => "assistant",
            // A message sent mid-turn never becomes a `user` row: the CLI records an enqueue and
            // folds the words into the running turn. The enqueue IS the operator speaking; `remove`
            // is queue bookkeeping and stays invisible.
            Some("queue-operation") => {
                let op = v.get("operation").and_then(|o| o.as_str());
                if let Some(events) = queued_repl_events(&v) {
                    if op == Some("enqueue") {
                        for (eval, ok, output) in events {
                            if output.is_empty() { continue; }
                            if let Some(repl_id) = repl_calls.remove(&repl_eval_key(&v, &eval)) {
                                results.push(ChatToolResult { tool_id: repl_id, ok,
                                    preview: output, exit_code: None, duration_ms: None });
                            }
                        }
                    }
                    continue;
                }
                // The message left the queue. A marker says so: the front-end clears or replaces the
                // waiting bubble with it and drops it, it never renders.
                for (text, how) in left {
                    turns.push(ChatTurn {
                        role: "system".into(),
                        user_authored: None,
                        blocks: vec![ChatBlock {
                            kind: "dequeue".into(),
                            text: unwrap_pasted(&text).to_string(),
                            tool: how.map(String::from),
                            tool_id: None,
                            ask: None,
                            path: None,
                            facts: Default::default(),
                        }],
                        ts: None,
                        queued: None,
                        from_queue: None,
                        gave_up: None,
                    });
                }
                if op == Some("enqueue") {
                    if let Some(text) = v.get("content").and_then(|c| c.as_str()) {
                        // Machine enqueues are transport only; their later user-shaped row owns display.
                        if queued_personal_text(text) {
                            let content = serde_json::Value::String(text.into());
                            turns.push(ChatTurn {
                                role: "user".into(),
                                user_authored: user_authored(&v, &content).then_some(true),
                                blocks: vec![ChatBlock {
                                    kind: "text".into(),
                                    text: unwrap_pasted(text).to_string(),
                                    tool: None,
                                    tool_id: None,
                                    ask: None,
                                    path: None,
                                    facts: Default::default(),
                                }],
                                ts: sessions::chat_timestamp(&v),
                                queued: Some(true),
                                from_queue: None,
                                gave_up: None,
                            });
                        }
                    }
                }
                continue;
            }
            // A turn's end is a fact the transcript states (#5993): a `system` row with subtype
            // `turn_duration`, or the stop hook's `stop_hook_summary`. The pushed status stream can
            // freeze on `working`, so the rows batch carries the truth. Bookkeeping, never a bubble.
            Some("system") => {
                if v.get("subtype").and_then(|s| s.as_str()) == Some("compact_boundary") {
                    meta.guard.compacted();
                    meta.context = chat_context(None, context_window);
                }
                if idle_compaction_row(&v) {
                    turns.push(ChatTurn {
                        role: "system".into(),
                        user_authored: None,
                        blocks: vec![ChatBlock {
                            kind: "divider".into(),
                            text: IDLE_COMPACTION_NOTICE.into(),
                            tool: None,
                            tool_id: None,
                            ask: None,
                            path: None,
                            facts: Default::default(),
                        }],
                        ts: None,
                        queued: None,
                        from_queue: None,
                        gave_up: None,
                    });
                    continue;
                }
                if matches!(
                    v.get("subtype").and_then(|s| s.as_str()),
                    Some("turn_duration") | Some("stop_hook_summary")
                ) {
                    turn_ended = true;
                }
                continue;
            }
            // `system` entries are hook summaries and harness notices addressed to the machinery.
            _ => continue,
        };
        // Identity comes from the LAST assistant entry seen, so a model switch mid-session shows
        // the model that is actually answering rather than the one that started.
        if role == "assistant" && v["isVirtual"] != true {
            if let Some(m) = v
                .get("message")
                .and_then(|m| m.get("model"))
                .and_then(|m| m.as_str())
                // Claude Code signs its own error notices with this; no model answered.
                .filter(|m| *m != "<synthetic>")
            {
                meta.model = m.to_string();
            }
            if let Some(tokens) = assistant_usage_tokens(&v) {
                meta.guard.push(tokens);
                meta.context = chat_context(meta.guard.report(), context_window);
            }
        }
        if let Some(x) = v.get("version").and_then(|x| x.as_str()) {
            meta.version = x.to_string();
        }
        if let Some(x) = v.get("gitBranch").and_then(|x| x.as_str()) {
            meta.branch = x.to_string();
        }

        let content = match v.get("message").and_then(|m| m.get("content")) {
            Some(c) => c,
            None => continue,
        };
        let authored = role == "user" && user_authored(&v, content);
        if role == "user" && !authored && !hidden_machine_text(&text_content(content)) {
            if let Some(text) = machine_note(&v, content) {
                turns.push(ChatTurn {
                    role: "system".into(), user_authored: None,
                    blocks: vec![ChatBlock { kind: "system_notice".into(), text,
                        tool: None, tool_id: None, ask: None, path: None, facts: Default::default() }],
                    ts: sessions::chat_timestamp(&v), queued: None, from_queue: None, gave_up: None,
                });
                continue;
            }
            if let Some(text) = bookkeeping_divider_text(&v, content) {
                turns.push(ChatTurn {
                    role: "system".into(),
                    user_authored: None,
                    blocks: vec![ChatBlock {
                        kind: "divider".into(),
                        text,
                        tool: None,
                        tool_id: None,
                        ask: None,
                        path: None,
                        facts: Default::default(),
                    }],
                    ts: None,
                    queued: None,
                    from_queue: None,
                    gave_up: None,
                });
                continue;
            }
        }
        let mut blocks: Vec<ChatBlock> = Vec::new();
        match content {
            // A typed message is a plain string — and so is every hook injection, which is why
            // this branch has to filter exactly like the array branch does.
            serde_json::Value::String(s) if !s.trim().is_empty() && (authored || (!is_harness_injection(s) && (role != "user" || !hidden_machine_text(s)))) => {
                blocks.push(ChatBlock {
                    kind: "text".into(),
                    text: unwrap_pasted(s).to_string(),
                    tool: None,
                    tool_id: None,
                    ask: None,
                    path: None,
                    facts: Default::default(),
                })
            }
            serde_json::Value::Array(items) => {
                for b in items {
                    match b.get("type").and_then(|t| t.as_str()) {
                        Some("text") => {
                            let t = b.get("text").and_then(|t| t.as_str()).unwrap_or("").trim();
                            // Injected context is addressed to the model, not the reader, and it
                            // dwarfs what the person actually typed.
                            if t.is_empty() || (!authored && (is_harness_injection(t) || (role == "user" && hidden_machine_text(t)))) {
                                continue;
                            }
                            blocks.push(ChatBlock {
                                kind: "text".into(),
                                text: unwrap_pasted(t).to_string(),
                                tool: None,
                                tool_id: None,
                                ask: None,
                                path: None,
                                facts: Default::default(),
                            });
                        }
                        Some("thinking") => {
                            let t = b
                                .get("thinking")
                                .and_then(|t| t.as_str())
                                .unwrap_or("")
                                .trim();
                            if t.is_empty() {
                                continue;
                            }
                            blocks.push(ChatBlock {
                                kind: "thinking".into(),
                                text: t.to_string(),
                                tool: None,
                                tool_id: None,
                                ask: None,
                                path: None,
                                facts: Default::default(),
                            });
                        }
                        Some("tool_use") => {
                            let name = b.get("name").and_then(|n| n.as_str()).unwrap_or("tool");
                            let empty = serde_json::Value::Null;
                            let input = b.get("input").unwrap_or(&empty);
                            let cwd = v.get("cwd").and_then(|c| c.as_str()).unwrap_or("");
                            if let Some(id) = b.get("id").and_then(|i| i.as_str()) {
                                pending_calls.insert(id.to_string(), (name.to_string(), sessions::chat_timestamp(&v)));
                            }
                            if name == "Poll" { continue; }
                            blocks.push(ChatBlock {
                                kind: "tool".into(),
                                text: tool_summary(name, input),
                                tool: Some(name.to_string()),
                                tool_id: b.get("id").and_then(|i| i.as_str()).map(String::from),
                                ask: if name == "AskUserQuestion" { parse_ask_questions(input) } else { None },
                                path: crate::transcript_facts::edit_target_path(name, input, cwd),
                                facts: crate::transcript_facts::tool_facts(name, input, cwd),
                            });
                        }
                        Some("tool_result") => {
                            if let Some(id) = b.get("tool_use_id").and_then(|i| i.as_str()) {
                                let empty = serde_json::Value::Null;
                                let ok = !b.get("is_error").and_then(|e| e.as_bool()).unwrap_or(false);
                                let preview = preview_of(b.get("content").unwrap_or(&empty));
                                let preview = if preview.is_empty() && v["isVirtual"] == true {
                                    virtual_result_preview(&v["toolUseResult"])
                                } else { preview };
                                let call = pending_calls.get(id);
                                let is_repl = call.map(|(name, _)| name == "REPL").unwrap_or(false)
                                    || v["toolUseResult"]["asyncDispatched"] == true
                                    || v["toolUseResult"].get("code").is_some();
                                if is_repl {
                                    if let Some(eval) = dispatched_eval(&preview) {
                                        repl_calls.insert(repl_eval_key(&v, eval), id.to_string());
                                        continue;
                                    }
                                }
                                let is_poll = call.map(|(name, _)| name == "Poll").unwrap_or(false)
                                    || v["toolUseResult"].get("eventCount").is_some();
                                if is_poll {
                                    let raw = text_content(b.get("content").unwrap_or(&empty));
                                    for (eval, ok, output) in repl_events(&raw) {
                                        if let Some(repl_id) = repl_calls.remove(&repl_eval_key(&v, &eval)) {
                                            results.push(ChatToolResult { tool_id: repl_id, ok,
                                                preview: output, exit_code: None, duration_ms: None });
                                        }
                                    }
                                    continue;
                                }
                                let exit_code = match call {
                                    Some((name, _)) if name == "Bash" => crate::transcript_facts::bash_exit_code(&preview, !ok),
                                    _ => None,
                                };
                                let duration_ms = match (call.and_then(|(_, t)| *t), sessions::chat_timestamp(&v)) {
                                    (Some(start), Some(end)) if end >= start => Some(end - start),
                                    _ => None,
                                };
                                results.push(ChatToolResult { tool_id: id.to_string(), ok, preview, exit_code, duration_ms });
                            }
                        }
                        Some("image") => blocks.push(ChatBlock {
                            kind: "image".into(),
                            text: "image".into(),
                            tool: None,
                            tool_id: None,
                            ask: None,
                            path: None,
                            facts: Default::default(),
                        }),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        if blocks.is_empty() {
            continue;
        }
        let gave_up = (v["isApiErrorMessage"] == true)
            .then(|| crate::api_retry::gave_up_cause(&blocks[0].text, v["apiErrorStatus"].as_u64()))
            .flatten();
        turns.push(ChatTurn {
            role: role.to_string(),
            user_authored: authored.then_some(true),
            blocks,
            ts: sessions::chat_timestamp(&v),
            queued: None,
            from_queue: (v["promptSource"] == "queued").then_some(true),
            gave_up,
        });
    }
    ChatSnapshot {
        turns,
        results,
        total,
        meta,
        receipt_texts,
        turn_ended,
    }
}

pub(crate) fn read_chat_snapshot(project: &str, after: usize, session_id: Option<&str>) -> Result<ChatSnapshot, String> {
    let path = match session_id {
        Some(id) => sessions::claude_transcript_path(project, id)?,
        None => {
            let sid = orch_session_id(project)
                .ok_or_else(|| "no orchestrator session for this project yet".to_string())?;
            orchestrator_transcript_path(project, &sid)?
        }
    };
    read_chat_path(&path, after)
}

fn read_chat_path(path: &Path, after: usize) -> Result<ChatSnapshot, String> {
    let raw = match std::fs::read_to_string(path) {
        Ok(r) => r,
        Err(_) => {
            return Ok(ChatSnapshot {
                turns: Vec::new(),
                results: Vec::new(),
                total: 0,
                meta: ChatMeta::default(),
                receipt_texts: Vec::new(),
                turn_ended: false,
            })
        }
    };
    let lines = complete_lines(&raw);
    let total = lines.len();
    let context_window = read_context_window();
    let full_meta =
        decode_chat_lines_with_context_window(lines.iter().copied(), total, context_window).meta;
    let context = repl_dispatch_rows(lines.iter().copied().take(after));
    let mut carried = Carried::from_lines(lines.iter().copied().take(after));
    let mut snap = decode_carried_chat_lines(
        context.values().map(String::as_str).chain(lines.into_iter().skip(after)), total, context_window, &mut carried);
    snap.meta = full_meta;
    Ok(snap)
}

#[tauri::command]
pub(crate) fn orchestrator_chat(project: String, after: usize, session_id: Option<String>, generation: Option<u64>) -> Result<String, String> {
    let snap = match generation {
        Some(g) => {
            let binding = live_chat_binding(g)?;
            if binding.project != project || session_id.as_ref() != Some(&binding.session_id) {
                return Err("Chat session changed".into());
            }
            let snapshot = read_chat_path(&binding.path(), after)?;
            if binding.lost().is_some() {
                return Err("Chat session changed".into());
            }
            live_chat_binding(g)?;
            snapshot
        }
        None => read_chat_snapshot(&project, after, session_id.as_deref())?,
    };
    serde_json::to_string(&(
        snap.turns,
        snap.results,
        snap.total,
        snap.meta,
        snap.receipt_texts,
    ))
    .map_err(|e| e.to_string())
}


#[cfg(test)]
mod context_guard_tests {
    use super::*;

    /// A compaction in a later batch wipes the high readings the watcher carried from earlier ones,
    /// so the gauge and the handoff countdown stop reporting the pre-compaction fill.
    #[test]
    fn a_compaction_in_a_later_batch_resets_the_carried_reading() {
        let mut current = ChatMeta::default();
        current.context.window = 1_000_000;
        for t in [400_000, 884_056, 888_059] {
            current.guard.push(t);
        }
        current.context = chat_context(current.guard.report(), 1_000_000);
        assert_eq!(current.context.tokens, Some(888_059));

        let mut compacted = ChatMeta::default();
        compacted.context.window = 1_000_000;
        compacted.guard.compacted();
        merge_chat_meta(&mut current, compacted);
        assert_eq!(current.context.tokens, None, "no reading yet after the compaction");

        let mut next = ChatMeta::default();
        next.context.window = 1_000_000;
        next.guard.push(52_000);
        merge_chat_meta(&mut current, next);
        assert_eq!(current.context.tokens, Some(52_000));
    }

    /// The SHARED #5572 manifest — the mjs twin (hooks/lib/handoff.mjs guardContextTokens,
    /// drilled by test-handoff.mjs) runs the same file. One spec, two bindings, zero drift.
    const MANIFEST: &str = include_str!("../../../test/fixtures/context/manifest.json");

    #[test]
    fn the_guard_satisfies_every_manifest_case() {
        let m: serde_json::Value = serde_json::from_str(MANIFEST).unwrap();
        for case in m["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let mut g = ContextGuard::default();
            for t in case["rows"].as_array().unwrap() {
                if t.as_str() == Some("compact") {
                    g.compacted();
                    continue;
                }
                g.push(t.as_u64().unwrap());
            }
            let got = g.report();
            let expect = case["expect"].as_u64();
            assert_eq!(
                got, expect,
                "case '{name}': got {got:?}, manifest says {expect:?}"
            );
        }
    }

    #[test]
    fn merge_carries_the_guard_across_single_row_batches() {
        // The incident shape: the watcher delivers ONE poisoned row as its own batch.
        let window = 1_000_000;
        let mut meta = ChatMeta {
            context: chat_context(None, window),
            ..ChatMeta::default()
        };
        for tokens in [400_000u64, 884_056, 889_929] {
            let mut batch = ChatMeta {
                context: chat_context(None, window),
                ..ChatMeta::default()
            };
            batch.guard.push(tokens);
            batch.context = chat_context(batch.guard.report(), window);
            merge_chat_meta(&mut meta, batch);
        }
        let mut poison = ChatMeta {
            context: chat_context(None, window),
            ..ChatMeta::default()
        };
        poison.guard.push(70_000);
        poison.context = chat_context(poison.guard.report(), window);
        merge_chat_meta(&mut meta, poison);
        assert_eq!(
            meta.context.tokens,
            Some(889_929),
            "the gauge must not read 7% at a real 88%"
        );
    }
}

#[cfg(test)]
mod request_row_tests {
    use super::*;

    fn request_row(kind: &str) -> String {
        serde_json::json!({
            "type": kind,
            "system": "x".repeat(200_000),
            "tools": [{ "name": "Bash", "description": "y".repeat(1000) }],
            "parameters": { "model": "claude-sonnet-5-5", "max_tokens": 32000 },
            "message": { "usage": { "input_tokens": 999_999 } },
        })
        .to_string()
    }

    /// 2.1.300: the per-request row is skipped cheaply, never rendered and never counted as usage,
    /// even when it carries a `message.usage` look-alike.
    #[test]
    fn a_request_row_is_skipped_and_never_counted() {
        let assistant = serde_json::json!({
            "type": "assistant",
            "message": {
                "model": "claude-sonnet-5-5",
                "content": [{ "type": "text", "text": "done" }],
                "usage": { "input_tokens": 1000, "cache_read_input_tokens": 500 },
            }
        })
        .to_string();
        let row = request_row("api_request");
        assert!(skippable_big_row(&row));
        let with =
            decode_chat_lines_with_context_window([row.clone(), assistant.clone()], 2, 200_000);
        let without = decode_chat_lines_with_context_window([assistant], 1, 200_000);
        assert_eq!(with.turns.len(), 1);
        assert_eq!(with.meta.context.tokens, Some(1500));
        assert_eq!(with.meta.context.tokens, without.meta.context.tokens);
    }

    #[test]
    fn big_rows_of_a_known_type_still_decode() {
        assert!(!skippable_big_row(&request_row("assistant")));
        assert!(!skippable_big_row(&request_row("system")));
        assert!(
            !skippable_big_row(r#"{"type":"api_request"}"#),
            "short rows take the normal path"
        );
    }
}

#[cfg(test)]
mod timeline_facts_tests {
    use super::*;

    fn user_row(text: &str, ts: Option<&str>) -> String {
        let mut row = serde_json::json!({
            "type": "user",
            "message": { "role": "user", "content": text },
        });
        if let Some(ts) = ts {
            row["timestamp"] = serde_json::json!(ts);
        }
        row.to_string()
    }

    fn tool_row(name: &str, file_path: &str, cwd: Option<&str>) -> String {
        let mut row = serde_json::json!({
            "type": "assistant",
            "message": {
                "role": "assistant",
                "content": [
                    { "type": "tool_use", "id": "t1", "name": name,
                      "input": { "file_path": file_path } },
                ],
            },
        });
        if let Some(cwd) = cwd {
            row["cwd"] = serde_json::json!(cwd);
        }
        row.to_string()
    }

    /// The row that opens a turn hands its timestamp to the turn (#14084); a row without one,
    /// or with an unreadable one, leaves it absent so the timeline renders no send time.
    #[test]
    fn a_turn_opens_with_its_row_timestamp_and_stays_absent_without_one() {
        let snap = decode_chat_lines_with_context_window(
            [
                user_row("hello", Some("2026-11-24T18:22:41.123Z")),
                user_row("again", Some("not a timestamp")),
                user_row("third", None),
            ],
            3,
            200_000,
        );
        assert_eq!(snap.turns[0].ts, Some(1_795_544_561_123));
        assert_eq!(snap.turns[1].ts, None, "an unparseable timestamp is absent, never guessed");
        assert_eq!(snap.turns[2].ts, None);
    }

    /// An edit-family tool block keeps the file it targeted (#14084), checkout-relative when the
    /// row's cwd places it; a read keeps None and a path the row cannot place stays as recorded.
    #[test]
    fn edit_tool_blocks_keep_their_target_path() {
        let snap = decode_chat_lines_with_context_window(
            [
                tool_row("Edit", "/repo/desktop/src/a.ts", Some("/repo")),
                tool_row("MultiEdit", "/tmp/outside.ts", Some("/repo")),
                tool_row("Read", "/repo/desktop/src/a.ts", Some("/repo")),
                tool_row("Write", "/repo/b.md", None),
            ],
            4,
            200_000,
        );
        assert_eq!(snap.turns[0].blocks[0].path.as_deref(), Some("desktop/src/a.ts"));
        assert_eq!(snap.turns[1].blocks[0].path.as_deref(), Some("/tmp/outside.ts"));
        assert_eq!(snap.turns[2].blocks[0].path, None, "a read is not an edit");
        assert_eq!(snap.turns[3].blocks[0].path.as_deref(), Some("/repo/b.md"));
    }

    /// A mid-turn queue message is an operator message too: its row's timestamp reaches the turn.
    #[test]
    fn a_queued_message_carries_its_row_timestamp() {
        let row = serde_json::json!({
            "type": "queue-operation",
            "operation": "enqueue",
            "content": "while you work",
            "timestamp": "2026-11-25T09:00:00.000Z",
        })
        .to_string();
        let snap = decode_chat_lines_with_context_window([row], 1, 200_000);
        assert_eq!(snap.turns[0].role, "user");
        assert_eq!(snap.turns[0].queued, Some(true));
        assert_eq!(snap.turns[0].ts, Some(1_795_597_200_000));
    }

    /// A tool call's kind and a result's exit code and duration come off the transcript rows (#14327).
    #[test]
    fn tool_blocks_and_results_carry_facts() {
        let call = serde_json::json!({
            "type": "assistant", "cwd": "/repo", "timestamp": "2026-11-25T09:00:00.000Z",
            "message": { "role": "assistant", "content": [
                { "type": "tool_use", "id": "b1", "name": "Bash", "input": { "command": "git commit -m x" } },
                { "type": "tool_use", "id": "e1", "name": "Edit",
                  "input": { "file_path": "/repo/a.ts", "old_string": "a", "new_string": "b\nc" } },
            ] },
        })
        .to_string();
        let result = serde_json::json!({
            "type": "user", "timestamp": "2026-11-25T09:00:02.500Z",
            "message": { "role": "user", "content": [
                { "type": "tool_result", "tool_use_id": "b1", "is_error": true, "content": "Exit code 1\nnope" },
                { "type": "tool_result", "tool_use_id": "e1", "content": "ok" },
            ] },
        })
        .to_string();
        let snap = decode_chat_lines_with_context_window([call, result], 2, 200_000);
        let blocks = &snap.turns[0].blocks;
        assert_eq!(blocks[0].facts.tool_kind, Some("commit"));
        assert_eq!((blocks[1].facts.added, blocks[1].facts.removed), (Some(2), Some(1)));
        assert_eq!(snap.results[0].exit_code, Some(1));
        assert_eq!(snap.results[0].duration_ms, Some(2_500));
        assert_eq!(snap.results[1].exit_code, None, "only Bash has an exit code");
        let json = serde_json::to_value(&blocks[0]).unwrap();
        assert_eq!(json["tool_kind"], "commit", "facts flatten onto the block");
        assert!(json.get("diff").is_none(), "absent facts are not serialized");
    }

    #[test]
    fn bash_and_repl_descriptions_are_flattened_as_say() {
        let row = serde_json::json!({"type":"assistant", "message":{"role":"assistant", "content":[
            {"type":"tool_use", "id":"b", "name":"Bash", "input":{"command":"check", "description":"  Checking\n the app file  "}},
            {"type":"tool_use", "id":"r", "name":"REPL", "input":{"code":"1", "description":"  Reading the page  "}},
            {"type":"tool_use", "id":"n", "name":"Bash", "input":{"command":"pwd"}}
        ]}}).to_string();
        let snap = decode_chat_lines_with_context_window([row], 1, 200_000);
        let blocks = serde_json::to_value(&snap.turns[0].blocks).unwrap();
        assert_eq!(blocks[0]["say"], "Checking the app file");
        assert_eq!(blocks[1]["say"], "Reading the page");
        assert!(blocks[2].get("say").is_none());
    }

    /// A result whose call arrived in an earlier batch has no start time: duration stays absent.
    #[test]
    fn a_result_without_its_call_has_no_duration() {
        let result = serde_json::json!({
            "type": "user", "timestamp": "2026-11-25T09:00:02.500Z",
            "message": { "role": "user", "content": [
                { "type": "tool_result", "tool_use_id": "zz", "content": "ok" } ] },
        })
        .to_string();
        let snap = decode_chat_lines_with_context_window([result], 1, 200_000);
        assert_eq!(snap.results[0].duration_ms, None);
    }
}

#[cfg(test)]
mod orch_session_tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn live_chat_requires_the_local_machine_and_matching_checkout() {
        let names = || vec!["id".to_string(), "mac".to_string()];
        assert_eq!(ChatBinding::local_machine(names(), Some("mac")).as_deref(), Some("id"));
        assert_eq!(ChatBinding::local_machine(names(), Some("remote")), None);
        assert_eq!(ChatBinding::local_machine(Vec::new(), None), None);
        let worktree = std::env::current_dir().unwrap().canonicalize().unwrap();
        let binding = ChatBinding {
            project: "p".into(),
            machine: "id".into(),
            seat: "orchestrator".into(),
            pane: "w1:p1".into(),
            session_id: "sid".into(),
            worktree,
            agent: "claude".into(),
            transcript: PathBuf::from("/missing/sid.jsonl"),
        };
        assert!(binding.matches_worktree(Some(&binding.worktree)));
        assert!(!binding.matches_worktree(binding.worktree.parent()));
        assert!(!binding.matches_worktree(Some(Path::new("."))));
    }

    fn bus_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("trantor-orch-sid-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("crew-windows.txt"),
            "alpha\torch\tx\tw1:p1\nbeta\torch\tx\tw2:p1\ngamma\torch\tx\tw3:p1\n",
        )
        .unwrap();
        std::fs::write(dir.join("orch-sessions.txt"), "gamma\tdurable-gamma\n").unwrap();
        dir
    }

    fn live_map() -> SessionMap {
        Some(
            [("w1:p1", "sid-alpha"), ("w2:p1", "sid-beta")]
                .into_iter()
                .map(|(p, s)| (p.to_string(), s.to_string()))
                .collect(),
        )
    }

    #[test]
    fn two_projects_within_three_seconds_make_one_herdr_request() {
        let dir = bus_dir("cache");
        let cache: SessionMapCache = std::sync::Mutex::new(None);
        let calls = Cell::new(0);
        let fetch = || {
            calls.set(calls.get() + 1);
            live_map()
        };
        let alpha = orch_session_id_in(&dir, "alpha", || cached_agent_sessions(&cache, fetch), |_| true);
        let beta = orch_session_id_in(&dir, "beta", || cached_agent_sessions(&cache, fetch), |_| true);
        let alpha_again =
            orch_session_id_in(&dir, "alpha", || cached_agent_sessions(&cache, fetch), |_| true);
        assert_eq!(alpha.as_deref(), Some("sid-alpha"));
        assert_eq!(beta.as_deref(), Some("sid-beta"));
        assert_eq!(alpha_again.as_deref(), Some("sid-alpha"));
        assert_eq!(calls.get(), 1, "one agent.list serves every pane for 3s");
    }

    #[test]
    fn an_unreachable_herdr_is_cached_too() {
        let cache: SessionMapCache = std::sync::Mutex::new(None);
        let calls = Cell::new(0);
        for _ in 0..3 {
            let got = cached_agent_sessions(&cache, || {
                calls.set(calls.get() + 1);
                None
            });
            assert_eq!(got, None);
        }
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn a_bare_shell_pane_falls_back_to_orch_sessions() {
        let dir = bus_dir("bare");
        let got = orch_session_id_in(&dir, "gamma", live_map, |_| true);
        assert_eq!(got.as_deref(), Some("durable-gamma"));
        let unreachable = orch_session_id_in(&dir, "gamma", || None, |_| true);
        assert_eq!(unreachable.as_deref(), Some("durable-gamma"));
    }

    #[test]
    fn a_reported_session_without_a_transcript_loses_to_the_durable_map() {
        let dir = bus_dir("poison");
        std::fs::write(dir.join("orch-sessions.txt"), "alpha\tdurable-alpha\n").unwrap();
        let got = orch_session_id_in(&dir, "alpha", live_map, |_| false);
        assert_eq!(got.as_deref(), Some("durable-alpha"));
    }
}

#[cfg(test)]
#[path = "succession/code_mode_tests.rs"]
mod code_mode_tests;

#[cfg(test)]
#[path = "chat_queue_tests.rs"]
mod queue_tests;

#[cfg(test)]
mod lost_session_tests {
    use super::*;

    /// #19157: orch-sessions.txt named "preview-1", which never existed, and Chat refused the living session for hours.
    #[test]
    fn a_record_without_a_transcript_gives_way_to_the_session_in_the_pane() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.agent-bus-out").join(format!("record-19157-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let living = root.join("living.jsonl");
        std::fs::write(&living, format!("{}\n", serde_json::json!({"type":"user","sessionId":"living","cwd":root}))).unwrap();
        let record = |row: String| std::fs::write(root.join("orch-sessions.txt"), row).unwrap();
        let source = |written: Option<PathBuf>| ChatBinding::source_with(&root, "p", &root, "living", "claude", true, |_| written.clone());
        let found = Some(("claude".to_string(), living.clone()));

        record(format!("p\tpreview-1\tclaude\t{}\n", root.join("preview-1.jsonl").display()));
        assert_eq!(source(Some(living.clone())), found);
        assert_eq!(source(None), None, "the pane's session has no transcript either");
        // Another conversation that was really written still counts, and so does one that is just starting.
        std::fs::write(root.join("other.jsonl"), "{}\n").unwrap();
        record(format!("p\tother\tclaude\t{}\n", root.join("other.jsonl").display()));
        assert_eq!(source(Some(living.clone())), None);
        record("p\t\tcodex\t\n".into());
        assert_eq!(source(Some(living.clone())), None);
        record(format!("p\tliving\tclaude\t{}\n", living.display()));
        assert_eq!(source(None), found, "a right record works as before");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_wrong_record_is_named_once_until_it_is_right_again() {
        let lines = std::cell::RefCell::new(Vec::new());
        let look = |wrong: Option<&str>| passed_over("passed-over-test", wrong.map(String::from), |line| lines.borrow_mut().push(line.to_string()));
        look(Some("preview-1")); look(Some("preview-1")); look(Some("preview-2")); look(None); look(Some("preview-2"));
        assert_eq!(*lines.borrow(), ["preview-1", "preview-2", "preview-2"]);
    }

    /// #19157: a herdr too busy to answer in time made the chat let go of a session that was still there.
    #[test]
    fn a_late_answer_keeps_the_session_and_a_real_change_names_its_reason() {
        let here = ChatBinding {
            project: "p".into(), machine: "mac".into(), seat: "orchestrator".into(), pane: "w1:p1".into(),
            session_id: "before".into(), worktree: PathBuf::from("/projects/p"), agent: "claude".into(),
            transcript: PathBuf::from("/missing/before.jsonl"),
        };
        assert_eq!(here.lost_after(Ok(here.clone())), None);
        assert_eq!(here.lost_after(Err("herdr socket read failed: Resource temporarily unavailable (os error 35)".into())), None);
        let next = ChatBinding { session_id: "after".into(), ..here.clone() };
        assert_eq!(here.lost_after(Ok(next)).as_deref(), Some("now session after in pane w1:p1"));
        let gone = "herdr names no single session for pane w1:p1";
        assert_eq!(here.lost_after(Err(gone.into())).as_deref(), Some(gone));
    }
}

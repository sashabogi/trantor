//! The herdr adapter, the ONE place this app speaks to herdr's agent surface (SYSTEM-CONTRACT §4
//! "prompt delivery" + "agent lifecycle"). Requests go over the local socket, not the CLI: composer
//! text is arbitrary and the CLI has no `--` separator. One request per connection, since the server
//! may drop a held stream on live-handoff.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::Duration;

/// What became of a prompt. Mirrors herdr's own vocabulary — do not invent states here.
#[derive(Debug)]
pub enum PromptOutcome {
    /// herdr observed the prompt register with the agent (`agent_prompted`).
    Delivered,
    /// The agent sits at an approval/question UI; herdr refused before sending anything.
    Blocked,
    /// The agent is still starting up (`agent_not_ready`).
    NotReady,
    /// No lifecycle change was observed after the send (`agent_prompt_stalled`).
    Stalled,
    /// The wait window closed without the agent reaching working/blocked (herdr code `timeout`,
    /// #13913): the text and Enter were sent — the session just never picked them up.
    TimedOut,
    /// Nothing herdr recognizes as an agent lives at the target (`agent_not_found`).
    NoAgent,
}

fn socket_path() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".config/herdr/herdr.sock")
}

/// One request, one line back. herdr resolves a prompt in bounded time (its stall rule
/// fires within ~5s when no lifecycle change is observed), so a generous read timeout
/// only guards against a hung server, not a slow turn.
fn request(req: &serde_json::Value) -> Result<String, String> {
    request_within(req, Duration::from_secs(30))
}

/// Same, with the caller's own read budget. Hot-path queries use a short one: a load-slowed herdr
/// held one agent.get for the full 30s default and stalled the transcript tail. A local socket
/// answers in milliseconds or not usefully at all.
fn request_within(req: &serde_json::Value, read_timeout: Duration) -> Result<String, String> {
    let mut s = UnixStream::connect(socket_path())
        .map_err(|e| format!("herdr is not reachable ({e}) — is the herdr server running?"))?;
    let _ = s.set_write_timeout(Some(Duration::from_secs(10)));
    let _ = s.set_read_timeout(Some(read_timeout));
    let mut line = req.to_string();
    line.push('\n');
    s.write_all(line.as_bytes())
        .map_err(|e| format!("herdr socket write failed: {e}"))?;
    let mut buf = String::new();
    BufReader::new(s)
        .read_line(&mut buf)
        .map_err(|e| format!("herdr socket read failed: {e}"))?;
    Ok(buf)
}

/// Deliver operator text verbatim to the agent occupying `target` (pane id "w2:p8" or agent name).
/// herdr 0.9.5 sends the text plus Enter BEFORE reporting success, and `wait` holds the
/// answer until the agent shows working/blocked activity (#13913): `Delivered` means herdr
/// observed the pickup itself, `TimedOut` means the bytes landed but nobody took them yet.
pub fn prompt(target: &str, text: &str) -> Result<PromptOutcome, String> {
    map_prompt_response(&request(&prompt_request(target, text))?)
}

/// The bounded pickup window (#13913): herdr resolves it server-side, so the socket read
/// budget only needs to outlive it, and a busy session answers `timeout` instead of hanging.
const PROMPT_WAIT_TIMEOUT_MS: u64 = 10_000;

fn prompt_request(target: &str, text: &str) -> serde_json::Value {
    serde_json::json!({
        "id": "trantor:agent.prompt",
        "method": "agent.prompt",
        "params": {
            "target": target,
            "text": text,
            "wait": { "until": ["working", "blocked"], "timeout_ms": PROMPT_WAIT_TIMEOUT_MS },
        },
    })
}

/// Write raw bytes into `target`'s pty (#6094): the picker-answer path, where `agent.prompt`'s
/// blocked-refusal is exactly wrong. `pane.send_text` is the primitive underneath `agent.prompt`
/// with no agent-lifecycle gating; a streaming `attach` client is read-only by design (EIO on write).
pub fn send_text(target: &str, text: &str) -> Result<(), String> {
    let req = serde_json::json!({
        "id": "trantor:pane.send_text",
        "method": "pane.send_text",
        "params": { "pane_id": target, "text": text },
    });
    map_ok_response(&request(&req)?)
}

/// Pure response mapping for the fire-and-forget pane mutations (`{"result":{"type":"ok"}}` on
/// success, the same `{code, message}` error envelope `agent.prompt` uses on failure) — verified
/// live over the real socket against `pane.send_text`.
fn map_ok_response(raw: &str) -> Result<(), String> {
    let v: serde_json::Value = serde_json::from_str(raw.trim())
        .map_err(|_| format!("herdr sent an unreadable response: {}", raw.trim()))?;
    if let Some(err) = v.get("error") {
        let code = err.get("code").and_then(|c| c.as_str()).unwrap_or("");
        return Err(err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or(if code.is_empty() { "herdr error" } else { code })
            .to_string());
    }
    if v.get("result").and_then(|r| r.get("type")).and_then(|t| t.as_str()) == Some("ok") {
        return Ok(());
    }
    Err(format!("herdr sent an unexpected response: {}", raw.trim()))
}

/// Pure extraction, unit-tested against a captured real `agent.get` response.
/// The session id an agent reported through its herdr integration (`agent_session`): the
/// RUNTIME identity authority (SYSTEM-CONTRACT §4). None when no agent, no report, or herdr
/// unreachable; callers fall back to the durable map.
fn session_from_agent_get(raw: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    reported_id(v.get("result")?.get("agent")?)
}

/// An agent record's `agent_session`, only when it is an id report (a path kind is not a session).
fn reported_id(agent: &serde_json::Value) -> Option<String> {
    let s = agent.get("agent_session")?;
    if s.get("kind").and_then(|k| k.as_str()) != Some("id") {
        return None;
    }
    let sid = s.get("value")?.as_str()?.trim();
    if sid.is_empty() { None } else { Some(sid.to_string()) }
}

/// The lifecycle state of the agent occupying `target` ("working" | "idle" | "blocked" |
/// "done" | "unknown"), None when no agent is there or herdr is unreachable.
pub fn agent_status(target: &str) -> Option<String> {
    let req = serde_json::json!({
        "id": "trantor:agent.get",
        "method": "agent.get",
        "params": { "target": target },
    });
    let raw = request_within(&req, Duration::from_millis(1500)).ok()?;
    let v: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    v.get("result")?
        .get("agent")?
        .get("agent_status")?
        .as_str()
        .map(str::to_string)
}

/// Whether an agent runs in `target`. Err when herdr is late or unreachable: that is no answer.
pub(crate) fn has_agent(target: &str) -> Result<bool, String> {
    let req = serde_json::json!({
        "id": "trantor:agent.get",
        "method": "agent.get",
        "params": { "target": target },
    });
    agent_in_reply(&request_within(&req, Duration::from_millis(3000))?)
}

fn agent_in_reply(raw: &str) -> Result<bool, String> {
    let v: serde_json::Value = serde_json::from_str(raw.trim()).map_err(|e| e.to_string())?;
    if v["result"]["agent"]["agent_status"].is_string() {
        return Ok(true);
    }
    match v["error"]["code"].as_str() {
        Some("agent_not_found") => Ok(false),
        code => Err(format!("herdr: {}", code.unwrap_or("no answer"))),
    }
}

/// Every agent herdr knows, as pane id -> lifecycle state, from ONE `agent.list` (#14775): asking
/// `agent.get` per row failed once per bare-shell pane on every refresh. A pane missing from the
/// map has no agent; None only when herdr is unreachable or the reply is not an agent list.
pub(crate) fn agent_statuses() -> Option<std::collections::HashMap<String, String>> {
    let req = serde_json::json!({
        "id": "trantor:agent.list",
        "method": "agent.list",
        "params": {},
    });
    let raw = request_within(&req, Duration::from_millis(1500)).ok()?;
    statuses_from_agent_list(&raw)
}

fn statuses_from_agent_list(raw: &str) -> Option<std::collections::HashMap<String, String>> {
    let v: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    let agents = v.get("result")?.get("agents")?.as_array()?;
    Some(
        agents
            .iter()
            .filter_map(|a| {
                let pane = a.get("pane_id")?.as_str()?;
                let status = a.get("agent_status")?.as_str()?;
                Some((pane.to_string(), status.to_string()))
            })
            .collect(),
    )
}

/// Every reported agent session herdr knows, as pane id -> `agent_session.value`, from ONE
/// `agent.list` (#14775 part 3): `agent.get` per orchestrator pane failed once per bare-shell pane
/// on every mirror tick. A pane with no agent or no id report is absent; None only when herdr is
/// unreachable or the reply is not an agent list.
pub(crate) fn agent_sessions() -> Option<std::collections::HashMap<String, String>> {
    sessions_from_agent_list(&agent_list()?)
}

fn agent_list() -> Option<String> {
    agent_list_checked().ok()
}

fn agent_list_checked() -> Result<String, String> {
    let req = serde_json::json!({
        "id": "trantor:agent.list",
        "method": "agent.list",
        "params": {},
    });
    request_within(&req, Duration::from_millis(1500))
}

/// Live input requires a unique agent report in both directions. A resumed
/// conversation still reported by two panes has no safe write target.
/// The error says whether herdr was late (`is_late`) or names no single session (#19157).
pub(crate) fn chat_session(pane: &str) -> Result<(String, String, Option<PathBuf>), String> {
    unique_chat_session(&agent_list_checked()?, pane)
        .ok_or_else(|| format!("herdr names no single session for pane {pane}"))
}

fn unique_chat_session(raw: &str, pane: &str) -> Option<(String, String, Option<PathBuf>)> {
    let v: serde_json::Value = serde_json::from_str(raw).ok()?;
    let agents = v["result"]["agents"].as_array()?;
    let mut matches = agents.iter().filter(|a| a["pane_id"] == pane);
    let agent = matches.next()?;
    let kind = agent["agent"].as_str()?;
    if matches.next().is_some() || !matches!(kind, "claude" | "codex" | "kimi" | "opencode") {
        return None;
    }
    if agent["agent_session"]["agent"].as_str().is_some_and(|reported| reported != kind) {
        return None;
    }
    let sid = reported_id(agent)?;
    let unique = agents.iter().filter(|a| reported_id(a).as_ref() == Some(&sid)).count() == 1;
    let cwd = agent["cwd"].as_str().map(PathBuf::from);
    let valid_id = if kind == "opencode" {
        crate::sessions::is_open_code_session_id(&sid)
    } else {
        sid.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    };
    (unique && valid_id).then_some((sid, kind.into(), cwd))
}

fn sessions_from_agent_list(raw: &str) -> Option<std::collections::HashMap<String, String>> {
    let v: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    let agents = v.get("result")?.get("agents")?.as_array()?;
    Some(
        agents
            .iter()
            .filter_map(|a| {
                let pane = a.get("pane_id")?.as_str()?;
                Some((pane.to_string(), reported_id(a)?))
            })
            .collect(),
    )
}

/// The terminal behind a pane whose agent is gone (#14531): `agent attach` refuses such a pane,
/// though its shell still works. Some(terminal_id) only when herdr answered `agent_not_found` AND
/// `pane.get` names the terminal; any other reply is None, so the caller keeps its agent attach.
pub(crate) fn orphaned_pane_terminal(pane: &str) -> Option<String> {
    let agent = serde_json::json!({
        "id": "trantor:agent.get",
        "method": "agent.get",
        "params": { "target": pane },
    });
    let raw = request_within(&agent, Duration::from_millis(1500)).ok()?;
    if !is_agent_not_found(&raw) {
        return None;
    }
    let get = serde_json::json!({
        "id": "trantor:pane.get",
        "method": "pane.get",
        "params": { "pane_id": pane },
    });
    let raw = request_within(&get, Duration::from_millis(1500)).ok()?;
    terminal_id_from_pane_get(&raw)
}

fn is_agent_not_found(raw: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(raw.trim())
        .ok()
        .and_then(|v| v.get("error")?.get("code")?.as_str().map(|c| c == "agent_not_found"))
        .unwrap_or(false)
}

fn terminal_id_from_pane_get(raw: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    let id = v.get("result")?.get("pane")?.get("terminal_id")?.as_str()?.trim();
    if id.is_empty() { None } else { Some(id.to_string()) }
}

// An attached client paints a screenful in the alternate buffer. Only herdr
// knows the length and position of the history behind it (#16619).
#[derive(serde::Deserialize, serde::Serialize)]
pub(crate) struct PaneScroll {
    pub(crate) offset_from_bottom: u64,
    max_offset_from_bottom: u64,
    viewport_rows: u16,
}

fn scroll_from_reply(raw: &str) -> Result<PaneScroll, String> {
    let reply: serde_json::Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    serde_json::from_value(reply["result"]["pane"]["scroll"].clone())
        .map_err(|_| "herdr did not return a pane scroll position".to_string())
}

pub(crate) fn pane_scroll(pane: &str, offset: Option<u64>) -> Result<PaneScroll, String> {
    let mut params = serde_json::json!({ "pane_id": pane });
    let method = match offset {
        Some(lines) => {
            params["offset_from_bottom"] = lines.into();
            "pane.scroll"
        }
        None => "pane.get",
    };
    let req = serde_json::json!({ "id": "trantor:scroll", "method": method, "params": params });
    scroll_from_reply(&request_within(&req, Duration::from_millis(500))?)
}

/// Which agent herdr detected in `target` ("claude", "codex", ...) and its lifecycle state, from
/// one `agent.get` (#14022: the mode menu only speaks Claude Code's Shift+Tab cycle).
pub(crate) fn agent_kind_and_status(target: &str) -> (Option<String>, Option<String>) {
    ask_kind_and_status(target).unwrap_or_default()
}

pub(crate) fn ask_kind_and_status(target: &str) -> Result<(Option<String>, Option<String>), String> {
    let req = serde_json::json!({
        "id": "trantor:agent.get",
        "method": "agent.get",
        "params": { "target": target },
    });
    request_within(&req, Duration::from_millis(1500)).map(|raw| kind_and_status_from_agent_get(&raw))
}

fn kind_and_status_from_agent_get(raw: &str) -> (Option<String>, Option<String>) {
    let agent = serde_json::from_str::<serde_json::Value>(raw.trim())
        .ok()
        .and_then(|v| v.get("result")?.get("agent").cloned());
    let field = |k: &str| agent.as_ref().and_then(|a| a.get(k)?.as_str().map(str::to_string));
    (field("agent"), field("agent_status"))
}

/// Status AND reported session id from ONE `agent.get` roundtrip (#10007): local_sessions polls
/// every live pane on the UI cadence and needs both, and a second request per pane would double
/// herdr traffic. `(None, None)` when herdr is unreachable or the reply is not an agent reply.
pub(crate) fn agent_status_and_session(target: &str) -> (Option<String>, Option<String>) {
    ask_status_and_session(target).unwrap_or_default()
}

/// Did herdr answer too late, rather than say no?
pub(crate) fn is_late(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    error.contains("timed out") || error.contains("resource temporarily unavailable")
}

pub(crate) fn ask_status_and_session(target: &str) -> Result<(Option<String>, Option<String>), String> {
    let req = serde_json::json!({
        "id": "trantor:agent.get",
        "method": "agent.get",
        "params": { "target": target },
    });
    request_within(&req, Duration::from_millis(1500)).map(|raw| status_and_session_from_agent_get(&raw))
}

/// Pure extraction over a captured `agent.get` reply. The session half keeps the strict
/// kind=="id" gate session_from_agent_get applies.
fn status_and_session_from_agent_get(raw: &str) -> (Option<String>, Option<String>) {
    let status = serde_json::from_str::<serde_json::Value>(raw.trim())
        .ok()
        .and_then(|v| {
            v.get("result")
                .and_then(|r| r.get("agent"))
                .and_then(|a| a.get("agent_status"))
                .and_then(|s| s.as_str())
                .map(str::to_string)
        });
    (status, session_from_agent_get(raw))
}

/// A live `pane.agent_status_changed` subscription for ONE pane (the composer gate stops polling).
/// Per-pane subscriptions are live-only, while the global pane.* types replay history on subscribe,
/// which is why this subscribes per pane and re-seeds via `agent_status()`.
pub struct StatusStream {
    reader: Box<dyn BufRead + Send>,
}

pub fn subscribe_status(pane: &str, read_timeout: Duration) -> Result<StatusStream, String> {
    let s = UnixStream::connect(socket_path())
        .map_err(|e| format!("herdr is not reachable ({e})"))?;
    let _ = s.set_write_timeout(Some(Duration::from_secs(10)));
    let _ = s.set_read_timeout(Some(read_timeout));
    let req = serde_json::json!({
        "id": "trantor:events.subscribe",
        "method": "events.subscribe",
        "params": { "subscriptions": [
            { "type": "pane.agent_status_changed", "pane_id": pane }
        ]},
    });
    let mut line = req.to_string();
    line.push('\n');
    (&s).write_all(line.as_bytes())
        .map_err(|e| format!("herdr socket write failed: {e}"))?;
    let mut reader = BufReader::new(s);
    let mut ack = String::new();
    reader
        .read_line(&mut ack)
        .map_err(|e| format!("herdr subscription ack read failed: {e}"))?;
    if !ack.contains("subscription_started") {
        return Err(format!("herdr refused the subscription: {}", ack.trim()));
    }
    Ok(StatusStream {
        reader: Box::new(reader),
    })
}

impl StatusStream {
    /// The next pushed line. Ok(Some(line)) on a frame, Ok(None) on a quiet read-timeout tick
    /// (the caller's chance to re-check the world), Err on EOF or a real socket error (the
    /// caller reconnects — herdr documents in-flight streams as interruptible across
    /// live-handoff/server replacement).
    pub fn next_line(&mut self) -> Result<Option<String>, String> {
        let mut buf = String::new();
        match self.reader.read_line(&mut buf) {
            Ok(0) => Err("herdr closed the event stream".into()),
            Ok(_) if is_events_lost_error(&buf) => {
                Err("herdr events_lost error; resubscribe and reseed status".into())
            }
            Ok(_) => Ok(Some(buf)),
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock
                || e.kind() == std::io::ErrorKind::TimedOut => Ok(None),
            Err(e) => Err(format!("herdr event stream read failed: {e}")),
        }
    }
}

/// herdr 0.9.5 reports an unrecoverable subscription gap as a JSON-RPC error frame. The caller
/// treats stream errors as a reason to reconnect; its next pass seeds status with agent.get
/// before opening a new subscription.
fn is_events_lost_error(raw: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(raw.trim())
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.get("code")).and_then(|c| c.as_str()).map(str::to_string))
        .as_deref()
        == Some("events_lost")
}

/// Pure frame decode: Some(status) when `raw` is an agent-status change for `pane`.
/// Accepts both spellings — the live per-pane frame says "pane.agent_status_changed",
/// while replayed global frames use underscore names.
pub fn status_from_frame(raw: &str, pane: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    let ev = v.get("event")?.as_str()?;
    if ev != "pane.agent_status_changed" && ev != "pane_agent_status_changed" {
        return None;
    }
    let d = v.get("data")?;
    if d.get("pane_id")?.as_str()? != pane {
        return None;
    }
    d.get("agent_status")?.as_str().map(str::to_string)
}

/// Pure response mapping, unit-tested against captured real responses (P0b fixtures).
/// Unknown error codes surface verbatim rather than being guessed into an outcome.
fn map_prompt_response(raw: &str) -> Result<PromptOutcome, String> {
    let v: serde_json::Value = serde_json::from_str(raw.trim())
        .map_err(|_| format!("herdr sent an unreadable response: {}", raw.trim()))?;
    if let Some(err) = v.get("error") {
        let code = err.get("code").and_then(|c| c.as_str()).unwrap_or("");
        return match code {
            "agent_blocked" => Ok(PromptOutcome::Blocked),
            "agent_not_ready" => Ok(PromptOutcome::NotReady),
            "agent_prompt_stalled" => Ok(PromptOutcome::Stalled),
            "timeout" => Ok(PromptOutcome::TimedOut),
            "agent_not_found" => Ok(PromptOutcome::NoAgent),
            _ => Err(err
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or(if code.is_empty() { "herdr error" } else { code })
                .to_string()),
        };
    }
    if v.get("result").and_then(|r| r.get("type")).and_then(|t| t.as_str())
        == Some("agent_prompted")
    {
        return Ok(PromptOutcome::Delivered);
    }
    Err(format!("herdr sent an unexpected response: {}", raw.trim()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pane_scroll_reads_the_server_offset_and_rejects_missing_history() {
        let raw = r#"{"result":{"type":"pane_info","pane":{"scroll":{"offset_from_bottom":9023,"max_offset_from_bottom":9023,"viewport_rows":24}}}}"#;
        let scroll = scroll_from_reply(raw).expect("herdr pane.scroll reply");
        assert_eq!(scroll.offset_from_bottom, 9023);
        assert_eq!(scroll.max_offset_from_bottom, 9023);
        assert_eq!(scroll.viewport_rows, 24);
        assert!(scroll_from_reply(PANE_NO_AGENT).is_err());
        assert!(scroll_from_reply(PANE_GET).is_err());
    }

    // #14531: captured from herdr 0.9.5 for a pane whose shell outlived its claude.
    const PANE_NO_AGENT: &str = r#"{"id":"t","error":{"code":"agent_not_found","message":"agent target w4:p1 not found"}}"#;
    const PANE_GET: &str = r#"{"id":"t","result":{"type":"pane_info","pane":{"pane_id":"w4:p1","terminal_id":"term_660f7d7c279fe1","workspace_id":"w4","tab_id":"w4:t1","focused":false}}}"#;

    // #14775: captured from herdr's socket `agent.list` (trimmed to two agents).
    const AGENT_LIST: &str = r#"{"id":"trantor:agent.list","result":{"type":"agent_list","agents":[{"terminal_id":"term_661d18ad7b633e","agent":"claude","agent_status":"done","workspace_id":"w1H","tab_id":"w1H:t1","pane_id":"w1H:p1","focused":false},{"agent":"claude","agent_status":"working","pane_id":"w2R:p2N","workspace_id":"w2R"}]}}"#;

    #[test]
    fn agent_list_maps_each_pane_to_its_status() {
        let m = statuses_from_agent_list(AGENT_LIST).expect("an agent list");
        assert_eq!(m.len(), 2);
        assert_eq!(m.get("w1H:p1").map(String::as_str), Some("done"));
        assert_eq!(m.get("w2R:p2N").map(String::as_str), Some("working"));
        assert_eq!(m.get("w2Q:pE"), None, "a bare-shell pane is absent, not asked");
    }

    #[test]
    fn agent_list_error_or_garbage_is_unknown_not_empty() {
        assert_eq!(statuses_from_agent_list(PANE_NO_AGENT), None);
        assert_eq!(statuses_from_agent_list("not json"), None);
        let empty = statuses_from_agent_list(r#"{"id":"t","result":{"type":"agent_list","agents":[]}}"#);
        assert_eq!(empty.map(|m| m.len()), Some(0));
    }

    // #14775 part 3: agent.list rows carry the same agent_session object agent.get does.
    const AGENT_LIST_SESSIONS: &str = r#"{"id":"trantor:agent.list","result":{"type":"agent_list","agents":[{"terminal_id":"term_661d18ad7b633e","agent":"claude","agent_status":"idle","workspace_id":"w1H","tab_id":"w1H:t1","pane_id":"w1H:p1","focused":false,"agent_session":{"agent":"claude","kind":"id","source":"herdr:claude","value":"152505be-9b47-45e7-9c5c-211adda4695e"}},{"agent":"claude","agent_status":"working","pane_id":"w2R:p2N","workspace_id":"w2R"},{"agent":"claude","agent_status":"idle","pane_id":"w3:p1","agent_session":{"agent":"claude","kind":"path","value":"/tmp/x"}}]}}"#;

    #[test]
    fn chat_requires_one_pane_and_one_reported_agent_id() {
        let raw = AGENT_LIST_SESSIONS;
        assert!(unique_chat_session(raw, "w1H:p1").is_some());
        assert_eq!(unique_chat_session(raw, "w3:p1"), None);
        assert_eq!(unique_chat_session(&raw.replace("w2R:p2N", "w1H:p1"), "w1H:p1"), None);
        assert_eq!(unique_chat_session(&raw.replace("claude", "codex"), "w1H:p1").unwrap().1, "codex");
        assert_eq!(unique_chat_session(&raw.replace("claude", "unknown"), "w1H:p1"), None);
        let mut v: serde_json::Value = serde_json::from_str(raw).unwrap();
        v["result"]["agents"][1]["agent_session"] = v["result"]["agents"][0]["agent_session"].clone();
        assert_eq!(unique_chat_session(&v.to_string(), "w1H:p1"), None);
    }

    #[test]
    fn opencode_chat_requires_an_exact_safe_unique_session() {
        let mut v: serde_json::Value = serde_json::from_str(AGENT_LIST_SESSIONS).unwrap();
        v["result"]["agents"][0]["agent"] = "opencode".into();
        v["result"]["agents"][0]["agent_session"]["agent"] = "opencode".into();
        for id in ["ses_abc123", "ses_Z9"] {
            v["result"]["agents"][0]["agent_session"]["value"] = id.into();
            assert_eq!(unique_chat_session(&v.to_string(), "w1H:p1"), Some((id.into(), "opencode".into(), None)));
        }
        for id in ["ses_", "../ses_abc", "ses_a/b", "ses_a_b", "native-id"] {
            v["result"]["agents"][0]["agent_session"]["value"] = id.into();
            assert_eq!(unique_chat_session(&v.to_string(), "w1H:p1"), None);
        }
        v["result"]["agents"][0]["agent_session"]["value"] = "ses_abc123".into();
        v["result"]["agents"][0]["agent_session"]["agent"] = "claude".into();
        assert_eq!(unique_chat_session(&v.to_string(), "w1H:p1"), None);
        v["result"]["agents"][0]["agent_session"]["agent"] = "opencode".into();
        v["result"]["agents"][1]["agent_session"] = v["result"]["agents"][0]["agent_session"].clone();
        assert_eq!(unique_chat_session(&v.to_string(), "w1H:p1"), None);
    }

    #[test]
    fn agent_list_maps_each_reporting_pane_to_its_session() {
        let m = sessions_from_agent_list(AGENT_LIST_SESSIONS).expect("an agent list");
        assert_eq!(m.len(), 1);
        assert_eq!(
            m.get("w1H:p1").map(String::as_str),
            Some("152505be-9b47-45e7-9c5c-211adda4695e")
        );
        assert_eq!(m.get("w2R:p2N"), None, "an agent with no session report is absent");
        assert_eq!(m.get("w3:p1"), None, "a non-id report kind is not a session id");
        let none = sessions_from_agent_list(AGENT_LIST).expect("an agent list without sessions");
        assert!(none.is_empty());
        assert_eq!(sessions_from_agent_list(PANE_NO_AGENT), None);
        assert_eq!(sessions_from_agent_list("not json"), None);
    }

    #[test]
    fn orphaned_pane_is_recognised_only_on_agent_not_found() {
        assert!(is_agent_not_found(PANE_NO_AGENT));
        assert!(!is_agent_not_found(r#"{"id":"t","result":{"type":"agent_info","agent":{"agent":"claude"}}}"#));
        assert!(!is_agent_not_found(r#"{"id":"t","error":{"code":"pane_not_found","message":"x"}}"#));
        assert!(!is_agent_not_found("not json"));
    }

    #[test]
    fn pane_get_names_the_terminal_to_attach() {
        assert_eq!(terminal_id_from_pane_get(PANE_GET).as_deref(), Some("term_660f7d7c279fe1"));
        assert_eq!(terminal_id_from_pane_get(r#"{"result":{"pane":{"terminal_id":"  "}}}"#), None);
        assert_eq!(terminal_id_from_pane_get(r#"{"error":{"code":"invalid_request"}}"#), None);
    }

    // Captured live: CLI and socket share the same response
    // bodies; the socket one carries our request id.
    const PROMPTED: &str = r#"{"id":"trantor:agent.prompt","result":{"agent":{"agent":"claude","agent_status":"idle","name":"drill2","pane_id":"w2:p16"},"type":"agent_prompted"}}"#;
    const BLOCKED: &str = r#"{"error":{"code":"agent_blocked","message":"agent drill2 is blocked and requires interactive input"},"id":"trantor:agent.prompt"}"#;
    const NOT_FOUND: &str = r#"{"id":"probe2","error":{"code":"agent_not_found","message":"agent target nonexistent not found"}}"#;
    const NOT_READY: &str = r#"{"error":{"code":"agent_not_ready","message":"agent drill is blocked during startup and is not ready for prompts"},"id":"cli:agent:start"}"#;
    const STALLED: &str = r#"{"error":{"code":"agent_prompt_stalled","message":"prompt produced no lifecycle change"},"id":"trantor:agent.prompt"}"#;
    // #13913: a busy session — herdr sent text plus Enter, then the bounded wait closed with
    // no working/blocked activity. Delivery truth stops at the transcript scrape this replaces.
    const TIMED_OUT: &str = r#"{"error":{"code":"timeout","message":"prompt wait timed out"},"id":"trantor:agent.prompt"}"#;

    #[test]
    fn maps_the_five_real_outcomes() {
        assert!(matches!(map_prompt_response(PROMPTED), Ok(PromptOutcome::Delivered)));
        assert!(matches!(map_prompt_response(BLOCKED), Ok(PromptOutcome::Blocked)));
        assert!(matches!(map_prompt_response(NOT_FOUND), Ok(PromptOutcome::NoAgent)));
        assert!(matches!(map_prompt_response(NOT_READY), Ok(PromptOutcome::NotReady)));
        assert!(matches!(map_prompt_response(STALLED), Ok(PromptOutcome::Stalled)));
        assert!(matches!(map_prompt_response(TIMED_OUT), Ok(PromptOutcome::TimedOut)));
    }

    #[test]
    fn the_prompt_request_waits_for_pickup_with_a_bounded_timeout() {
        let req = prompt_request("w2:p8", "run the drills");
        assert_eq!(req["params"]["target"], "w2:p8");
        assert_eq!(req["params"]["text"], "run the drills");
        assert_eq!(req["params"]["wait"]["until"], serde_json::json!(["working", "blocked"]));
        assert_eq!(req["params"]["wait"]["timeout_ms"], serde_json::json!(PROMPT_WAIT_TIMEOUT_MS));
        // The socket's own read budget must outlive the server-side wait, or a busy session
        // would read as a socket error instead of herdr's own `timeout` answer.
        assert!(Duration::from_secs(30).as_millis() as u64 > PROMPT_WAIT_TIMEOUT_MS);
    }

    // `pane.send_text` over the real socket: the success shape, and a `pane_not_found` error that
    // shares `agent.prompt`'s envelope, so `map_ok_response` shares its shape-checking.
    const SEND_TEXT_OK: &str = r#"{"id":"probe:send_text","result":{"type":"ok"}}"#;
    const SEND_TEXT_PANE_NOT_FOUND: &str =
        r#"{"error":{"code":"pane_not_found","message":"pane nonexistent-pane not found"},"id":"cli:request"}"#;

    #[test]
    fn map_ok_response_reads_the_real_send_text_shapes() {
        assert!(map_ok_response(SEND_TEXT_OK).is_ok());
        let err = map_ok_response(SEND_TEXT_PANE_NOT_FOUND).unwrap_err();
        assert_eq!(err, "pane nonexistent-pane not found");
    }

    #[test]
    fn map_ok_response_rejects_garbage_and_unrecognized_shapes() {
        assert!(map_ok_response("not json").is_err());
        assert!(map_ok_response(r#"{"id":"x","result":{"type":"something_else"}}"#).is_err());
    }

    // Captured live: a fresh claude in a herdr pane,
    // integration v8 installed, self-reported its session.
    const AGENT_GET_WITH_SESSION: &str = r#"{"id":"trantor:agent.get","result":{"type":"agent_info","agent":{"agent":"claude","agent_status":"idle","name":"p2drill","pane_id":"w2:p18","agent_session":{"agent":"claude","kind":"id","source":"herdr:claude","value":"152505be-9b47-45e7-9c5c-211adda4695e"}}}}"#;
    const AGENT_GET_NO_SESSION: &str = r#"{"id":"trantor:agent.get","result":{"type":"agent_info","agent":{"agent":"claude","agent_status":"idle","name":"drill","pane_id":"w2:p16"}}}"#;

    // Captured live (scratchpad/status-events.txt): a per-pane subscription frame, Claude
    // Code's startup trust dialog recognized as blocked.
    const STATUS_FRAME: &str = r#"{"data":{"agent":"claude","agent_status":"blocked","pane_id":"w2:p1B","workspace_id":"w2"},"event":"pane.agent_status_changed"}"#;
    const ACK_FRAME: &str = r#"{"id":"trantor:events.subscribe","result":{"type":"subscription_started"}}"#;
    const EVENTS_LOST: &str = r#"{"id":"trantor:events.subscribe","error":{"code":"events_lost","message":"subscription event buffer overflowed"}}"#;

    #[test]
    fn events_lost_on_a_fake_stream_requests_resubscribe_and_reseed() {
        let fake = std::io::Cursor::new(format!("{EVENTS_LOST}\n"));
        let mut stream = StatusStream { reader: Box::new(fake) };
        let error = stream.next_line().unwrap_err();
        assert!(error.contains("events_lost"));
        assert!(error.contains("resubscribe and reseed"));
    }

    #[test]
    fn status_frames_decode_for_their_pane_and_nothing_else() {
        assert_eq!(status_from_frame(STATUS_FRAME, "w2:p1B").as_deref(), Some("blocked"));
        // Another pane's frame is not ours.
        assert_eq!(status_from_frame(STATUS_FRAME, "w2:p8"), None);
        // The subscription ack is not a status.
        assert_eq!(status_from_frame(ACK_FRAME, "w2:p1B"), None);
        // Replayed global frames spell the event with underscores — same decode.
        let underscored = STATUS_FRAME.replace("pane.agent_status_changed", "pane_agent_status_changed");
        assert_eq!(status_from_frame(&underscored, "w2:p1B").as_deref(), Some("blocked"));
        // Unrelated events and garbage are silently not-ours.
        assert_eq!(status_from_frame(r#"{"data":{"pane_id":"w2:p1B"},"event":"pane_closed"}"#, "w2:p1B"), None);
        assert_eq!(status_from_frame("not json", "w2:p1B"), None);
    }

    #[test]
    fn only_a_clear_reply_says_whether_an_agent_runs() {
        assert_eq!(agent_in_reply(AGENT_GET_WITH_SESSION), Ok(true));
        assert_eq!(agent_in_reply(NOT_FOUND), Ok(false));
        for unclear in ["", "{}", r#"{"error":{"code":"internal"}}"#] {
            assert!(agent_in_reply(unclear).is_err(), "{unclear}");
        }
    }

    #[test]
    fn agent_status_reads_the_lifecycle_field() {
        // Reuses the captured agent.get fixture: status rides the same response.
        let v: serde_json::Value = serde_json::from_str(AGENT_GET_WITH_SESSION).unwrap();
        assert_eq!(
            v["result"]["agent"]["agent_status"].as_str(),
            Some("idle"),
            "fixture sanity: the captured record carries a status"
        );
    }

    #[test]
    fn reported_session_reads_the_integration_report_and_nothing_else() {
        assert_eq!(
            session_from_agent_get(AGENT_GET_WITH_SESSION).as_deref(),
            Some("152505be-9b47-45e7-9c5c-211adda4695e")
        );
        // No report (integration absent / pre-report) → None, never a guess.
        assert_eq!(session_from_agent_get(AGENT_GET_NO_SESSION), None);
        // No agent at the target → error response → None.
        assert_eq!(session_from_agent_get(NOT_FOUND), None);
        // A non-id reference kind (e.g. a path) is not a session id.
        let path_kind = AGENT_GET_WITH_SESSION.replace("\"kind\":\"id\"", "\"kind\":\"path\"");
        assert_eq!(session_from_agent_get(&path_kind), None);
    }

    #[test]
    fn kind_and_status_read_the_captured_agent_get() {
        assert_eq!(
            kind_and_status_from_agent_get(AGENT_GET_WITH_SESSION),
            (Some("claude".into()), Some("idle".into()))
        );
        assert_eq!(kind_and_status_from_agent_get(NOT_FOUND), (None, None));
        assert_eq!(kind_and_status_from_agent_get("not json"), (None, None));
    }

    #[test]
    fn pane_identity_does_not_require_session_registration() {
        let raw = serde_json::json!({"result": {"agent": {
            "agent": "codex", "agent_status": "working"
        }}}).to_string();
        assert_eq!(session_from_agent_get(&raw), None);
        assert_eq!(kind_and_status_from_agent_get(&raw),
            (Some("codex".into()), Some("working".into())));
    }

    #[test]
    fn unknown_error_codes_surface_their_message_verbatim() {
        let raw = r#"{"error":{"code":"something_new","message":"the server grew a new refusal"}}"#;
        assert_eq!(map_prompt_response(raw).unwrap_err(), "the server grew a new refusal");
    }

    #[test]
    fn a_late_answer_is_told_apart_from_a_herdr_that_is_not_there() {
        let (mut ours, _theirs) = UnixStream::pair().unwrap();
        ours.set_read_timeout(Some(Duration::from_millis(1))).unwrap();
        let late = std::io::Read::read(&mut ours, &mut [0u8; 1]).unwrap_err();
        assert!(is_late(&format!("herdr socket read failed: {late}")), "{late}");
        let gone = std::io::Error::from_raw_os_error(libc::ECONNREFUSED);
        assert!(!is_late(&format!("herdr is not reachable ({gone})")));
        assert!(!is_late("herdr is not reachable (No such file or directory)"));
    }

    #[test]
    fn garbage_and_unexpected_shapes_are_errors_not_outcomes() {
        assert!(map_prompt_response("not json at all").is_err());
        assert!(map_prompt_response(r#"{"id":"x","result":{"type":"pong"}}"#).is_err());
    }
}

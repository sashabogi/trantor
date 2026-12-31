use crate::bounded::Bounded as _;
#[allow(unused_imports)]
use super::*;

pub(crate) fn orch_pane_from_rows(raw: &str, project: &str) -> Option<String> {
    raw.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\t').collect();
            if f.len() >= 4 && f[0] == project && f[1] == "orch" && !f[3].trim().is_empty() {
                Some(f[3].trim().to_string())
            } else {
                None
            }
        })
        .next_back()
}

// Only the latest registered orchestrator pane can make a project live; crew panes never do.
// Maps each live project to "working" | "blocked" | "idle" (live-done counts as idle).
fn orchestrator_states_from_rows(
    rows: &str,
    agents: &serde_json::Value,
    mut process_info: impl FnMut(&str) -> Option<serde_json::Value>,
) -> std::collections::HashMap<String, String> {
    let mut panes = std::collections::BTreeMap::new();
    for line in rows.lines() {
        let fields: Vec<_> = line.split('\t').collect();
        if fields.len() >= 4 && fields[1] == "orch" && !fields[3].trim().is_empty() {
            panes.insert(fields[0], fields[3].trim());
        }
    }
    let statuses: std::collections::HashMap<&str, &str> = agents
        .get("result")
        .and_then(|result| result.get("agents"))
        .and_then(|agents| agents.as_array())
        .into_iter()
        .flatten()
        .filter_map(|agent| Some((agent.get("pane_id")?.as_str()?, agent.get("agent_status")?.as_str()?)))
        .collect();
    let mut checked = std::collections::HashMap::new();
    panes.into_iter()
        .filter_map(|(project, pane)| {
            let state = match statuses.get(pane).copied() {
                Some("working") => "working",
                Some("blocked") => "blocked",
                Some("idle") => "idle",
                Some("done") => {
                    let live = *checked.entry(pane).or_insert_with(|| {
                        process_info(pane).as_ref().is_some_and(has_foreground_agent)
                    });
                    if live { "idle" } else { return None }
                }
                _ => return None,
            };
            Some((project.to_string(), state.to_string()))
        })
        .collect()
}

fn live_orchestrators_from_rows(
    rows: &str,
    agents: &serde_json::Value,
    process_info: impl FnMut(&str) -> Option<serde_json::Value>,
) -> Vec<String> {
    let mut names: Vec<String> = orchestrator_states_from_rows(rows, agents, process_info).into_keys().collect();
    names.sort();
    names
}

fn has_foreground_agent(reply: &serde_json::Value) -> bool {
    reply.pointer("/result/process_info/foreground_processes")
        .and_then(|processes| processes.as_array())
        .is_some_and(|processes| processes.iter().any(|process| {
            process.get("name").and_then(|name| name.as_str()).is_some_and(|name| {
                !name.is_empty() && !matches!(name, "zsh" | "bash" | "sh" | "fish" | "-zsh" | "login")
            })
        }))
}

pub(crate) fn read_orchestrator_states() -> Result<std::collections::HashMap<String, String>, String> {
    let rows = std::fs::read_to_string(desktop_bus_dir().join("crew-windows.txt"))
        .unwrap_or_default();
    let out = identity_env::command("herdr")
        .args(["agent", "list"])
        .env("PATH", terminal_path())
        .output_within(crate::bounded::HERDR)
        .map_err(|e| unanswered(&e))?;
    if !out.status.success() {
        return Err("herdr agent list failed".to_string());
    }
    let agents = serde_json::from_slice(&out.stdout).map_err(|e| format!("herdr agent list: {e}"))?;
    states_or_slow(&rows, &agents, |pane| {
        let output = identity_env::command("herdr")
            .args(["pane", "process-info", "--pane", pane])
            .env("PATH", terminal_path())
            .output_within(crate::bounded::HERDR)?;
        Ok(output.status.success().then(|| serde_json::from_slice(&output.stdout).ok()).flatten())
    })
}

/// Too late is told apart from no: the window keeps what it knows on SLOW.
fn unanswered(error: &std::io::Error) -> String {
    if error.kind() == std::io::ErrorKind::TimedOut { SLOW.into() } else { format!("herdr is not answering: {error}") }
}

/// The whole snapshot is SLOW when one pane's answer came too late, so no session drops out of it.
fn states_or_slow(
    rows: &str,
    agents: &serde_json::Value,
    mut process_info: impl FnMut(&str) -> std::io::Result<Option<serde_json::Value>>,
) -> Result<std::collections::HashMap<String, String>, String> {
    let mut slow = false;
    let states = orchestrator_states_from_rows(rows, agents, |pane| {
        process_info(pane).unwrap_or_else(|error| {
            slow |= error.kind() == std::io::ErrorKind::TimedOut;
            None
        })
    });
    if slow { Err(SLOW.into()) } else { Ok(states) }
}

// Keep registry reads and foreground-process checks off the UI thread.
#[tauri::command]
pub(crate) async fn live_orchestrators() -> Result<Vec<String>, String> {
    let states = tauri::async_runtime::spawn_blocking(read_orchestrator_states)
        .await
        .map_err(|e| e.to_string())??;
    let mut names: Vec<String> = states.into_keys().collect();
    names.sort();
    Ok(names)
}

/// Project -> "working" | "blocked" | "idle" for every project with a live orchestrator.
#[tauri::command]
pub(crate) async fn orchestrator_states() -> Result<std::collections::HashMap<String, String>, String> {
    tauri::async_runtime::spawn_blocking(read_orchestrator_states)
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod live_orchestrator_tests {
    use super::{live_orchestrators_from_rows, orchestrator_states_from_rows};
    use serde_json::json;

    #[test]
    fn done_panes_need_a_foreground_agent_and_only_registered_done_panes_are_queried() {
        let rows = "alive\torch\tw\tnode\nalias\torch\tw\tnode\ndead\torch\tw\tshell\nmissing\torch\tw\tmissing\nidle\torch\tw\tidle\nunknown\torch\tw\tunknown\nseat\tclaude\tw\tseat";
        let agents = json!({"result": {"agents": [
            {"pane_id": "node", "agent_status": "done"},
            {"pane_id": "shell", "agent_status": "done"},
            {"pane_id": "missing", "agent_status": "done"},
            {"pane_id": "idle", "agent_status": "idle"},
            {"pane_id": "unknown", "agent_status": "unknown"},
            {"pane_id": "seat", "agent_status": "done"}
        ]}});
        let mut queried = Vec::new();
        let live = live_orchestrators_from_rows(rows, &agents, |pane| {
            queried.push(pane.to_string());
            match pane {
                "node" => Some(json!({"result": {"process_info": {"foreground_processes": [{"name": "node"}]}}})),
                "shell" => Some(json!({"result": {"process_info": {"foreground_processes": [{"name": "zsh"}]}}})),
                _ => None,
            }
        });
        assert_eq!(live, ["alias", "alive", "idle"]);
        queried.sort();
        assert_eq!(queried, ["missing", "node", "shell"]);
    }

    #[test]
    fn one_late_answer_makes_the_snapshot_slow_instead_of_dropping_a_session() {
        let rows = "ready\torch\tw\tp1\nbusy\torch\tw\tp2";
        let agents = json!({"result": {"agents": [
            {"pane_id": "p1", "agent_status": "done"}, {"pane_id": "p2", "agent_status": "working"}
        ]}});
        let late = super::states_or_slow(rows, &agents, |_| Err(std::io::ErrorKind::TimedOut.into()));
        assert_eq!(late, Err(super::SLOW.to_string()));
        let gone = super::states_or_slow(rows, &agents, |_| Ok(None)).unwrap();
        assert_eq!(gone.into_keys().collect::<Vec<_>>(), ["busy"]);
        assert_eq!(super::unanswered(&std::io::ErrorKind::TimedOut.into()), super::SLOW);
        assert_ne!(super::unanswered(&std::io::ErrorKind::NotFound.into()), super::SLOW);
    }

    #[test]
    fn shell_only_or_missing_process_names_are_not_live() {
        for processes in [json!([]), json!([{}]), json!([{"name": ""}]),
            json!([{"name": "zsh"}, {"name": "bash"}, {"name": "sh"}, {"name": "fish"}, {"name": "-zsh"}, {"name": "login"}])] {
            assert!(!super::has_foreground_agent(&json!({"result": {"process_info": {"foreground_processes": processes}}})));
        }
        assert!(!super::has_foreground_agent(&json!({})));
    }

    #[test]
    fn only_running_orchestrator_agents_count() {
        let rows = "idle\torch\tw\tp1\nworking\torch\tw\tp2\nblocked\torch\tw\tp3\nunknown\torch\tw\tp4\ndone\torch\tw\tp5\nmissing\torch\tw\tp6\nseat-only\tclaude\tw\tp7\nno-status\torch\tw\tp8";
        let agents = json!({"result": {"agents": [
            {"pane_id": "p1", "agent_status": "idle"},
            {"pane_id": "p2", "agent_status": "working"},
            {"pane_id": "p3", "agent_status": "blocked"},
            {"pane_id": "p4", "agent_status": "unknown"},
            {"pane_id": "p5", "agent_status": "done"},
            {"pane_id": "p7", "agent_status": "working"},
            {"pane_id": "p8"},
            {"pane_id": "unregistered", "agent_status": "idle"}
        ]}});
        assert_eq!(live_orchestrators_from_rows(rows, &agents, |_| None), ["blocked", "idle", "working"]);
    }

    #[test]
    fn states_map_working_blocked_idle_and_live_done() {
        let rows = "w\torch\tw\tp1\nb\torch\tw\tp2\ni\torch\tw\tp3\nld\torch\tw\tp4\ndd\torch\tw\tp5\nm\torch\tw\tp6";
        let agents = json!({"result": {"agents": [
            {"pane_id": "p1", "agent_status": "working"},
            {"pane_id": "p2", "agent_status": "blocked"},
            {"pane_id": "p3", "agent_status": "idle"},
            {"pane_id": "p4", "agent_status": "done"},
            {"pane_id": "p5", "agent_status": "done"}
        ]}});
        let states = orchestrator_states_from_rows(rows, &agents, |pane| match pane {
            "p4" => Some(json!({"result": {"process_info": {"foreground_processes": [{"name": "node"}]}}})),
            _ => Some(json!({"result": {"process_info": {"foreground_processes": [{"name": "zsh"}]}}})),
        });
        let mut got: Vec<_> = states.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        got.sort();
        assert_eq!(got, [("b", "blocked"), ("i", "idle"), ("ld", "idle"), ("w", "working")]);
    }

    #[test]
    fn latest_orchestrator_row_wins_over_old_running_pane() {
        let rows = "demo\torch\tw\told\ndemo\torch\tw\tnew\ndemo\tclaude\tw\tseat";
        let agents = json!({"result": {"agents": [
            {"pane_id": "old", "agent_status": "working"},
            {"pane_id": "seat", "agent_status": "idle"}
        ]}});
        assert!(live_orchestrators_from_rows(rows, &agents, |_| None).is_empty());
    }

    #[test]
    fn empty_or_malformed_inputs_never_claim_liveness() {
        assert!(live_orchestrators_from_rows("demo\torch\tw\tp1", &json!({}), |_| None).is_empty());
        let agents = json!({"result": {"agents": [{"pane_id": "p1", "agent_status": "idle"}]}});
        assert!(live_orchestrators_from_rows("broken\ndemo\torch\tw\t  ", &agents, |_| None).is_empty());
    }
}

/// Native identity comes from herdr; OpenCode's provider comes from its exact recorded session.
#[tauri::command]
pub(crate) fn pane_agent(pane: String) -> Result<Option<String>, String> {
    let kind = match herdr::ask_kind_and_status(&pane) {
        Err(error) if herdr::is_late(&error) => return Err(SLOW.into()),
        answer => answer.unwrap_or_default().0,
    };
    if kind.as_deref() != Some("opencode") { return Ok(kind); }
    Ok(herdr::chat_session(&pane).ok()
        .filter(|(_, harness, _)| harness == "opencode")
        .and_then(|(id, _, cwd)| sessions::open_code_pane_agent(&desktop_bus_dir(), &id, cwd.as_deref())))
}

/// herdr did not answer in time: nobody knows yet whether an agent is there.
pub(crate) const SLOW: &str = "slow";

/// Is the orchestrator mid-turn? Resolved by PANE id rather than by agent label, because "claude"
/// is not unique — a crew could run one as a seat. The pane is.
#[tauri::command]
pub(crate) fn orchestrator_status(project: String, generation: Option<u64>) -> Result<String, String> {
    if let Some(generation) = generation {
        let binding = live_chat_binding(generation)?;
        let (status, sid) = match herdr::ask_status_and_session(&binding.pane) {
            Err(error) if herdr::is_late(&error) => return Ok(SLOW.into()),
            answer => answer.unwrap_or_default(),
        };
        if binding.project != project || sid.as_ref() != Some(&binding.session_id) {
            return Ok("unknown".into());
        }
        return Ok(crate::turn_state::reconcile_orch_status(
            status.as_deref().unwrap_or("unknown"),
            crate::turn_state::transcript_turn_state(&binding.path()),
        ));
    }
    let rows =
        std::fs::read_to_string(desktop_bus_dir().join("crew-windows.txt")).unwrap_or_default();
    let pane = match orch_pane_from_rows(&rows, &project) {
        Some(p) => p,
        None => return Ok("none".into()),
    };
    match crate::local_sessions::herdr_pane_answers(&pane) {
        Ok(true) => {}
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => return Ok(SLOW.into()),
        _ => return Ok("none".into()),
    }
    let out = match identity_env::command("herdr")
        .args(["agent", "list"])
        .env("PATH", terminal_path())
        .output_within(crate::bounded::HERDR)
    {
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => return Ok(SLOW.into()),
        answer => answer.map_err(|_| "herdr is not answering".to_string())?,
    };
    let v: serde_json::Value = serde_json::from_str(String::from_utf8_lossy(&out.stdout).trim())
        .unwrap_or(serde_json::Value::Null);
    let agents = v
        .get("result")
        .and_then(|r| r.get("agents"))
        .and_then(|a| a.as_array())
        .cloned()
        .unwrap_or_default();
    for a in agents {
        if a.get("pane_id").and_then(|p| p.as_str()) == Some(pane.as_str()) {
            let herdr_status = a.get("agent_status").and_then(|s| s.as_str()).unwrap_or("unknown");
            // #14644: herdr's published status can sit on `working` for an idle Claude pane; the
            // transcript's turn end overrules it.
            return Ok(crate::turn_state::reconcile_orch_status(
                herdr_status,
                crate::turn_state::orch_turn_state(&project),
            ));
        }
    }
    Ok("unknown".into())
}

/// Send raw key presses to a pane. Separate from pane_send because interrupting a turn is a KEY,
/// not text — typing the word "Escape" would just be typed.
#[tauri::command]
pub(crate) fn pane_keys(target: String, keys: String) -> Result<(), String> {
    let target = chat_pane(&target)?;
    // Closed list. This runs a subprocess, so an arbitrary string would be an injection surface,
    // and there is no reason the front end should be able to press anything it likes.
    const ALLOWED: &[&str] = &["Escape", "Enter", "C-c"];
    if !ALLOWED.contains(&keys.as_str()) {
        return Err(format!("key '{keys}' is not offered"));
    }
    if target.trim().is_empty() {
        return Err("no pane".into());
    }
    let out = identity_env::command("herdr")
        .args(["pane", "send-keys", &target, &keys])
        .env("PATH", terminal_path())
        .output_at_last("sending a key to the session")
        .map_err(|e| format!("herdr: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Press a closed sequence of keys on a pane (#15735), one herdr call per key with a short pause,
/// so a TUI that changes state on one key (an enum list expanding) has drawn before the next lands.
/// Every key is checked before any is pressed.
pub(crate) fn press_keys(target: &str, keys: &[&str]) -> Result<(), String> {
    const ALLOWED: &[&str] = &["Escape", "Enter", "C-c", "Backspace", "Right", "Down", "Space"];
    const BETWEEN_KEYS: std::time::Duration = std::time::Duration::from_millis(150);
    if let Some(key) = keys.iter().find(|key| !ALLOWED.contains(key)) {
        return Err(format!("key '{key}' is not offered"));
    }
    if target.trim().is_empty() {
        return Err("no pane".into());
    }
    for (index, key) in keys.iter().enumerate() {
        if index > 0 {
            std::thread::sleep(BETWEEN_KEYS);
        }
        let out = identity_env::command("herdr")
            .args(["pane", "send-keys", target, key])
            .env("PATH", terminal_path())
            .output_at_last("sending a key to the session")
            .map_err(|e| format!("herdr: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
    }
    Ok(())
}

/// Answer a picker (AskUserQuestion, a permission prompt) with raw keystrokes (#6094): the picker IS
/// the blocked state `agent.prompt` refuses, so this rides `herdr::send_text`, the pane-level
/// primitive with no agent-lifecycle gating and no client lifecycle to get wrong.
#[tauri::command]
pub(crate) fn ask_answer(target: String, data: String) -> Result<(), String> {
    if target.trim().is_empty() {
        return Err("no pane".into());
    }
    crate::ask_type::type_answer(&chat_pane(&target)?, &data)
}

// herdr agent.prompt owns delivery truth and refuses blocked agents before bytes land.
// Never resend based on a missing transcript echo (#13913).
#[tauri::command]
pub(crate) fn pane_send(target: String, text: String) -> PromptDelivery {
    match chat_pane(&target) {
        Ok(pane) => desktop_receipt(deliver_prompt(&pane, &text)),
        Err(error) => PromptDelivery { outcome: "no_agent", error: Some(error) },
    }
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct PromptDelivery {
    pub(crate) outcome: &'static str,
    pub(crate) error: Option<String>,
}

pub(crate) fn deliver_prompt(target: &str, text: &str) -> PromptDelivery {
    if target.trim().is_empty() {
        return PromptDelivery { outcome: "no_agent", error: Some("no pane".into()) };
    }
    prompt_delivery(herdr::prompt(target, text))
}

// Composer and phone acknowledgments share both herdr's outcome and the explanation (#12130).
pub(crate) fn prompt_delivery(result: Result<herdr::PromptOutcome, String>) -> PromptDelivery {
    use herdr::PromptOutcome;
    let (outcome, error) = match result {
        Ok(PromptOutcome::Delivered) => ("delivered", None),
        Ok(PromptOutcome::TimedOut) => ("sent", Some(
            "Sent, not yet picked up — the session is mid-turn; it will take the message at the \
             next boundary.".into())),
        Ok(PromptOutcome::Blocked) => ("blocked", Some(
            "The agent is waiting on an approval or question in its terminal — answer it there \
             (Terminal tray), then send again. Nothing was typed.".into())),
        Ok(PromptOutcome::NotReady) => ("not_ready", Some(
            "The agent is still starting up — try again in a moment. Nothing was typed.".into())),
        // #13913: herdr's agent_prompt_stalled means the text and Enter WERE sent; the agent just
        // showed no activity within 5s. Treating it as failed offered a retry that duplicates it.
        Ok(PromptOutcome::Stalled) => ("sent", Some(
            "Typed into the session, but it hasn't started on it yet. Don't send it again; \
             check the pane if it stays quiet.".into())),
        Ok(PromptOutcome::NoAgent) => ("no_agent", Some(
            "No agent is running in this pane — reopen the session first.".into())),
        Err(error) => ("stalled", Some(error)),
    };
    PromptDelivery { outcome, error }
}

// A socket read timeout follows a completed write. Keep the diagnostic, but
// never offer Chat's retry button when the first Enter may already have landed.
fn desktop_receipt(mut delivery: PromptDelivery) -> PromptDelivery {
    if let Some(reason) = delivery.error.as_deref()
        .and_then(|error| error.strip_prefix("herdr socket read failed: ")) {
        let reason = reason.to_ascii_lowercase();
        if reason.contains("timed out") || reason.contains("resource temporarily unavailable") {
            delivery.outcome = "sent";
        }
    }
    delivery
}

/// What the phone is told when its message met a blocked session (#15166). The hub holds the
/// message and names the pending prompt itself, so this never points at a desktop control.
const BLOCKED_FOR_PHONE: &str =
    "The session is waiting on a prompt in its terminal. Nothing was typed.";

pub(crate) fn for_phone(mut delivery: PromptDelivery) -> PromptDelivery {
    if delivery.outcome == "blocked" {
        delivery.error = Some(BLOCKED_FOR_PHONE.into());
    }
    delivery
}

const PROMPT_TEXT_MAX: usize = 2000;
const SCREEN_LINES_MAX: usize = 30;

/// Credential shapes replaced before screen or dialog text leaves this Mac. The same list as
/// lib/scrub.mjs, which the leak guard and the hub's event log use.
fn secret_patterns() -> &'static [(regex::Regex, &'static str)] {
    static PATTERNS: std::sync::OnceLock<Vec<(regex::Regex, &'static str)>> =
        std::sync::OnceLock::new();
    PATTERNS.get_or_init(|| {
        [
            (r"sk-[A-Za-z0-9_-]{16,}", "openai-key"),
            (r"(?:sk_live_|pk_live_|rk_live_)[A-Za-z0-9]{16,}", "stripe-key"),
            (r"xai-[A-Za-z0-9]{16,}", "xai-key"),
            (r"AKIA[A-Z0-9]{16}", "aws-access-key-id"),
            (r"(?:ghp_|gho_|ghs_|ghu_|ghr_|github_pat_)[A-Za-z0-9_]{20,}", "github-token"),
            (r"AIza[A-Za-z0-9_-]{35}", "google-api-key"),
            (r"xox[baprs]-[A-Za-z0-9-]{10,}", "slack-token"),
            (r"eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}", "jwt"),
            (r"Bearer [A-Za-z0-9._-]{20,}", "bearer-token"),
            (r"-----BEGIN\s(?:[A-Za-z]+\s)*PRIVATE KEY-----", "pem-private-key"),
            (r"(?i)(?:priv(?:ate)?|secret|seed)[^\n]{0,40}?\b[0-9a-f]{64}\b", "hex64-private"),
        ]
        .into_iter()
        .filter_map(|(pattern, kind)| Some((regex::Regex::new(pattern).ok()?, kind)))
        .collect()
    })
}

pub(crate) fn redact(text: &str) -> String {
    let mut found: Vec<(usize, usize, &str)> = secret_patterns()
        .iter()
        .flat_map(|(pattern, kind)| pattern.find_iter(text).map(|m| (m.start(), m.end(), *kind)))
        .collect();
    found.sort_by_key(|(start, end, _)| (*start, std::cmp::Reverse(*end)));
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for (start, end, kind) in found {
        if start < last {
            continue;
        }
        out.push_str(&text[last..start]);
        out.push_str(&format!("[REDACTED:{kind}]"));
        last = end;
    }
    out.push_str(&text[last..]);
    out
}

/// Prompt text as the hub takes it: redacted, then cut to the hub's 2000 characters.
pub(crate) fn bound_text(text: &str) -> String {
    redact(text.trim()).chars().take(PROMPT_TEXT_MAX).collect()
}

/// The screen lines a blocked pane shows, for a prompt no hook described: blank lines and control
/// characters dropped, the last lines kept (a dialog sits at the bottom), redacted and bounded.
pub(crate) fn screen_lines(raw: &str) -> String {
    let lines: Vec<String> = raw
        .lines()
        .map(|line| line.chars().filter(|ch| !ch.is_control()).collect::<String>())
        .map(|line| line.trim_end().to_string())
        .filter(|line| !line.trim().is_empty())
        .collect();
    let kept = &lines[lines.len().saturating_sub(SCREEN_LINES_MAX)..];
    let redacted = redact(&kept.join("\n"));
    let over = redacted.chars().count().saturating_sub(PROMPT_TEXT_MAX);
    redacted.chars().skip(over).collect()
}

/// The visible screen of `pane` as plain text. A read-only herdr call; empty when herdr refuses.
pub(crate) fn visible_screen(pane: &str) -> String {
    visible_screen_checked(pane).unwrap_or_default()
}

/// Startup must distinguish a blank booting terminal from a failed screen read.
pub(crate) fn visible_screen_checked(pane: &str) -> Result<String, String> {
    let gate = crate::pane_access::gate(pane);
    let _held = crate::lock_or_recover(&gate);
    let out = identity_env::command("herdr")
        .args(["pane", "read", pane, "--source", "visible", "--format", "text"])
        .env("PATH", terminal_path())
        .stdin(std::process::Stdio::null())
        .output_within(crate::bounded::HERDR)
        .map_err(|error| format!("Could not read orchestrator pane {pane}: herdr could not start ({error})."))?;
    if !out.status.success() {
        return Err(format!("Could not read orchestrator pane {pane}: herdr exited with {}: {}",
            out.status, bound_text(&String::from_utf8_lossy(&out.stderr))));
    }
    String::from_utf8(out.stdout)
        .map_err(|error| format!("Could not read orchestrator pane {pane}: invalid UTF-8 ({error})."))
}

/// Is this seat writing to its worktree right now? One owner for this answer: herdr, which
/// crew-runner tells at every turn boundary. It decides whether a human edit is allowed, so no guess.
#[tauri::command]
pub(crate) fn seat_state(agent: String) -> Result<String, String> {
    if agent.trim().is_empty() {
        return Ok("unknown".into());
    }
    let out = identity_env::command("herdr")
        .args(["agent", "list"])
        .env("PATH", terminal_path())
        .output_within(crate::bounded::HERDR)
        .map_err(|_| "herdr is not answering".to_string())?;
    let raw = String::from_utf8_lossy(&out.stdout);
    let v: serde_json::Value = match serde_json::from_str(raw.trim()) {
        Ok(v) => v,
        Err(_) => return Ok("unknown".into()),
    };
    let agents = v
        .get("result")
        .and_then(|r| r.get("agents"))
        .and_then(|a| a.as_array())
        .cloned()
        .unwrap_or_default();
    for a in agents {
        if a.get("agent").and_then(|x| x.as_str()) == Some(agent.as_str()) {
            return Ok(a
                .get("agent_status")
                .and_then(|x| x.as_str())
                .unwrap_or("unknown")
                .to_string());
        }
    }
    Ok("unknown".into())
}

#[cfg(test)]
mod prompt_delivery_tests {
    use super::*;

    /// #13913: a timed-out wait is herdr saying the bytes landed but the session has not
    /// picked them up — "sent", never a failure, so nothing downwind resends.
    #[test]
    fn stalled_is_sent_never_a_retryable_failure() {
        let d = prompt_delivery(Ok(herdr::PromptOutcome::Stalled));
        assert_eq!(d.outcome, "sent");
        assert!(d.error.is_some_and(|e| e.contains("Don't send it again")));
    }

    #[test]
    fn timed_out_is_sent_not_a_failure() {
        let d = prompt_delivery(Ok(herdr::PromptOutcome::TimedOut));
        assert_eq!(d.outcome, "sent");
        assert!(d.error.is_some_and(|e| e.to_lowercase().contains("not yet picked up")));
    }

    /// Delivered carries no error, and herdr's own error text rides verbatim — never guessed
    /// into a friendlier shape that hides what the server actually said.
    #[test]
    fn delivered_carries_no_error_and_herdr_errors_ride_verbatim() {
        let d = prompt_delivery(Ok(herdr::PromptOutcome::Delivered));
        assert_eq!(d.outcome, "delivered");
        assert_eq!(d.error, None);
        let e = prompt_delivery(Err("herdr socket read failed: timed out".into()));
        assert_eq!(e.outcome, "stalled");
        assert_eq!(e.error.as_deref(), Some("herdr socket read failed: timed out"));
    }

    #[test]
    fn timeout_after_writing_the_request_never_offers_a_retry() {
        for reason in ["timed out", "Resource temporarily unavailable (os error 35)"] {
            let message = format!("herdr socket read failed: {reason}");
            let d = desktop_receipt(prompt_delivery(Err(message.clone())));
            assert_eq!(d.outcome, "sent");
            assert_eq!(d.error, Some(message));
        }
        let failed = prompt_delivery(Err("herdr socket read failed: connection reset".into()));
        assert_eq!(desktop_receipt(failed).outcome, "stalled");
    }

    /// #15166: the phone's blocked ack names no desktop control; the composer keeps its wording.
    #[test]
    fn the_phone_blocked_ack_drops_the_terminal_tray_sentence() {
        let composer = prompt_delivery(Ok(herdr::PromptOutcome::Blocked));
        assert!(composer.error.as_deref().is_some_and(|e| e.contains("Terminal tray")));
        let phone = for_phone(composer);
        assert_eq!(phone.outcome, "blocked");
        let said = phone.error.unwrap();
        assert!(!said.contains("Terminal tray") && !said.contains("send again"), "{said}");
        assert!(said.contains("Nothing was typed"));
        let sent = for_phone(prompt_delivery(Ok(herdr::PromptOutcome::TimedOut)));
        assert!(sent.error.is_some_and(|e| e.contains("not yet picked up")), "others untouched");
    }

    #[test]
    fn redaction_replaces_credential_shapes_and_leaves_plain_text_alone() {
        let fill = |n: usize| "a1B2".repeat(n);
        let openai = format!("sk-{}", fill(5));
        let github = format!("ghp_{}", fill(6));
        let bearer = format!("Bearer {}", fill(6));
        let hex = format!("private key: {}", "0f".repeat(32));
        let text = format!("curl -H '{bearer}' x\nexport A={openai}\ngit push {github}\n{hex}\nplain line");
        let out = redact(&text);
        for secret in [&openai, &github, &fill(6), &"0f".repeat(32)] {
            assert!(!out.contains(secret.as_str()), "{out}");
        }
        for kind in ["bearer-token", "openai-key", "github-token", "hex64-private"] {
            assert!(out.contains(&format!("[REDACTED:{kind}]")), "{kind} in {out}");
        }
        assert!(out.ends_with("plain line"));
        assert_eq!(redact("touch scratch-marker.txt"), "touch scratch-marker.txt");
        let sha = "0f".repeat(32);
        assert_eq!(redact(&sha), sha, "a bare digest is not a key");
    }

    #[test]
    fn screen_lines_are_bounded_redacted_and_keep_the_bottom_of_the_screen() {
        let mut raw = String::from("\n\n");
        for n in 0..50 {
            raw.push_str(&format!("line {n}   \n\n"));
        }
        raw.push_str(&format!("token sk-{}\n \x1b[1m Do you trust this folder?\n", "a1B2".repeat(5)));
        let out = screen_lines(&raw);
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines.len(), 30);
        assert_eq!(lines[0], "line 22");
        assert_eq!(lines[28], "token [REDACTED:openai-key]");
        assert_eq!(lines[29], " [1m Do you trust this folder?");
        let long = screen_lines(&"é".repeat(5000));
        assert_eq!(long.chars().count(), 2000);
        assert_eq!(bound_text(&format!("  {}  ", "x".repeat(2500))).len(), 2000);
        assert_eq!(screen_lines(""), "");
    }

    /// An empty target names its own outcome before herdr is ever asked.
    #[test]
    fn an_empty_target_names_its_own_outcome() {
        let d = deliver_prompt("   ", "anything");
        assert_eq!(d.outcome, "no_agent");
        assert_eq!(d.error.as_deref(), Some("no pane"));
    }
}

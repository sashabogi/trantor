//! Phone controls use the desktop command implementations, after the existing relay claim.
use super::*;
use crate::{pane_mode, settings};

const MODELS: &[(&str, &str)] = &[("default", "Default"), ("opus", "Opus"), ("fable", "Fable"), ("sonnet", "Sonnet")];
const MODES: &[(&str, &str)] = &[("default", "Agent"), ("acceptEdits", "Agent, accept edits"), ("plan", "Plan"), ("auto", "Auto"), ("bypassPermissions", "Bypass permissions")];
const PERMISSIONS: &[(&str, &str)] = &[("prompt", "Ask before acting"), ("bypass", "Act without asking"), ("auto", "Full auto")];

fn choices(rows: &[(&str, &str)]) -> Value {
    json!(rows.iter().map(|(value, label)| json!({"value": value, "label": label})).collect::<Vec<_>>())
}

fn permission(raw: &str, mode: Option<&str>, claude: bool) -> Option<&'static str> {
    let raw: Value = serde_json::from_str(raw).ok()?;
    match (raw["resolved"]["harness"].as_str(), raw["resolved"]["baton"].as_str()) {
        (Some("bypass"), Some("auto")) if !claude || matches!(mode, Some("auto" | "bypassPermissions")) => Some("auto"),
        (Some("bypass"), Some("auto")) => None,
        (Some("bypass"), _) => Some("bypass"),
        (Some("prompt"), _) => Some("prompt"),
        _ => None,
    }
}

pub(super) fn read(seat: &local_sessions::HerdrSeat) -> Value {
    let binding = chat::ChatBinding::resolve(&seat.project, &seat.agent, None);
    let claude = binding.as_ref().is_some_and(|b| b.agent == "claude");
    let mode = if claude { pane_mode::read_mode(&seat.surface).ok().map(|r| r.mode).filter(|m| *m != "unknown") } else { None };
    let raw = settings::read_autonomy(Some(seat.project.clone())).ok();
    let modes: Vec<_> = MODES.iter().copied().filter(|(value, _)| matches!(*value, "default" | "acceptEdits" | "plan") || mode == Some(*value)).collect();
    let models = binding.as_ref().and_then(|b| chat::controls::models(b).ok()).unwrap_or_default();
    json!({"models": models,
        "modes": choices(if claude { &modes } else { &[] }), "mode": mode,
        "permissions": choices(if raw.is_some() { PERMISSIONS } else { &[] }),
        "permission": raw.as_deref().and_then(|raw| permission(raw, mode, claude))})
}

fn validate(prompt: &Value, session: Option<&str>, claude: bool) -> Result<(String, String), String> {
    if session.is_none() || prompt["session"].as_str() != session { return Err("The session changed; refresh before changing controls.".into()); }
    let dial = prompt["dial"].as_str().unwrap_or("");
    let value = prompt["value"].as_str().unwrap_or("");
    let allowed = match dial { "model" if claude => MODELS, "mode" if claude => MODES, "permission" => PERMISSIONS, _ => &[] };
    if !allowed.iter().any(|(v, _)| *v == value) { return Err("That control is not supported by this session.".into()); }
    Ok((dial.into(), value.into()))
}

async fn mode_gate() -> Result<(), String> {
    for report in crate::agent_cli::agent_cli_compatibility().await {
        if report.cli != "claude" { continue; }
        let installed = report.installed.as_deref().and_then(crate::agent_cli::release_version_parts);
        for feature in report.features {
            if feature.name == "Mode menu" {
                let minimum = crate::agent_cli::release_version_parts(feature.verified_from);
                if installed.as_ref().zip(minimum.as_ref()).is_some_and(|(a, b)| a < b) {
                    return Err(format!("Mode switching needs Claude Code {} or newer.", feature.verified_from));
                }
            }
        }
    }
    Ok(())
}

pub(super) async fn deliver(prompt: &Value, seat: &local_sessions::HerdrSeat, execution: &ClaimExecution) -> Value {
    match apply(prompt, seat, execution).await {
        Ok(result) => result,
        Err(error) => json!({"outcome": "not_ready", "error": error}),
    }
}

async fn apply(prompt: &Value, seat: &local_sessions::HerdrSeat, execution: &ClaimExecution) -> Result<Value, String> {
    let seat = seat.clone();
    let expected_session = prompt["session"].as_str().unwrap_or_default().to_string();
    let prompt = prompt.clone();
    let (dial, value, binding) = tokio::task::spawn_blocking({
        let seat = seat.clone();
        move || {
            if !enabled().load(Ordering::SeqCst) || !still_hosted(&seat) { return Err("Session is no longer hosted here.".into()); }
            let binding = chat::ChatBinding::resolve(&seat.project, &seat.agent, None).ok_or("No verified live Chat session")?;
            let (dial, value) = if prompt["dial"] == "model" {
                if prompt["session"] != binding.session_id { return Err("The session changed; refresh before changing controls.".into()); }
                ("model".into(), prompt["value"].as_str().ok_or("Missing model")?.to_string())
            } else { validate(&prompt, Some(&binding.session_id), binding.agent == "claude")? };
            Ok::<_, String>((dial, value, binding))
        }
    }).await.map_err(|e| e.to_string())??;
    let claude = binding.agent == "claude";
    if dial == "mode" || (dial == "permission" && value == "auto" && claude) { mode_gate().await?; }
    // Recheck after the version query: a restart or disabled relay must not redirect this request.
    if !enabled().load(Ordering::SeqCst) || binding.session_id != expected_session || !binding.current() || !still_hosted(&seat) {
        return Err("The session changed before the control was applied.".into());
    }
    if !execution.begin() { return Err(CLAIM_LOST.into()); }
    if dial == "mode" {
        pane_mode::pane_mode_set(seat.surface, value).await?;
    } else if dial == "model" {
        return tokio::task::spawn_blocking(move || {
            chat::controls::set_model(&binding, &value)?;
            Ok(json!({"outcome":"delivered"}))
        }).await.map_err(|e| e.to_string())?;
    } else {
        if value == "auto" && claude {
            let current = pane_mode::pane_mode_get(seat.surface.clone()).await?;
            let mode = if current.mode == "bypassPermissions" { "bypassPermissions" } else { "auto" };
            pane_mode::pane_mode_set(seat.surface, mode.into()).await?;
        }
        tokio::task::spawn_blocking(move || {
            settings::autonomy_set(Some(seat.project.clone()), "harness".into(), if value == "auto" { "bypass" } else { &value }.into())?;
            settings::autonomy_set(Some(seat.project), "baton".into(), if value == "auto" { "auto" } else { "ask" }.into())
        }).await.map_err(|e| e.to_string())??;
    }
    Ok(json!({"outcome": "delivered"}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_stale_and_unsupported_controls() {
        let p = json!({"session":"s", "dial":"model", "value":"opus"});
        assert!(validate(&p, Some("new"), true).is_err());
        assert!(validate(&p, Some("s"), false).is_err());
        assert!(validate(&p, Some("s"), true).is_ok());
        assert!(validate(&json!({"session":"s", "dial":"model", "value":"opus\nquit"}), Some("s"), true).is_err());
    }
    #[test]
    fn full_auto_requires_live_mode_confirmation() {
        let raw = r#"{"resolved":{"harness":"bypass","baton":"auto"}}"#;
        assert_eq!(permission(raw, Some("default"), true), None);
        assert_eq!(permission(raw, Some("auto"), true), Some("auto"));
        assert_eq!(permission(raw, Some("bypassPermissions"), true), Some("auto"));
    }
}

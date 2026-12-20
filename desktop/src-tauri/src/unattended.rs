//! The app owns full-auto succession: no chat view or transcript subscription is required.
use std::collections::HashSet;
use std::time::Duration;
use tauri::Manager;

#[path = "unattended_policy.rs"]
mod policy;

/// Only live panes are considered. The command's entry guard checks liveness again immediately
/// before acting; neither an old transcript nor a durable session mapping proves a live agent.
fn candidates() -> Vec<(String, String, f64)> {
    let mut found = Vec::new();
    let Ok(states) = crate::panes::read_orchestrator_states() else { return found };
    for project in states.keys() {
        let Ok(raw) = crate::settings::read_autonomy(Some(project.clone())) else { continue };
        let Ok(dials) = serde_json::from_str::<serde_json::Value>(&raw) else { continue };
        if !policy::full_auto(dials["resolved"]["harness"].as_str(), dials["resolved"]["baton"].as_str()) {
            continue;
        }
        let Some(session) = crate::chat::orch_session_id(project) else { continue };
        let Ok(path) = crate::orchestrator_transcript_path(project, &session) else { continue };
        let (_, _, meta) = crate::watchers::seed_tail(&path);
        if let Some(frac) = meta.context.frac {
            found.push((project.clone(), session, frac));
        }
    }
    found
}

pub(crate) fn start(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut claimed = HashSet::new();
        loop {
            // CLI reads, herdr and transcript decoding must not block the UI or async executor.
            if let Ok(found) = tauri::async_runtime::spawn_blocking(candidates).await {
                for (project, session, frac) in found {
                    let busy = {
                        let chains = app.state::<crate::succession::HandoffChains>();
                        let busy = crate::lock_or_recover(&chains.0).contains(&project);
                        busy
                    };
                    if !policy::claim(&mut claimed, &project, &session, frac, busy) { continue; }
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(error) = crate::succession::handoff_now(app, project.clone(), Some("unattended".into()), None, None).await {
                            // Do not retry a failed chain on the same transcript every tick. The
                            // existing handoff state exposes the failure; a manual retry is allowed.
                            crate::app_trace(&format!("handoff[{project}]: unattended session={session} failed: {error}"));
                        }
                    });
                }
            }
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
    });
}

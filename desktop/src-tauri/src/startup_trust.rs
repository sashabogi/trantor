//! Folder trust is an operator decision, before the kickoff can reach an idle Claude session.
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Clone, Serialize)]
pub(crate) struct TrustPrompt {
    project: String,
    folder: String,
    id: u64,
    #[serde(skip)]
    pane: String,
    #[serde(skip)]
    answer: Option<bool>,
}

fn prompts() -> &'static Mutex<HashMap<String, TrustPrompt>> {
    static PROMPTS: OnceLock<Mutex<HashMap<String, TrustPrompt>>> = OnceLock::new();
    PROMPTS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, PartialEq)]
struct Dialog { folder: String, selected: usize, yes: usize }

fn dialog(screen: &str) -> Option<Dialog> {
    let rows: Vec<_> = screen.lines().map(str::trim).filter(|s| !s.is_empty()).collect();
    let title = rows.iter().rposition(|s| *s == "Trust this folder?")?;
    let tail = &rows[title + 1..];
    let folder = tail.iter().find(|s| s.starts_with('/'))?.to_string();
    let mut choices = Vec::new();
    let mut selected = None;
    for row in tail {
        let cursor = row.starts_with('❯') || row.starts_with('›') || row.starts_with('>');
        let label = row.trim_start_matches(['❯', '›', '>']).trim();
        let label = label.strip_prefix("1. ").or_else(|| label.strip_prefix("2. ")).unwrap_or(label);
        if label == "No, exit" || label == "Yes, I trust this folder" {
            if cursor { if selected.replace(choices.len()).is_some() { return None; } }
            choices.push(label);
        } else if !choices.is_empty() && !label.to_ascii_lowercase().contains("enter to confirm")
            && !label.to_ascii_lowercase().contains("esc to cancel") {
            return None;
        }
    }
    if choices.len() != 2 || choices[0] == choices[1] { return None; }
    Some(Dialog { folder, selected: selected?, yes: choices.iter().position(|s| *s == "Yes, I trust this folder")? })
}

fn keys(d: &Dialog, trust: bool) -> String {
    let target = if trust { d.yes } else { 1 - d.yes };
    match target.cmp(&d.selected) {
        std::cmp::Ordering::Less => "\x1b[A\r",
        std::cmp::Ordering::Greater => "\x1b[B\r",
        std::cmp::Ordering::Equal => "\r",
    }.into()
}

#[tauri::command]
pub(crate) fn startup_trust_prompt(project: String) -> Option<TrustPrompt> {
    crate::lock_or_recover(prompts()).get(&project).filter(|p| p.answer.is_none()).cloned()
}

#[tauri::command]
pub(crate) async fn startup_trust_answer(project: String, id: u64, trust: bool) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let mut pending = crate::lock_or_recover(prompts());
        let p = pending.get_mut(&project).filter(|p| p.id == id && p.answer.is_none())
            .ok_or("The folder trust question has changed. Wait for the current question.")?;
        let current = dialog(&crate::panes::visible_screen(&p.pane))
            .filter(|d| d.folder == p.folder).ok_or("The folder trust dialog is no longer visible.")?;
        if !matches!(crate::herdr::pane_scroll(&p.pane, None), Ok(s) if s.offset_from_bottom == 0) {
            return Err("Return the terminal to its live screen before answering.".into());
        }
        crate::herdr::send_text(&p.pane, &keys(&current, trust))?;
        p.answer = Some(trust);
        Ok(())
    }).await.map_err(|e| e.to_string())?
}

fn emit(app: &tauri::AppHandle, project: &str, prompt: Option<TrustPrompt>) {
    use tauri::Emitter;
    let _ = app.emit("startup-trust", serde_json::json!({ "project": project, "prompt": prompt }));
}

// A guard clears the prompt on every return, including pane read errors and declined trust.
struct Pending<'a> { app: &'a tauri::AppHandle, project: &'a str }
impl Drop for Pending<'_> {
    fn drop(&mut self) {
        crate::lock_or_recover(prompts()).remove(self.project);
        emit(self.app, self.project, None);
    }
}

pub(crate) async fn wait(app: &tauri::AppHandle, project: &str, pane: &str) -> Result<(), String> {
    let _pending = Pending { app, project };
    let mut deadline = Instant::now() + Duration::from_secs(90);
    let mut offered = false;
    loop {
        let target = pane.to_owned();
        let (screen, status) = tokio::task::spawn_blocking(move || (
            crate::panes::visible_screen(&target), crate::herdr::agent_status(&target),
        )).await.map_err(|e| e.to_string())?;
        let answer = crate::lock_or_recover(prompts()).get(project).and_then(|p| p.answer);
        if answer == Some(false) { return Err("Folder not trusted. Orchestrator start cancelled.".into()); }
        if let Some(d) = dialog(&screen) {
            if offered && crate::lock_or_recover(prompts()).get(project).is_some_and(|p| p.folder != d.folder) {
                return Err("The folder trust question changed. Start again to review it.".into());
            }
            if !offered {
                static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
                let p = TrustPrompt { project: project.into(), folder: d.folder, pane: pane.into(),
                    id: NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed), answer: None };
                crate::lock_or_recover(prompts()).insert(project.into(), p.clone());
                emit(app, project, Some(p.clone()));
                crate::genesis::emit_wake_progress(app, project, "trust_required", Some(p.folder));
                offered = true;
            }
            // Human deliberation consumes none of the startup budget.
            if answer.is_none() { deadline = Instant::now() + Duration::from_secs(90); }
            else if Instant::now() >= deadline { return Err("Claude Code did not dismiss its trust dialog. Start again when ready.".into()); }
        } else {
            if offered {
                if answer != Some(true) {
                    return Err("Folder trust dialog closed. Orchestrator start cancelled; start again when ready.".into());
                }
                crate::lock_or_recover(prompts()).remove(project);
                emit(app, project, None);
                crate::genesis::emit_wake_progress(app, project, "waiting_idle", None);
                offered = false;
            }
            if screen.contains("Trust this folder?") {
                return Err("Folder trust dialog could not be read. Open Terminal to review it; kickoff was not sent.".into());
            }
            if !screen.trim().is_empty() && status.as_deref() == Some("idle") { return Ok(()); }
            if Instant::now() >= deadline { return Err("Orchestrator did not become ready for its first prompt.".into()); }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const SCREEN: &str = "Trust this folder?\n/home/example/new-project\n❯ 1. No, exit\n  2. Yes, I trust this folder\nEnter to confirm · Esc to cancel";
    #[test]
    fn detects_only_the_active_trust_dialog() {
        let d = dialog(SCREEN).unwrap();
        assert_eq!(d.folder, "/home/example/new-project");
        assert!(dialog(&format!("{SCREEN}\nReady for your prompt")).is_none());
        assert!(dialog(&SCREEN.replace('❯', " ")).is_none());
        assert!(dialog(&SCREEN.replace("Trust this folder?", "Allow Bash?")).is_none());
    }
    #[test]
    fn both_choices_follow_the_current_cursor_and_order() {
        let d = dialog(SCREEN).unwrap();
        assert_eq!(keys(&d, true), "\x1b[B\r");
        assert_eq!(keys(&d, false), "\r");
        let d = dialog("Trust this folder?\n/tmp/project\n1. Yes, I trust this folder\n❯ 2. No, exit").unwrap();
        assert_eq!(keys(&d, true), "\x1b[A\r");
        assert_eq!(keys(&d, false), "\r");
    }
}

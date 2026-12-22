//! Claude Code confirmations stay in Chat; answers are checked against the live dialog.
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Clone, Serialize)]
pub(crate) struct TrustPrompt {
    project: String,
    folder: String,
    id: u64,
    title: String,
    text: String,
    options: Vec<String>,
    #[serde(skip)]
    binding: Option<crate::chat::ChatBinding>,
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
struct Dialog { folder: String, selected: usize, yes: usize, title: String, text: String, options: Vec<String> }

fn dialog(screen: &str) -> Option<Dialog> {
    let rows: Vec<_> = screen.lines().map(str::trim).filter(|s| !s.is_empty()).collect();
    let title = rows.iter().rposition(|s| matches!(*s, "Trust this folder?" | "Switch model?"))?;
    let model = rows[title] == "Switch model?";
    let tail = &rows[title + 1..];
    let folder = if model { String::new() } else { tail.iter().find(|s| s.starts_with('/'))?.to_string() };
    let mut detail = Vec::new();
    let mut choices = Vec::new();
    let mut selected = None;
    for row in tail {
        let cursor = row.starts_with('❯') || row.starts_with('›') || row.starts_with('>');
        let label = row.trim_start_matches(['❯', '›', '>']).trim();
        let label = label.strip_prefix("1. ").or_else(|| label.strip_prefix("2. ")).unwrap_or(label);
        let numbered = row.trim_start_matches(['❯', '›', '>']).trim() != label;
        if (!model && (label == "No, exit" || label == "Yes, I trust this folder"))
            || (model && (numbered || matches!(label, "Switch" | "Cancel"))) {
            if cursor { if selected.replace(choices.len()).is_some() { return None; } }
            choices.push(label);
        } else if !choices.is_empty() && !label.to_ascii_lowercase().contains("enter to confirm")
            && !label.to_ascii_lowercase().contains("esc to cancel") {
            return None;
        } else if choices.is_empty() { detail.push(*row); }
    }
    if choices.len() != 2 || choices[0] == choices[1] { return None; }
    let yes = if model { 0 } else { choices.iter().position(|s| *s == "Yes, I trust this folder")? };
    Some(Dialog { folder, selected: selected?, yes, title: rows[title].into(), text: detail.join("\n"),
        options: choices.into_iter().map(str::to_owned).collect() })
}

fn keys(d: &Dialog, trust: bool) -> String {
    let target = if trust { d.yes } else { 1 - d.yes };
    choice_keys(d, target)
}

fn choice_keys(d: &Dialog, target: usize) -> String {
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
pub(crate) async fn startup_trust_answer(project: String, id: u64, trust: Option<bool>, choice: Option<usize>) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let mut pending = crate::lock_or_recover(prompts());
        let p = pending.get_mut(&project).filter(|p| p.id == id && p.answer.is_none())
            .ok_or("The Claude Code question has changed. Wait for the current question.")?;
        if p.binding.as_ref().is_some_and(|b| !b.current()) { return Err("Chat session changed.".into()); }
        let current = dialog(&crate::panes::visible_screen_checked(&p.pane)?)
            .filter(|d| d.folder == p.folder && d.title == p.title && d.text == p.text && d.options == p.options)
            .ok_or("The Claude Code dialog is no longer visible or has changed.")?;
        if !matches!(crate::herdr::pane_scroll(&p.pane, None), Ok(s) if s.offset_from_bottom == 0) {
            return Err("Return the terminal to its live screen before answering.".into());
        }
        let (data, accepted) = if p.binding.is_some() {
            let index = choice.filter(|i| *i < current.options.len()).ok_or("Choose an offered option.")?;
            (choice_keys(&current, index), model_choice_accepted(&current.options[index])?)
        } else {
            let trust = trust.ok_or("Choose whether to trust this folder.")?;
            (keys(&current, trust), trust)
        };
        if p.binding.as_ref().is_some_and(|b| !b.current()) { return Err("Chat session changed.".into()); }
        crate::herdr::send_text(&p.pane, &data)?;
        p.answer = Some(accepted);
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

struct ReadTrace<'a> { project: &'a str, pane: &'a str, reads: usize, last: String }
impl ReadTrace<'_> {
    fn record(&mut self, screen: &Result<String, String>) {
        self.reads += 1;
        self.last = match screen {
            Ok(text) => format!("bytes={} first={:?}", text.len(),
                crate::panes::bound_text(text.lines().next().unwrap_or("")).chars().take(160).collect::<String>()),
            Err(error) => format!("error={:?}", crate::panes::bound_text(error)),
        };
        if self.reads == 1 { self.write("first"); }
    }
    fn write(&self, which: &str) {
        crate::changes::trace(format!("wake: {} trust read {which} pane={} reads={} {}",
            self.project, self.pane, self.reads, self.last));
    }
}
impl Drop for ReadTrace<'_> {
    fn drop(&mut self) { self.write("last"); }
}

pub(crate) async fn wait(app: &tauri::AppHandle, project: &str, pane: &str) -> Result<(), String> {
    let _pending = Pending { app, project };
    let mut trace = ReadTrace { project, pane, reads: 0, last: "no read completed".into() };
    let mut deadline = Instant::now() + Duration::from_secs(90);
    let mut offered = false;
    loop {
        let target = pane.to_owned();
        let (screen, status) = tokio::task::spawn_blocking(move || (
            crate::panes::visible_screen_checked(&target), crate::herdr::agent_status(&target),
        )).await.map_err(|e| e.to_string())?;
        trace.record(&screen);
        let screen = screen?;
        let answer = crate::lock_or_recover(prompts()).get(project).and_then(|p| p.answer);
        if answer == Some(false) { return Err("Folder not trusted. Orchestrator start cancelled.".into()); }
        if let Some(d) = dialog(&screen).filter(|d| d.title == "Trust this folder?") {
            if offered && crate::lock_or_recover(prompts()).get(project).is_some_and(|p| p.folder != d.folder) {
                return Err("The folder trust question changed. Start again to review it.".into());
            }
            if !offered {
                static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
                let p = TrustPrompt { project: project.into(), folder: d.folder, pane: pane.into(),
                    id: NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed), answer: None,
                    title: d.title, text: d.text, options: d.options, binding: None };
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

fn model_choice_accepted(label: &str) -> Result<bool, String> {
    let label = label.to_ascii_lowercase();
    if label == "switch" || label == "yes" || label.starts_with("yes, ") { return Ok(true); }
    if label == "cancel" || label == "no" || label.starts_with("no, ") { return Ok(false); }
    Err("This model choice is not recognized. Nothing was sent.".into())
}

fn model_dialog_closed(screen: &str, status: Option<&str>, offered: bool) -> bool {
    !screen.trim().is_empty()
        && dialog(screen).is_none()
        && (offered || (status == Some("idle") && !screen.contains("Switch model?")))
}

// The model command stays pending until the native dialog closes. Polling never sends a choice.
pub(crate) async fn wait_model(app: &tauri::AppHandle, binding: &crate::chat::ChatBinding) -> Result<(), String> {
    let project = binding.project.as_str();
    if crate::lock_or_recover(prompts()).contains_key(project) {
        return Err("Answer the current Claude Code question first.".into());
    }
    let _pending = Pending { app, project };
    let deadline = Instant::now() + Duration::from_secs(300);
    let mut offered = false;
    let mut idle_reads = 0;
    loop {
        let bound = binding.clone();
        let (screen, status) = tokio::task::spawn_blocking(move || {
            if !bound.current() { return Err("Chat session changed.".to_string()); }
            Ok((crate::panes::visible_screen_checked(&bound.pane)?, crate::herdr::agent_status(&bound.pane)))
        }).await.map_err(|e| e.to_string())??;
        let answer = crate::lock_or_recover(prompts()).get(project).and_then(|p| p.answer);
        if let Some(d) = dialog(&screen).filter(|d| d.title == "Switch model?") {
            idle_reads = 0;
            if !offered {
                static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1 << 32);
                let p = TrustPrompt { project: project.into(), folder: String::new(), pane: binding.pane.clone(),
                    id: NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed), answer: None,
                    title: d.title, text: d.text, options: d.options, binding: Some(binding.clone()) };
                crate::lock_or_recover(prompts()).insert(project.into(), p.clone());
                emit(app, project, Some(p));
                offered = true;
            } else if crate::lock_or_recover(prompts()).get(project)
                .is_some_and(|p| p.text != d.text || p.options != d.options) {
                return Err("The model question changed. Choose the model again.".into());
            }
        } else if model_dialog_closed(&screen, status.as_deref(), offered) {
            idle_reads += 1;
            if idle_reads >= 4 {
                return if !offered || answer == Some(true) { Ok(()) }
                    else { Err("Model switch cancelled.".into()) };
            }
        } else { idle_reads = 0; }
        if Instant::now() >= deadline { return Err("Model switch has not completed. Choose the model again when ready.".into()); }
        tokio::time::sleep(Duration::from_millis(500)).await;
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
    const MODEL: &str = "Earlier transcript text\n/model opus\nSwitch model?\nYour next response will be slower and use more tokens\n❯ 1. Switch\n  2. Cancel\nEnter to confirm · Esc to cancel";
    #[test]
    fn model_question_excludes_transcript_and_retains_real_choices() {
        let d = dialog(MODEL).unwrap();
        assert_eq!(d.title, "Switch model?");
        assert_eq!(d.text, "Your next response will be slower and use more tokens");
        assert_eq!(d.options, ["Switch", "Cancel"]);
        assert_eq!(choice_keys(&d, 0), "\r");
        assert_eq!(choice_keys(&d, 1), "\x1b[B\r");
        let d = dialog(&MODEL.replace("❯ 1. Switch", "1. Switch").replace("2. Cancel", "❯ 2. Cancel")).unwrap();
        assert_eq!(choice_keys(&d, 0), "\x1b[A\r");
        assert_eq!(choice_keys(&d, 1), "\r");
    }
    #[test]
    fn model_question_must_be_active_and_unambiguous() {
        assert!(dialog(&format!("{MODEL}\nReady for your prompt")).is_none());
        assert!(dialog(&MODEL.replace('❯', " ")).is_none());
        assert!(dialog(&MODEL.replace("2. Cancel", "❯ 2. Cancel")).is_none());
        assert!(dialog(&MODEL.replace("2. Cancel", "2. Switch")).is_none());
        assert!(dialog(&MODEL.replace("Switch model?", "Allow Bash?")).is_none());
        let d = dialog("Switch model?\n❯ Switch\nCancel\nEnter to confirm · Esc to cancel").unwrap();
        assert_eq!(d.options, ["Switch", "Cancel"]);
    }
    #[test]
    fn model_cancel_is_not_reported_as_a_successful_switch() {
        assert_eq!(model_choice_accepted("Switch"), Ok(true));
        assert_eq!(model_choice_accepted("Yes, switch"), Ok(true));
        assert_eq!(model_choice_accepted("Cancel"), Ok(false));
        assert_eq!(model_choice_accepted("No, keep current model"), Ok(false));
        assert!(model_choice_accepted("Something else").is_err());
    }

    #[test]
    fn answered_dialog_closes_without_waiting_for_idle_or_erased_scrollback() {
        for status in [Some("blocked"), Some("working"), Some("idle"), None] {
            assert!(model_dialog_closed("Ready for your prompt", status, true));
            assert!(model_dialog_closed(&format!("{MODEL}\nReady for your prompt"), status, true));
            assert!(!model_dialog_closed(MODEL, status, true));
            assert!(!model_dialog_closed("", status, true));
        }
        assert!(!model_dialog_closed("Ready", Some("working"), false));
        assert!(model_dialog_closed("Ready", Some("idle"), false));
    }

}

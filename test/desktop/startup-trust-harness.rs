#![allow(dead_code)]
use std::sync::{Mutex, MutexGuard};
use serde_json::Value;
static EVENTS: Mutex<Vec<(String, Value)>> = Mutex::new(Vec::new());
static TRACE: Mutex<Vec<String>> = Mutex::new(Vec::new());
static SENT: Mutex<Vec<String>> = Mutex::new(Vec::new());
fn lock_or_recover<T>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap() }
fn terminal_path() -> String { std::env::var("DRILL_BIN").unwrap() }
mod identity_env {
    pub fn command(name: &str) -> std::process::Command { std::process::Command::new(name) }
}
mod tauri {
    #[derive(Clone)]
    pub struct AppHandle;
    pub trait Emitter {
        fn emit(&self, name: &str, data: impl serde::Serialize) -> Result<(), String>;
    }
    impl Emitter for AppHandle {
        fn emit(&self, name: &str, data: impl serde::Serialize) -> Result<(), String> {
            crate::EVENTS.lock().unwrap().push((name.into(), serde_json::to_value(data).unwrap()));
            Ok(())
        }
    }
}
mod changes { pub fn trace(line: String) { crate::TRACE.lock().unwrap().push(line); } }
mod chat {
    #[derive(Clone)]
    pub struct ChatBinding { pub project: String, pub pane: String }
    impl ChatBinding { pub fn current(&self) -> bool { true } }
}
mod panes {
    use crate::{identity_env, terminal_path};
    pub fn bound_text(text: &str) -> String { text.trim().chars().take(2000).collect() }
    // PANES_SOURCE
}
mod herdr {
    pub struct Scroll { pub offset_from_bottom: usize }
    pub fn pane_scroll(_: &str, _: Option<usize>) -> Result<Scroll, String> { Ok(Scroll { offset_from_bottom: 0 }) }
    pub fn agent_status(_: &str) -> Option<String> { Some("idle".into()) }
    pub fn send_text(pane: &str, text: &str) -> Result<(), String> {
        assert_eq!(pane, "w42:p1");
        crate::SENT.lock().unwrap().push(text.into());
        std::fs::write(std::env::var("DRILL_SCREEN").unwrap(), "Ready for your prompt\n").unwrap();
        Ok(())
    }
}
mod startup_trust {
    // TRUST_SOURCE
}
mod genesis {
    use crate::tauri;
    pub enum KickoffPhase { WaitingIdle, Landed }
    pub struct KickoffReport { pub outcome: Result<(), String>, pub attempts: usize, pub elapsed_secs: u64 }
    pub fn emit_wake_progress(_: &tauri::AppHandle, project: &str, phase: &str, detail: Option<String>) {
        crate::EVENTS.lock().unwrap().push((phase.into(), serde_json::json!({"project": project, "detail": detail})));
    }
    async fn kickoff_after_reopen(_: &str, kickoff: String, _: impl Fn(KickoffPhase, Option<String>)) -> KickoffReport {
        crate::SENT.lock().unwrap().push(kickoff);
        KickoffReport { outcome: Ok(()), attempts: 1, elapsed_secs: 0 }
    }
    // GENESIS_SOURCE
    pub async fn start(pane: &str) -> KickoffReport {
        kickoff_with_trust(&tauri::AppHandle, "new-project", pane, "kickoff".into(), |_, _| {}).await
    }
}
#[cfg(test)]
mod regression {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Duration;
    const SCREEN: &str = "Trust this folder?\n/home/example/new-project\n❯ 1. No, exit\n  2. Yes, I trust this folder\nEnter to confirm · Esc to cancel\n";
    async fn question() -> Value {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let prompt = EVENTS.lock().unwrap().iter().rev()
                    .find(|(name, value)| name == "startup-trust" && value["prompt"].is_object())
                    .map(|(_, value)| value["prompt"].clone());
                if let Some(prompt) = prompt { return prompt; }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("trust question must reach Chat promptly")
    }
    #[tokio::test]
    async fn genesis_wait_reads_the_recorded_pane_and_never_sends_on_read_failure() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fake-herdr");
        std::fs::create_dir_all(&dir).unwrap();
        let binary = dir.join("herdr");
        let screen = dir.join("screen");
        let args = dir.join("args");
        std::env::set_var("DRILL_BIN", &dir);
        std::env::set_var("DRILL_SCREEN", &screen);
        std::env::set_var("DRILL_ARGS", &args);
        let rows = "new-project\torch\tw42\tw42:p1\nother\torch\tw9\tw9:p2\n";
        let pane = panes::orch_pane_from_rows(rows, "new-project").unwrap();
        assert_eq!(pane, "w42:p1");
        std::fs::write(&binary, "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$DRILL_ARGS\"\necho 'pane not found' >&2\nexit 7\n").unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        let report = tokio::time::timeout(Duration::from_secs(2), genesis::start(&pane)).await
            .expect("failed reads must return an error, not wait for startup timeout");
        let error = report.outcome.unwrap_err();
        assert!(error.contains("w42:p1") && error.contains("pane not found") && error.contains('7'), "{error}");
        assert_eq!(report.attempts, 0);
        assert!(SENT.lock().unwrap().is_empty());
        assert_eq!(std::fs::read_to_string(&args).unwrap(), "pane\nread\nw42:p1\n--source\nvisible\n--format\ntext\n");
        assert!(TRACE.lock().unwrap().iter().any(|line| line.contains("read first pane=w42:p1") && line.contains("error=")));
        assert!(TRACE.lock().unwrap().iter().any(|line| line.contains("read last pane=w42:p1") && line.contains("error=")));
        std::fs::remove_file(&binary).unwrap();
        let report = genesis::start(&pane).await;
        assert!(report.outcome.unwrap_err().contains("herdr could not start"));
        assert_eq!(report.attempts, 0);
        std::fs::write(&binary, "#!/bin/sh\n/bin/cat \"$DRILL_SCREEN\"\n").unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::write(&screen, SCREEN).unwrap();
        EVENTS.lock().unwrap().clear();
        TRACE.lock().unwrap().clear();
        let started = tokio::spawn(async move { genesis::start(&pane).await });
        let prompt = question().await;
        assert_eq!(prompt["folder"], "/home/example/new-project");
        assert!(SENT.lock().unwrap().is_empty(), "idle status must not bypass trust");
        std::fs::remove_file(&binary).unwrap();
        let answer = startup_trust::startup_trust_answer("new-project".into(), prompt["id"].as_u64().unwrap(), Some(true), None).await;
        assert!(answer.unwrap_err().contains("herdr could not start"));
        assert!(SENT.lock().unwrap().is_empty());
        std::fs::write(&binary, "#!/bin/sh\n/bin/cat \"$DRILL_SCREEN\"\n").unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        startup_trust::startup_trust_answer("new-project".into(), prompt["id"].as_u64().unwrap(), Some(true), None).await.unwrap();
        let report = tokio::time::timeout(Duration::from_secs(3), started).await.unwrap().unwrap();
        assert!(report.outcome.is_ok());
        assert_eq!(*SENT.lock().unwrap(), ["\x1b[B\r", "kickoff"]);
        assert!(startup_trust::startup_trust_prompt("new-project".into()).is_none());
        let traces = TRACE.lock().unwrap();
        assert_eq!(traces.len(), 2);
        assert!(traces[0].contains("first=\"Trust this folder?\""));
        assert!(traces[1].contains("first=\"Ready for your prompt\""));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

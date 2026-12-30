#![allow(dead_code)]
use std::sync::{Mutex, MutexGuard};
use serde_json::Value;
static EVENTS: Mutex<Vec<(String, Value)>> = Mutex::new(Vec::new());
static TRACE: Mutex<Vec<String>> = Mutex::new(Vec::new());
static STATUS: Mutex<Option<String>> = Mutex::new(None);
static SENT: Mutex<Vec<String>> = Mutex::new(Vec::new());
fn lock_or_recover<T>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap() }
fn terminal_path() -> String { std::env::var("DRILL_BIN").unwrap() }
mod identity_env {
    pub fn async_command(name: &str) -> tokio::process::Command { tokio::process::Command::new(name) }
    pub fn command(name: &str) -> std::process::Command { std::process::Command::new(name) }
}
mod tauri {
    pub mod async_runtime { pub use tokio::spawn; }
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
mod identity {
    pub fn folder_of_projects(_: &std::path::Path) -> bool { false }
    pub fn nested_projects(_: &std::path::Path) -> Vec<std::path::PathBuf> { vec![] }
}
mod trantor_cli {
    pub fn async_command() -> tokio::process::Command {
        tokio::process::Command::new(std::path::Path::new(&crate::terminal_path()).join("trantor"))
    }
}
mod genesis_folder {
    pub fn progress(_: &crate::tauri::AppHandle, _: &str, _: &str, _: &str, _: Option<String>) {}
}
mod changes { pub fn trace(line: String) { crate::TRACE.lock().unwrap().push(line); } }
mod chat {
    #[derive(Clone)]
    pub struct ChatBinding { pub project: String, pub pane: String, pub session_id: String, pub seat: String, pub agent: String }
    impl ChatBinding { pub fn current(&self) -> bool { true } }
}
mod watchers {
    pub fn live_chat_binding(_: u64) -> Result<crate::chat::ChatBinding, String> { Err("no chat in this drill".into()) }
}
mod slow_work { pub fn begin(_: &str) {} }
mod pane_access {
    // PANE_ACCESS_SOURCE
}
mod bounded {
    // BOUNDED_SOURCE
}
mod asks {
    // ASKS_SOURCE
}
mod panes {
    use crate::{bounded::Bounded, identity_env, terminal_path};
    fn redact(text: &str) -> String { text.into() }
    pub fn bound_text(text: &str) -> String { text.trim().chars().take(2000).collect() }
    // PANES_SOURCE
}
mod herdr {
    pub struct Scroll { pub offset_from_bottom: usize }
    pub fn pane_scroll(_: &str, _: Option<usize>) -> Result<Scroll, String> { Ok(Scroll { offset_from_bottom: 0 }) }
    pub fn agent_status(_: &str) -> Option<String> { crate::STATUS.lock().unwrap().clone() }
    pub fn send_text(pane: &str, text: &str) -> Result<(), String> {
        assert_eq!(pane, "w42:p1");
        crate::SENT.lock().unwrap().push(text.into());
        *crate::STATUS.lock().unwrap() = Some("idle".into());
        std::fs::write(std::env::var("DRILL_SCREEN").unwrap(), "Ready for your prompt\n").unwrap();
        Ok(())
    }
}
mod startup_trust {
    // TRUST_SOURCE
}
mod genesis {
    use crate::{tauri, terminal_path};
    use crate::panes::orch_pane_from_rows;
    use std::path::{Path, PathBuf};
    fn desktop_bus_dir() -> PathBuf { PathBuf::from(terminal_path()) }
    fn project_dir(_: &str) -> Option<PathBuf> { Some(desktop_bus_dir()) }
    fn valid_project_name(_: &str) -> bool { true }
    fn container_wake_refusal(_: &str, _: &Path, _: &[PathBuf]) -> String { "container".into() }
    struct WakeChainGuard;
    impl WakeChainGuard { fn begin(_: tauri::AppHandle, _: &str) -> Self { Self } }
    mod wake_phase { pub const OPENED: &str = "opened"; }
    impl KickoffPhase {
        fn as_str(&self) -> &str { match self { Self::WaitingIdle => "waiting_idle", Self::Landed => "kickoff_landed" } }
    }
    fn wake_trace(project: &str, text: &str) { crate::changes::trace(format!("{project}: {text}")); }
    fn project_wake_reopen_args(project: &str) -> [&str; 2] { ["open", project] }
    fn capture_kickoff(id: u64) -> String { format!("capture {id}") }
    fn reopened_label(pane: &str) -> String { format!("opened {pane}") }
    fn kickoff_outcome_label(_: &()) -> &str { "delivered" }
    async fn cli_decided_kickoff(_: &str, _: &Path, fallback: String) -> String { fallback }
    async fn run_command_output(mut command: tokio::process::Command, label: &str) -> Result<(String, String), String> {
        let output = command.output().await.map_err(|error| error.to_string())?;
        if !output.status.success() { return Err(format!("{label}: {}", String::from_utf8_lossy(&output.stderr))); }
        Ok((String::from_utf8(output.stdout).unwrap(), String::from_utf8(output.stderr).unwrap()))
    }
    pub async fn wake(capture: Option<u64>) -> Result<String, String> {
        project_wake_run(tauri::AppHandle, "new-project".into(), "kickoff".into(), capture, None).await
    }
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
        *STATUS.lock().unwrap() = Some("idle".into());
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
    #[tokio::test]
    async fn wake_retry_preserves_trust_without_an_agent_and_fresh_start_also_waits() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("wake-herdr");
        if dir.exists() { std::fs::remove_dir_all(&dir).unwrap(); }
        std::fs::create_dir_all(&dir).unwrap();
        std::env::set_var("DRILL_BIN", &dir);
        std::env::set_var("DRILL_SCREEN", dir.join("screen"));
        std::fs::write(dir.join("panes"), serde_json::json!({"result": {"panes": [
            {"pane_id": "w42:p1", "cwd": dir.to_str().unwrap()}
        ]}}).to_string()).unwrap();
        let herdr = r#"#!/bin/sh
case "$1 $2" in
  'pane list') /bin/cat "$DRILL_BIN/panes" ;;
  'pane process-info') echo '{"result":{"process_info":{"foreground_processes":[{"name":"claude"}]}}}' ;;
  'agent list') echo '{"result":{"agents":[]}}' ;;
  'pane read') /bin/cat "$DRILL_SCREEN" ;;
  *) echo 'unexpected fake herdr command' >&2; exit 9 ;;
esac
"#;
        std::fs::write(dir.join("herdr"), herdr).unwrap();
        std::fs::set_permissions(dir.join("herdr"), std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::write(dir.join("trantor"), r#"#!/bin/sh
echo open >> "$DRILL_BIN/opened"
printf 'new-project\torch\t__orch__\tw42:p1\n' > "$DRILL_BIN/crew-windows.txt"
"#).unwrap();
        std::fs::set_permissions(dir.join("trantor"), std::fs::Permissions::from_mode(0o700)).unwrap();
        for (tracked, capture) in [(true, None), (true, Some(18)), (false, None)] {
            *STATUS.lock().unwrap() = None;
            EVENTS.lock().unwrap().clear();
            SENT.lock().unwrap().clear();
            std::fs::write(dir.join("screen"), SCREEN).unwrap();
            std::fs::write(dir.join("crew-windows.txt"), if tracked {
                "new-project\torch\t__orch__\tw42:p1\n"
            } else { "" }).unwrap();
            let started = tokio::spawn(async move { genesis::wake(capture).await });
            let prompt = question().await;
            assert_eq!(dir.join("opened").exists(), !tracked,
                "a retry must not reopen a pane showing trust merely because agent detection is empty");
            assert!(SENT.lock().unwrap().is_empty(), "no kickoff before trust answer");
            assert_eq!(prompt["title"], "Trust this folder?");
            startup_trust::startup_trust_answer("new-project".into(), prompt["id"].as_u64().unwrap(), Some(true), None).await.unwrap();
            assert!(tokio::time::timeout(Duration::from_secs(3), started).await.unwrap().unwrap().is_ok());
            tokio::time::timeout(Duration::from_secs(3), async {
                while SENT.lock().unwrap().len() < 2 { tokio::time::sleep(Duration::from_millis(10)).await; }
            }).await.unwrap();
            let expected = if capture.is_some() { "capture 18" } else { "kickoff" };
            assert_eq!(*SENT.lock().unwrap(), ["\x1b[B\r", expected]);
            assert!(startup_trust::startup_trust_prompt("new-project".into()).is_none());
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

}

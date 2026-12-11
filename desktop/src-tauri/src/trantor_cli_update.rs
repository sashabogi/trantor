//! The local CLI/plugin upgrade is one explicit click, with fixed argv and a re-probe.
use std::{future::Future, process::Stdio, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt};
use crate::{hub::{cli_compatibility, TrantorCliCompatibility}, trantor_cli};

const TIMEOUT: Duration = Duration::from_secs(180);
const CAP: usize = 8 * 1024;
static UPDATE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(serde::Serialize)]
pub(crate) struct UpdateResult {
    ok: bool,
    output: String,
    compatibility: TrantorCliCompatibility,
}

fn steps() -> Vec<Vec<String>> {
    vec![
        vec!["npm".into(), "i".into(), "-g".into(), format!("trantor@{}", trantor_cli::MIN_VERSION)],
        ["claude", "plugin", "marketplace", "update", "trantor"].map(str::to_string).to_vec(),
        ["claude", "plugin", "update", "trantor@trantor"].map(str::to_string).to_vec(),
    ]
}

// Drain both pipes continuously but retain only a bounded diagnostic tail.
async fn tail(mut reader: impl AsyncRead + Unpin) -> Result<String, String> {
    let mut kept = Vec::new();
    let mut buffer = [0; 4096];
    loop {
        let n = reader.read(&mut buffer).await.map_err(|e| e.to_string())?;
        if n == 0 { break; }
        kept.extend_from_slice(&buffer[..n]);
        if kept.len() > CAP { kept.drain(..kept.len() - CAP); }
    }
    Ok(String::from_utf8_lossy(&kept).into_owned())
}

async fn run(argv: Vec<String>) -> Result<(), String> {
    run_with_timeout(argv, TIMEOUT).await
}

async fn run_with_timeout(argv: Vec<String>, timeout: Duration) -> Result<(), String> {
    let label = argv.join(" ");
    let mut child = crate::identity_env::async_command(&argv[0])
        .args(&argv[1..]).env("PATH", crate::terminal_path())
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .kill_on_drop(true).spawn().map_err(|e| format!("{label}: {e}"))?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let result = tokio::time::timeout(timeout, async {
        let (status, out, err) = tokio::join!(child.wait(), tail(stdout), tail(stderr));
        let status = status.map_err(|e| e.to_string())?;
        if status.success() { Ok(()) } else {
            Err(format!("{status}\n{}\n{}", out?, err?))
        }
    }).await;
    match result {
        Ok(result) => result.map_err(|e| format!("{label}: {e}")),
        Err(_) => {
            let _ = child.kill().await;
            Err(format!("{label}: timed out after {} seconds and was stopped", timeout.as_secs()))
        }
    }
}

async fn update_with<P, F, R, G>(probe: P, runner: R) -> UpdateResult
where P: Fn() -> F, F: Future<Output = Option<String>>,
      R: Fn(Vec<String>) -> G, G: Future<Output = Result<(), String>>,
{
    let mut failure = None;
    for argv in steps() {
        if let Err(error) = runner(argv).await { failure = Some(error); break; }
    }
    // Even partial failures can have changed the installed CLI; always probe the selected source.
    let installed = probe().await;
    let compatibility = cli_compatibility(installed.as_deref());
    let ok = failure.is_none() && compatibility.compatible;
    let output = failure.unwrap_or_else(|| compatibility.reason.clone().unwrap_or_else(||
        "CLI and Trantor plugin updated. Compatibility check passed.".into()));
    UpdateResult { ok, output, compatibility }
}

#[tauri::command]
pub(crate) async fn trantor_cli_update() -> Result<UpdateResult, String> {
    let _guard = UPDATE_LOCK.try_lock().map_err(|_| "A CLI update is already running")?;
    // npm cannot repair the checkout selected by the development override.
    if std::env::var_os("TRANTOR_ROOT").is_some() {
        return Err("TRANTOR_ROOT selects a development checkout. Update that checkout or unset TRANTOR_ROOT to use the installed CLI.".into());
    }
    Ok(update_with(trantor_cli::version, run).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[tokio::test]
    async fn update_installs_the_pinned_release_then_marketplace_then_plugin_and_reprobes() {
        let events = RefCell::new(Vec::new());
        let result = update_with(|| {
            events.borrow_mut().push(vec!["probe".into()]);
            std::future::ready(Some(trantor_cli::MIN_VERSION.into()))
        }, |argv| { events.borrow_mut().push(argv); std::future::ready(Ok(())) }).await;
        let expected = vec![
            vec!["npm", "i", "-g", &format!("trantor@{}", trantor_cli::MIN_VERSION)].into_iter().map(str::to_string).collect::<Vec<_>>(),
            vec!["claude", "plugin", "marketplace", "update", "trantor"].into_iter().map(str::to_string).collect(),
            vec!["claude", "plugin", "update", "trantor@trantor"].into_iter().map(str::to_string).collect(),
            vec!["probe".into()],
        ];
        assert_eq!(*events.borrow(), expected);
        assert!(result.ok && result.compatibility.compatible);
    }

    #[tokio::test]
    async fn each_failed_step_stops_the_chain_and_still_reprobes() {
        for fail_at in 0..3 {
            let calls = std::cell::Cell::new(0);
            let result = update_with(|| std::future::ready(Some(trantor_cli::MIN_VERSION.into())), |_| {
                let index = calls.get(); calls.set(index + 1);
                std::future::ready(if index == fail_at { Err("fixture failure".into()) } else { Ok(()) })
            }).await;
            assert_eq!(calls.get(), fail_at + 1);
            assert!(!result.ok);
            assert!(result.compatibility.compatible);
            assert_eq!(result.output, "fixture failure");
        }
    }

    #[tokio::test]
    async fn successful_processes_cannot_hide_a_stale_or_missing_cli() {
        for version in [Some("0.18.47".to_string()), None] {
            let result = update_with(|| std::future::ready(version.clone()), |_| std::future::ready(Ok(()))).await;
            assert!(!result.ok);
            assert!(!result.compatibility.compatible);
        }
    }

    #[tokio::test]
    async fn real_runner_reports_nonzero_spawn_failure_and_timeout() {
        assert!(run(vec!["/usr/bin/true".into()]).await.is_ok());
        assert!(run(vec!["/usr/bin/false".into()]).await.unwrap_err().contains("exit status"));
        assert!(run(vec!["/nonexistent/trantor-fixture".into()]).await.is_err());
        let error = run_with_timeout(vec!["/bin/sleep".into(), "10".into()], Duration::from_millis(20)).await.unwrap_err();
        assert!(error.contains("timed out"));
    }

    #[tokio::test]
    async fn output_capture_is_bounded_and_keeps_the_tail() {
        let raw = format!("{}diagnosis", "x".repeat(CAP * 3));
        let captured = tail(raw.as_bytes()).await.unwrap();
        assert_eq!(captured.len(), CAP);
        assert!(captured.ends_with("diagnosis"));
    }
}

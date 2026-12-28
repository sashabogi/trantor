use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use super::{
    desktop_bus_dir, kickoff_after_reopen, kickoff_outcome_label, orch_pane_from_rows,
    pane_process_info_readable, project_dir, run_command_output, terminal_path, KickoffPhase,
    KickoffReport,
};

/// The wake chain's progress event (#6201) — the mirror of lib.rs's handoff-progress (#6081).
/// The wake used to go quiet for the whole idle gate (88s on example-project-a this morning) while the
/// session's own startup made the chat header read "working", so the operator read a woken
/// session as idle with nothing to do. project_wake now says where the chain is, every step.
const WAKE_PROGRESS_EVENT: &str = "wake-progress";

#[derive(Serialize, Clone)]
struct WakeProgress {
    project: String,
    phase: String,
    detail: Option<String>,
}

/// The phases wake-progress carries. The ladder's KickoffPhase supplies waiting for idle,
/// kickoff sent, and kickoff landed (detail names the outcome); this module adds the two ends:
/// opened (the pane is known and live) and ended (the wake gave up before any chain ran — busy
/// pane, no checkout — the frontend's cue to clear its pending label).
mod wake_phase {
    pub(super) const OPENED: &str = "opened";
    pub(super) const ENDED: &str = "ended";
}

pub(crate) fn emit_wake_progress(app: &tauri::AppHandle, project: &str, phase: &str, detail: Option<String>) {
    use tauri::Emitter;
    let _ = app.emit(
        WAKE_PROGRESS_EVENT,
        WakeProgress {
            project: project.to_string(),
            phase: phase.to_string(),
            detail,
        },
    );
}

/// Which projects have a wake in flight right now (#6201) — the mount-time truth for the sidebar
/// row and the chat header, the mirror of lib.rs's HandoffChains. Queried on mount as well — an
/// event alone would race a window opened mid-wake.
#[derive(Default)]
pub(crate) struct WakeChains(pub(crate) Mutex<Vec<String>>);

/// The projects whose wake chain is in flight right now (#6201).
#[tauri::command]
pub(crate) fn wake_in_progress(chains: tauri::State<'_, WakeChains>) -> Vec<String> {
    crate::lock_or_recover(&chains.0).clone()
}

/// Marks a project's wake from the first step to the last (#6201). Drop runs on EVERY exit
/// path — the early error returns included — so a refused wake cannot strand a pending label
/// in the row or the header, and it says "ended" on the way out.
struct WakeChainGuard {
    app: tauri::AppHandle,
    project: String,
}

impl WakeChainGuard {
    fn begin(app: tauri::AppHandle, project: &str) -> Self {
        use tauri::Manager;
        {
            let chains = app.state::<WakeChains>();
            let mut v = crate::lock_or_recover(&chains.0);
            if !v.iter().any(|p| p == project) {
                v.push(project.to_string());
            }
        }
        Self {
            app,
            project: project.to_string(),
        }
    }
}

impl Drop for WakeChainGuard {
    fn drop(&mut self) {
        use tauri::Manager;
        {
            let chains = self.app.state::<WakeChains>();
            crate::lock_or_recover(&chains.0).retain(|p| p != &self.project);
        }
        emit_wake_progress(&self.app, &self.project, wake_phase::ENDED, None);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectNewArgs {
    name: String,
    #[serde(default)]
    target: String,
    folder: Option<String>,
    start: Option<String>,
    #[serde(default)]
    leave_out: Vec<String>,
    review_brief: Option<String>,
    source: Option<String>,
    #[serde(default)]
    adopt: bool,
    #[serde(default)]
    brief: String,
    permissions: ProjectPermissions,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum ProjectPermissions {
    Ask,
    Bypass,
}

fn valid_project_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn project_new_cli_args(
    args: &ProjectNewArgs,
    brief_path: Option<&Path>,
) -> Result<Vec<String>, String> {
    if !valid_project_name(&args.name) {
        return Err("project name must start with a letter or number and contain only letters, numbers, ., _, or -".into());
    }
    if let Some(folder) = &args.folder {
        if !Path::new(folder).is_absolute() { return Err("Choose an absolute project folder.".into()); }
        let start = args.start.as_deref().unwrap_or("folder");
        if !matches!(start, "new" | "folder" | "clone") { return Err("Choose a new folder, existing folder or Git address.".into()); }
        let mut cli = vec!["new".into(), args.name.clone(), "--folder".into(), folder.clone(),
            "--json".into(), "--permissions".into(), match args.permissions {
                ProjectPermissions::Ask => "ask", ProjectPermissions::Bypass => "bypass",
            }.into()];
        if start == "clone" {
            let source = args.source.as_deref().filter(|s| !s.trim().is_empty()).ok_or("Enter a Git address.")?;
            cli.extend(["--from".into(), source.into()]);
        }
        for pattern in &args.leave_out { cli.extend(["--leave-out".into(), pattern.clone()]); }
        if let Some(path) = brief_path { cli.extend(["--brief".into(), path.to_string_lossy().into_owned()]); }
        return Ok(cli);
    }
    let target = Path::new(args.target.trim());
    if target.file_name().and_then(|part| part.to_str()) != Some(args.name.as_str()) {
        return Err(format!("target directory must end in /{}", args.name));
    }
    let parent = target
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or_else(|| "target directory needs a parent development root".to_string())?;
    let mut cli = vec![
        "new".into(),
        args.name.clone(),
        "--dir".into(),
        parent.to_string_lossy().to_string(),
        "--json".into(),
        "--permissions".into(),
        match args.permissions {
            ProjectPermissions::Ask => "ask",
            ProjectPermissions::Bypass => "bypass",
        }.into(),
    ];
    if let Some(source) = args
        .source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        cli.extend(["--from".into(), source.into()]);
    }
    if args.adopt {
        cli.push("--adopt".into());
    }
    if let Some(path) = brief_path {
        cli.extend(["--brief".into(), path.to_string_lossy().to_string()]);
    }
    Ok(cli)
}

/// A visible trust question can precede herdr's agent detection; preserve that pane on retry.
enum PaneAgentState {
    Idle,
    Working,
    TrustRequired,
    NoAgent,
}

fn pane_agent_state(raw: &str, pane: &str) -> PaneAgentState {
    serde_json::from_str::<serde_json::Value>(raw)
        .ok()
        .and_then(|value| value.get("result")?.get("agents")?.as_array().cloned())
        .and_then(|agents| {
            agents
                .iter()
                .find(|agent| agent.get("pane_id").and_then(|id| id.as_str()) == Some(pane))
                .and_then(|agent| agent.get("agent_status").and_then(|s| s.as_str()).map(str::to_string))
        })
        .map(|status| match status.as_str() {
            "idle" => PaneAgentState::Idle,
            "working" => PaneAgentState::Working,
            _ => PaneAgentState::NoAgent,
        })
        .unwrap_or(PaneAgentState::NoAgent)
}

fn live_pane_agent_state(agents: &str, process_info: &str, pane: &str) -> PaneAgentState {
    if !pane_process_info_readable(process_info) {
        return PaneAgentState::NoAgent;
    }
    pane_agent_state(agents, pane)
}

fn pane_project_dir(raw: &str, pane: &str, expected: &Path) -> Result<(), String> {
    let value: serde_json::Value = serde_json::from_str(raw)
        .map_err(|error| format!("herdr pane list returned invalid JSON: {error}"))?;
    let panes = value
        .as_array()
        .or_else(|| value.get("panes").and_then(serde_json::Value::as_array))
        .or_else(|| {
            value
                .get("result")
                .and_then(|result| result.get("panes"))
                .and_then(serde_json::Value::as_array)
        });
    let Some(found) = panes.and_then(|panes| {
        panes.iter().find(|row| {
            row.get("pane_id")
                .or_else(|| row.get("id"))
                .and_then(serde_json::Value::as_str)
                == Some(pane)
        })
    }) else {
        // A stale tracked pane is healed by `trantor open`; there is no process to resume.
        return Ok(());
    };
    let actual = found
        .get("cwd")
        .and_then(serde_json::Value::as_str)
        .filter(|cwd| !cwd.trim().is_empty())
        .ok_or_else(|| format!("refused to wake: orchestrator pane {pane} reported no cwd"))?;
    let actual_path = Path::new(actual);
    let matches = match (actual_path.canonicalize(), expected.canonicalize()) {
        (Ok(actual), Ok(expected)) => actual == expected,
        _ => actual_path == expected,
    };
    if matches {
        Ok(())
    } else {
        Err(format!(
            "refused to wake: orchestrator pane {pane} is in {actual}, not {}",
            expected.display()
        ))
    }
}

/// The refusal for a folder of projects (#6842), before any session starts. The row shows the
/// part after the dash, so it opens with the fix: the nested project by name, then the
/// promotion (mv into the dev root) that makes it appear in the list, or starting it in place.
fn container_wake_refusal(project: &str, dir: &Path, nested: &[std::path::PathBuf]) -> String {
    let root = dir.parent().unwrap_or(dir);
    let name = |p: &std::path::PathBuf| p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let head = format!("{project} is a folder of projects, not a project");
    match nested {
        [one] => {
            let target = root.join(name(one));
            let promote = if target.exists() {
                format!("promote it beside {} under a free name", root.display())
            } else {
                format!("promote it: mv {} {}", one.display(), target.display())
            };
            format!("{head} — its project is {}: {promote}, or start it in place: cd {} && claude", name(one), one.display())
        }
        [] => format!("{head} — none of its repos carries a CLAUDE.md; promote the one you mean into {}", root.display()),
        many => format!(
            "{head} — it holds {}: promote the one you mean into {}",
            many.iter().map(name).collect::<Vec<_>>().join(", "),
            root.display()
        ),
    }
}

fn project_wake_reopen_args(project: &str) -> [&str; 2] {
    // An explicit project beats an inherited RELAY_PROJECT inside crew.sh. The CLI's open path
    // resolves `autonomy get harness --project "$PROJ"` and pins the mode itself (#14563): bypass
    // adds --dangerously-skip-permissions, prompt pins --permission-mode default. The app passes
    // neither flag.
    ["open", project]
}

#[tauri::command]
pub(crate) fn project_dev_root() -> String {
    crate::identity::dev_root().to_string_lossy().into_owned()
}

#[tauri::command]
pub(crate) fn genesis_read_brief(path: String) -> Result<String, String> {
    let path = Path::new(path.trim());
    let metadata =
        std::fs::metadata(path).map_err(|e| format!("cannot read dropped brief: {e}"))?;
    if !metadata.is_file() {
        return Err("the dropped brief is not a file".into());
    }
    if metadata.len() > 2 * 1024 * 1024 {
        return Err("the dropped brief is larger than 2 MB".into());
    }
    std::fs::read_to_string(path).map_err(|e| format!("brief must be UTF-8 text: {e}"))
}

#[tauri::command]
pub(crate) async fn project_new(app: tauri::AppHandle, args: ProjectNewArgs) -> Result<String, String> {
    let brief = args.review_brief.as_deref().unwrap_or(&args.brief);
    let brief_path = if brief.is_empty() {
        None
    } else {
        let staging = desktop_bus_dir().join("tmp");
        std::fs::create_dir_all(&staging)
            .map_err(|e| format!("could not create brief staging directory: {e}"))?;
        let path = staging.join(format!(
            "genesis-{}-{}.md",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::write(&path, brief.as_bytes())
            .map_err(|e| format!("could not stage the project brief: {e}"))?;
        Some(path)
    };
    let cli = project_new_cli_args(&args, brief_path.as_deref());
    let result = match cli {
        Ok(cli) => crate::genesis_folder::create(&app, cli).await,
        Err(error) => Err(error),
    };
    if let Some(path) = brief_path {
        let _ = std::fs::remove_file(path);
    }
    let stdout = result?;
    serde_json::from_str::<serde_json::Value>(&stdout)
        .map_err(|e| format!("trantor new returned invalid JSON: {e}"))?;
    Ok(stdout)
}

/// One trace line per wake phase and per error, into app-trace.log (#11640). A Resume click that
/// did nothing used to leave no evidence of which step it died at.
fn wake_trace_line(project: &str, step: &str) -> String {
    format!("wake: {project} {}", crate::succession::trace_summary(step))
}

fn wake_trace(project: &str, step: &str) {
    crate::changes::trace(wake_trace_line(project, step));
}

/// What project_wake answers once `trantor open` has returned and the pane is recorded (#11640):
/// the kickoff ladder runs on in the background and reports through wake-progress, so a slow or
/// failing kickoff is the project row's business and never a failed Resume.
fn reopened_label(pane: &str) -> String {
    format!("project awake in pane {pane} · kickoff running in the background")
}

#[tauri::command]
pub(crate) async fn project_wake(
    app: tauri::AppHandle,
    project: String,
    kickoff: String,
    capture_card: Option<u64>,
    mode: Option<String>,
    files: Option<Vec<String>>,
) -> Result<String, String> {
    let shown = project.trim().to_string();
    wake_trace(&shown, "start");
    let mode = mode.as_deref();
    if !matches!(mode, None | Some("message" | "review" | "wait")) { return Err("Choose message, review or wait.".into()); }
    let kickoff = if mode == Some("message") { crate::genesis_folder::message(kickoff, &files.unwrap_or_default())? } else { kickoff };
    crate::genesis_folder::progress(&app, &shown, "agent", "running", None);
    let result = project_wake_run(app.clone(), project, kickoff, capture_card, mode.map(str::to_string)).await;
    if let Err(error) = &result { crate::genesis_folder::progress(&app, &shown, "agent", "failed", Some(error.clone())); }
    match &result {
        Ok(line) => wake_trace(&shown, &format!("ok: {line}")),
        Err(error) => wake_trace(&shown, &format!("error: {error}")),
    }
    result
}

async fn project_wake_run(
    app: tauri::AppHandle,
    project: String,
    kickoff: String,
    capture_card: Option<u64>,
    mode: Option<String>,
) -> Result<String, String> {
    let project = project.trim().to_string();
    if !valid_project_name(&project) {
        return Err("project is required and must be a project name, not a path".into());
    }
    if kickoff.trim().is_empty() && mode.is_none() {
        return Err("kickoff prompt is required".into());
    }
    let dir = project_dir(&project).ok_or_else(|| format!("no local checkout for {project}"))?;
    if crate::identity::folder_of_projects(&dir) {
        return Err(container_wake_refusal(&project, &dir, &crate::identity::nested_projects(&dir)));
    }
    // Mark the chain for the whole wake (#6201): the row and the chat header read the mark on
    // mount and the wake-progress events keep it current, so the idle gate never reads as
    // "idle, nothing to do". Drop unmarks on every exit path, errors included.
    let _wake = WakeChainGuard::begin(app.clone(), &project);
    // The ladder's phases go to the frontend verbatim (#6201).
    let progress = {
        let app = app.clone();
        let project = project.clone();
        move |phase: KickoffPhase, detail: Option<String>| {
            emit_wake_progress(&app, &project, phase.as_str(), detail);
        }
    };
    let rows =
        std::fs::read_to_string(desktop_bus_dir().join("crew-windows.txt")).unwrap_or_default();
    if let Some(pane) = orch_pane_from_rows(&rows, &project) {
        wake_trace(&project, &format!("tracked pane {pane}, checking herdr"));
        let mut panes = crate::identity_env::async_command("herdr");
        panes.args(["pane", "list"]).env("PATH", terminal_path());
        let (pane_rows, _) = run_command_output(panes, "herdr pane list").await?;
        pane_project_dir(&pane_rows, &pane, &dir)?;

        let mut process = crate::identity_env::async_command("herdr");
        process
            .args(["pane", "process-info", "--pane", &pane])
            .env("PATH", terminal_path());
        let process_info = match run_command_output(process, "herdr pane process-info").await {
            Ok((raw, _)) => raw,
            Err(error) => {
                wake_trace(&project, &format!("pane {pane} is a restored ghost: {error}; reopening"));
                String::new()
            }
        };

        let mut list = crate::identity_env::async_command("herdr");
        list.args(["agent", "list"]).env("PATH", terminal_path());
        let (agents, _) = run_command_output(list, "herdr agent list").await?;
        let state = live_pane_agent_state(&agents, &process_info, &pane);
        let state = if pane_process_info_readable(&process_info) {
            let target = pane.clone();
            let screen = tokio::task::spawn_blocking(move || crate::panes::visible_screen_checked(&target))
                .await.map_err(|error| error.to_string())??;
            if screen.contains("Trust this folder?") { PaneAgentState::TrustRequired } else { state }
        } else { state };
        wake_trace(&project, &format!("pane {pane} agent state {}", match state {
            PaneAgentState::Idle => "idle",
            PaneAgentState::Working => "working",
            PaneAgentState::TrustRequired => "trust_required",
            PaneAgentState::NoAgent => "none",
        }));
        if capture_card.is_some() && matches!(state, PaneAgentState::Idle | PaneAgentState::Working) {
            return Ok(format!("Orchestrator already live in {pane}"));
        }
        match state {
            // A LIVE idle orchestrator: deliver the kickoff straight into it — no reopen, no
            // stacking, no "already has a live orchestrator" refusal the operator cannot see
            // past (#6138). The idle wait inside kickoff_after_reopen is already satisfied.
            PaneAgentState::Idle | PaneAgentState::TrustRequired => {
                emit_wake_progress(&app, &project, wake_phase::OPENED, None);
                if mode.as_deref() == Some("wait") {
                    crate::startup_trust::wait(&app, &project, &pane).await?;
                    crate::genesis_folder::progress(&app, &project, "agent", "done", None);
                    return Ok(format!("{project} is ready and waiting."));
                }
                let kickoff = match capture_card {
                    Some(id) => capture_kickoff(id),
                    None if mode.as_deref() == Some("message") => kickoff,
                    None => cli_decided_kickoff(&project, &dir, kickoff).await,
                };
                let KickoffReport { outcome, attempts, elapsed_secs } =
                    kickoff_with_trust(&app, &project, &pane, kickoff, progress).await;
                return match outcome {
                    Ok(outcome) => Ok(format!(
                        "kickoff sent into idle pane {pane} · kickoff: {} · {attempts} attempt(s), {elapsed_secs}s",
                        kickoff_outcome_label(&outcome)
                    )),
                    Err(error) => Err(format!(
                        "kickoff into idle pane {pane} failed after {attempts} attempt(s), {elapsed_secs}s: {error}"
                    )),
                };
            }
            // A LIVE working orchestrator: a second prompt would interrupt mid-turn. Name the
            // pane so the operator knows where to look; the row shows it until dismissed.
            PaneAgentState::Working => {
                return Err(format!("{project} is busy in pane {pane} — the orchestrator is mid-turn"));
            }
            // done / no agent row: nothing live to talk to — today's reopen path handles it.
            PaneAgentState::NoAgent => {}
        }
    }

    wake_trace(&project, "no live agent, running trantor open");
    let mut reopen = crate::trantor_cli::async_command();
    reopen
        .args(project_wake_reopen_args(&project))
        .current_dir(&dir);
    run_command_output(reopen, "trantor open").await?;

    let rows =
        std::fs::read_to_string(desktop_bus_dir().join("crew-windows.txt")).unwrap_or_default();
    let pane = orch_pane_from_rows(&rows, &project)
        .ok_or_else(|| format!("trantor open did not record an orchestrator pane for {project}"))?;
    // The pane is live and booting — say so before the (possibly long) kickoff selection.
    emit_wake_progress(&app, &project, wake_phase::OPENED, None);
    wake_trace(&project, &format!("trantor open returned, pane {pane} recorded"));
    // #11640: the session is relaunched, so the wake is a success now. The kickoff ladder (idle
    // gate, then retries, up to 90s each) runs detached and owns the wake-chain mark; its end
    // reaches the row as a kickoff_landed event, an error outcome if the prompt never landed.
    let background = (project.clone(), pane.clone());
    tauri::async_runtime::spawn(async move {
        let _wake = _wake;
        let (project, pane) = background;
        if mode.as_deref() == Some("wait") {
            let result = crate::startup_trust::wait(&app, &project, &pane).await;
            crate::genesis_folder::progress(&app, &project, "agent", if result.is_ok() { "done" } else { "failed" }, result.err());
            return;
        }
        // The CLI decides the kickoff (#6112): it alone holds the checkout's docs/PRD.md AND the
        // signed board, so a brief wakes into the crew's PRD review and a blank project wakes
        // plainly. The app's own `kickoff` is the fallback for a CLI that cannot answer. The
        // selector blocks on a signed hub read, so it runs off the async runtime's threads.
        let kickoff = match capture_card {
            Some(id) => capture_kickoff(id),
            None if mode.as_deref() == Some("message") => kickoff,
            None => cli_decided_kickoff(&project, &dir, kickoff).await,
        };
        // The reopened session is BOOTING (#6139): a prompt fired straight after `trantor open`
        // never reaches it. Ride the handoff chain's ladder; the progress callback feeds the row.
        let KickoffReport { outcome, attempts, elapsed_secs } =
            kickoff_with_trust(&app, &project, &pane, kickoff, progress).await;
        wake_trace(&project, &match outcome {
            Ok(ref o) => format!("kickoff {} · {attempts} attempt(s), {elapsed_secs}s", kickoff_outcome_label(o)),
            Err(ref e) => format!("kickoff failed after {attempts} attempt(s), {elapsed_secs}s: {e}"),
        });
    });
    Ok(reopened_label(&pane))
}

async fn kickoff_with_trust(
    app: &tauri::AppHandle, project: &str, pane: &str, kickoff: String,
    progress: impl Fn(KickoffPhase, Option<String>),
) -> KickoffReport {
    progress(KickoffPhase::WaitingIdle, None);
    if let Err(error) = crate::startup_trust::wait(app, project, pane).await {
        progress(KickoffPhase::Landed, Some(error.clone()));
        crate::genesis_folder::progress(app, project, "agent", "failed", Some(error.clone()));
        return KickoffReport { outcome: Err(error), attempts: 0, elapsed_secs: 0 };
    }
    let report = kickoff_after_reopen(pane, kickoff, progress).await;
    crate::genesis_folder::progress(app, project, "agent", if report.outcome.is_ok() { "done" } else { "failed" }, report.outcome.as_ref().err().cloned());
    report
}

// Ordinary genesis can recap and wait. A released ticket is a request to start work.
// Only the numeric card reference crosses into the prompt, never the ticket text.
fn capture_kickoff(id: u64) -> String {
    format!("Read Capture card #{id} with relay_board. Verify it belongs to this project and is released for work, then start it. Check the board for other released tickets from the same hand-off. Leave tickets awaiting approval untouched.")
}

/// The CLI decides the kickoff (#6112): it alone holds the checkout's docs/PRD.md AND the signed
/// board. The app's own fallback answers for a CLI that cannot. The selector blocks on a signed
/// hub read, so it runs off the async runtime's threads. Shared by both wake paths (#6138): the
/// reopen path and the idle-pane path.
async fn cli_decided_kickoff(project: &str, dir: &Path, fallback: String) -> String {
    let (project, dir, for_selection) = (project.to_string(), dir.to_path_buf(), fallback.clone());
    tokio::task::spawn_blocking(move || {
        crate::terminal::wake_kickoff_prompt(&project, &dir, &for_selection)
    })
    .await
    .unwrap_or_else(|_| fallback)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_wake_directs_the_orchestrator_to_the_released_card() {
        let prompt = capture_kickoff(123);
        assert!(prompt.contains("#123") && prompt.contains("start it"));
        assert!(prompt.contains("awaiting approval untouched"));
    }

    fn args() -> ProjectNewArgs {
        ProjectNewArgs {
            name: "new-client-portal".into(),
            target: "/Users/test/development/new-client-portal".into(),
            folder: None, start: None, leave_out: vec![], review_brief: None,
            source: Some("https://example.test/repo.git".into()),
            adopt: false,
            brief: "Build the portal.".into(),
            permissions: ProjectPermissions::Ask,
        }
    }

    #[test]
    fn the_pane_agent_state_reads_idle_working_and_no_agent_off_herdr_list_output() {
        // Shape copied from a real `herdr agent list`: result.agents[] with pane_id and
        // agent_status; a pane can be idle, working, done (process gone), or absent.
        let raw = r#"{"id":"cli:agent:list","result":{"agents":[
            {"agent":"claude","agent_status":"idle","pane_id":"wJ:p1","cwd":"/tmp/example-project-i"},
            {"agent":"claude","agent_status":"working","pane_id":"w2:p3H","cwd":"/tmp/busy"},
            {"agent":"claude","agent_status":"done","pane_id":"w9:p1","cwd":"/tmp/finished"}
        ],"type":"agent_list"}}"#;
        assert!(matches!(pane_agent_state(raw, "wJ:p1"), PaneAgentState::Idle));
        assert!(matches!(pane_agent_state(raw, "w2:p3H"), PaneAgentState::Working));
        // done is NOT a live agent: the reopen path owns it, a prompt would hit nobody.
        assert!(matches!(pane_agent_state(raw, "w9:p1"), PaneAgentState::NoAgent));
        assert!(matches!(pane_agent_state(raw, "w4:p9"), PaneAgentState::NoAgent));
        // garbage in, no agent out — the wake must fall toward the reopen path, never panic
        assert!(matches!(pane_agent_state("not json", "wJ:p1"), PaneAgentState::NoAgent));
        assert!(matches!(pane_agent_state("{\"result\":{}}", "wJ:p1"), PaneAgentState::NoAgent));
    }

    #[test]
    fn own_folder_contract_keeps_the_name_independent_and_forwards_exclusions() {
        let input: ProjectNewArgs = serde_json::from_value(serde_json::json!({
            "name": "project-name", "folder": "/tmp/Design über all", "start": "folder",
            "source": null, "leaveOut": ["/assets/", "/blender/large.blend"],
            "reviewBrief": "", "permissions": "ask"
        })).unwrap();
        let cli = project_new_cli_args(&input, None).unwrap();
        assert!(cli.windows(2).any(|p| p == ["--folder", "/tmp/Design über all"]));
        assert!(!cli.iter().any(|p| p == "--dir"));
        assert_eq!(cli.iter().filter(|p| p.as_str() == "--leave-out").count(), 2);
    }

    #[test]
    fn cli_root_is_derived_from_the_exact_target() {
        let cli = project_new_cli_args(&args(), Some(Path::new("/fixture/brief.md"))).unwrap();
        assert_eq!(
            cli,
            vec![
                "new",
                "new-client-portal",
                "--dir",
                "/Users/test/development",
                "--json",
                "--permissions",
                "ask",
                "--from",
                "https://example.test/repo.git",
                "--brief",
                "/fixture/brief.md",
            ]
        );
    }

    #[test]
    fn permissions_are_required_and_forwarded_without_guessing() {
        let mut input = args();
        input.permissions = ProjectPermissions::Bypass;
        let cli = project_new_cli_args(&input, None).unwrap();
        assert!(cli.windows(2).any(|pair| pair == ["--permissions", "bypass"]));
        let raw = serde_json::json!({
            "name": "demo", "target": "/fixture/demo",
            "source": null, "adopt": false, "brief": ""
        });
        assert!(serde_json::from_value::<ProjectNewArgs>(raw.clone()).is_err());
        let mut invalid = raw;
        invalid["permissions"] = serde_json::json!("maybe");
        assert!(serde_json::from_value::<ProjectNewArgs>(invalid).is_err());
    }

    #[test]
    fn target_name_mismatch_is_rejected() {
        let mut input = args();
        input.target = "/Users/test/development/wrong-name".into();
        assert!(project_new_cli_args(&input, None)
            .unwrap_err()
            .contains("must end in /new-client-portal"));
    }

    #[test]
    fn project_wake_reopen_args_leave_the_permission_mode_to_the_cli() {
        let cli = project_wake_reopen_args("pros");
        assert_eq!(cli, ["open", "pros"]);
        // #14563: the CLI's open path resolves the harness dial itself — bypass adds
        // --dangerously-skip-permissions, prompt pins --permission-mode default — so the app
        // passes neither flag.
        assert!(!cli.contains(&"--dangerously-skip-permissions"));
        assert!(!cli.contains(&"--permission-mode"));
    }

    // #6842 — the wrapper refusal is the fix itself: the nested project by name, the mv that
    // promotes it into the list, and the in-place start; strays are never offered.
    #[test]
    fn wake_refuses_a_folder_of_projects_with_the_nested_project_and_the_promotion() {
        let dir = Path::new("/Users/example/development/example-container.invalid");
        let nested = vec![dir.join("example-nested")];
        let line = container_wake_refusal("example-container.invalid", dir, &nested);
        assert!(line.starts_with("example-container.invalid is a folder of projects, not a project — its project is example-nested: "), "{line}");
        assert!(line.contains("mv /Users/example/development/example-container.invalid/example-nested /Users/example/development/example-nested"), "{line}");
        assert!(line.contains("cd /Users/example/development/example-container.invalid/example-nested && claude"), "{line}");
        let none = container_wake_refusal("example-container.invalid", dir, &[]);
        assert!(none.contains("none of its repos carries a CLAUDE.md"), "{none}");
        let many = container_wake_refusal("w", dir, &[dir.join("a"), dir.join("b")]);
        assert!(many.contains("it holds a, b"), "{many}");
    }

    // #11640 — the reopen path answers as soon as the pane is recorded; the kickoff outcome is
    // not in the answer, so a slow or failed kickoff can never read as a failed Resume.
    #[test]
    fn reopen_answer_names_the_pane_and_leaves_the_kickoff_to_the_row() {
        let line = reopened_label("pane-7");
        assert!(line.starts_with("project awake in pane pane-7"), "{line}");
        assert!(!line.starts_with("kickoff sent"), "{line}");
        assert!(!line.contains("failed"), "{line}");
    }

    #[test]
    fn wake_trace_lines_name_the_project_and_stay_on_one_bounded_line() {
        assert_eq!(wake_trace_line("example-nested", "start"), "wake: example-nested start");
        let long = format!("error: herdr pane list failed:\n{}", "x".repeat(600));
        let line = wake_trace_line("p", &long);
        assert!(!line.contains('\n'), "{line}");
        assert!(line.chars().count() < 280, "{}", line.chars().count());
    }

    #[test]
    fn live_orchestrator_detection_is_pane_exact() {
        let rows = r#"{"result":{"agents":[{"pane_id":"pane-live","agent_status":"idle"}]}}"#;
        // #6138: the live reading is the state, not just presence — idle and working are live
        // agents a wake acts on; done or absent is nobody.
        assert!(matches!(pane_agent_state(rows, "pane-live"), PaneAgentState::Idle));
        assert!(matches!(pane_agent_state(rows, "pane-other"), PaneAgentState::NoAgent));
    }

    #[test]
    fn an_idle_agent_row_is_live_only_when_process_info_can_read_the_pane() {
        let agents = r#"{"result":{"agents":[{"pane_id":"pane-live","agent_status":"idle"}]}}"#;
        let readable = r#"{"result":{"process_info":{"shell_pid":42,"foreground_processes":[]}}}"#;
        assert!(matches!(live_pane_agent_state(agents, readable, "pane-live"), PaneAgentState::Idle));
        for ghost in ["", "not json", r#"{"error":"pane_not_found"}"#] {
            assert!(matches!(live_pane_agent_state(agents, ghost, "pane-live"), PaneAgentState::NoAgent));
        }
    }

    #[test]
    fn wake_refuses_a_tracked_pane_in_another_project_directory() {
        let rows = r#"{"result":{"panes":[
            {"pane_id":"pane-target","cwd":"/tmp/project-b"},
            {"pane_id":"pane-other","cwd":"/tmp/project-a"}
        ]}}"#;
        let error = pane_project_dir(rows, "pane-target", Path::new("/tmp/project-a")).unwrap_err();
        assert!(error.contains("refused to wake"), "{error}");
        assert!(error.contains("/tmp/project-b"), "{error}");
        assert!(error.contains("/tmp/project-a"), "{error}");
        assert!(pane_project_dir(rows, "pane-other", Path::new("/tmp/project-a")).is_ok());
        // A dead/stale tracked pane has no session to resume; the normal reopen path may heal it.
        assert!(pane_project_dir(rows, "pane-stale", Path::new("/tmp/project-a")).is_ok());
    }

    // Verify wake kickoff against a live idle orchestrator pane.

    // #6201 — the phase names are the frontend contract (wakeProgress.ts's WakePhase union);
    // a rename here breaks the row and the header, so it is asserted, not assumed.
    #[test]
    fn kickoff_phase_names_are_the_frontend_contract() {
        assert_eq!(KickoffPhase::WaitingIdle.as_str(), "waiting_idle");
        assert_eq!(KickoffPhase::KickoffSent.as_str(), "kickoff_sent");
        assert_eq!(KickoffPhase::Landed.as_str(), "kickoff_landed");
    }
}

use std::{collections::HashMap, process::Stdio, sync::{Arc, Mutex}, time::Duration};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{Emitter, Manager};
use tokio::{io::{AsyncBufReadExt, AsyncReadExt, BufReader}, sync::oneshot};

const EVENT: &str = "machine-flow";
const LIMIT: u64 = 256 * 1024;
// add-projects sends two rows for each of up to 200 projects, then the setup steps.
const MAX_ROWS: usize = 1024;
const STEPS: &[&str] = &["git", "node", "path", "trantor", "herdr", "claude", "codex", "kimi", "config", "projects", "enroll", "services", "check"];
#[derive(Default)]
pub(crate) struct MachineFlows(Mutex<HashMap<String, (String, oneshot::Sender<()>)>>);
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Update { run_id: String, row: Value }

#[derive(serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentStatus { id: String, installed: Option<bool>, signed_in: Option<bool> }
#[derive(serde::Deserialize, Serialize)]
struct Report { steps: Vec<ProgressRow> }
#[derive(serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProgressRow {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ssh: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ok: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    script: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    report: Option<Report>,
    #[serde(skip_serializing_if = "Option::is_none")]
    steps: Option<Vec<ProgressRow>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    agents: Option<Vec<AgentStatus>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stopped: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    // add-projects: one row per project, and the projects that failed on the last row.
    #[serde(skip_serializing_if = "Option::is_none")]
    project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    at: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    of: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    failed: Option<Vec<String>>,
}
fn atom(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && !value.starts_with('-')
        && value.bytes().all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c))
}
fn account(value: &str) -> bool {
    !value.is_empty() && value != "root" && value.len() <= 31 && value.starts_with(|c: char| c.is_ascii_lowercase() || c == '_')
        && value.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"_-".contains(&c))
}
fn name(value: &str) -> bool {
    !value.trim().is_empty() && value.chars().count() <= 80 && !value.chars().any(char::is_control)
}
fn project_options(args: &[&str]) -> bool {
    // 200 projects, the same limit as checkProjects in the CLI.
    args.len() <= 400 && args.len() % 2 == 0
        && args.chunks(2).all(|pair| pair[0] == "--project" && atom(pair[1]))
}
fn allowed(args: &[String]) -> bool {
    let parts: Vec<&str> = args.iter().map(String::as_str).collect();
    match parts.as_slice() {
        ["machine", "invite", "--device", device, "--name", label, "--json"] => atom(device) && name(label),
        ["machine", "invite", "--device", device, "--name", label, "--account", user, "--json"] => atom(device) && name(label) && account(user),
        ["machine", "test", label, "--project", project, "--agent", agent, "--json"] => atom(label) && atom(project) && matches!(*agent, "claude" | "codex" | "kimi"),
        ["machine", "script", "--json"] => true,
        ["machine", "script", "--account", user, "--json"] => account(user),
        ["machine", "setup", label, options @ .., "--json"] => {
            if !atom(label) { return false; }
            match options { [projects @ .., "--step", step] => STEPS.contains(step) && project_options(projects), _ => project_options(options) }
        }
        ["machine", "add-projects", label, options @ .., "--json"] => atom(label) && !options.is_empty() && project_options(options),
        ["machine", "update", label, "--json"] => atom(label),
        ["machine", "check", "--ssh", route, options @ .., "--json"] =>
            !route.is_empty() && !route.starts_with('-') && !route.chars().any(char::is_whitespace) && project_options(options),
        _ => false,
    }
}
fn registry() -> Result<Value, String> {
    let raw = std::fs::read(crate::desktop_bus_dir().join("config.json"))
        .map_err(|_| "Could not read the saved machines. Refresh Settings and try again.".to_string())?;
    serde_json::from_slice(&raw).map_err(|_| "Could not read the saved machines. Check the machine settings.".into())
}
fn run_key(args: &[String], config: &Value) -> Result<String, String> {
    let parts: Vec<&str> = args.iter().map(String::as_str).collect();
    if let ["machine", "invite", "--device", device, ..] = parts.as_slice() { return Ok(format!("device:{device}")); }
    if let ["machine", "script", ..] = parts.as_slice() { return Ok("script-preview".into()); }
    let machines = config["machines"].as_object().ok_or("Choose a saved machine first.")?;
    let entry = if args.get(1).is_some_and(|a| a == "check") {
        machines.values().find(|entry| entry["ssh"].as_str() == args.get(3).map(String::as_str))
    } else { args.get(2).and_then(|label| machines.get(label).or_else(|| {
        let join_id = label.strip_prefix("joined-")?;
        machines.values().find(|entry| entry["join"]["id"].as_str() == Some(join_id))
    })) }.ok_or("Choose a saved machine first.")?;
    entry["device"].as_str().filter(|device| atom(device)).map(|device| format!("device:{device}"))
        .ok_or_else(|| "This machine has no saved device. Add it from Settings first.".into())
}
fn claim(state: &MachineFlows, key: &str, run_id: &str, cancel: oneshot::Sender<()>) -> Result<(), String> {
    let mut runs = state.0.lock().map_err(|_| "Could not read running machine tasks.")?;
    if runs.values().any(|(id, _)| id == run_id) { return Err("This task is already running.".into()); }
    if runs.contains_key(key) { return Err("This machine already has a task running. Wait for it to finish.".into()); }
    runs.insert(key.into(), (run_id.into(), cancel));
    Ok(())
}
fn release(state: &MachineFlows, key: &str, run_id: &str) {
    if let Ok(mut runs) = state.0.lock() {
        if runs.get(key).is_some_and(|(id, _)| id == run_id) { runs.remove(key); }
    }
}
fn publish(app: &tauri::AppHandle, run_id: &str, row: Value) {
    let _ = app.emit(EVENT, Update { run_id: run_id.into(), row });
}

#[tauri::command]
pub(crate) async fn machine_flow_start(app: tauri::AppHandle, args: Vec<String>, run_id: String) -> Result<(), String> {
    if !atom(&run_id) || !allowed(&args) { return Err("Unsupported machine task. Update Trantor and try again.".into()); }
    let config = if matches!(args.get(1).map(String::as_str), Some("invite" | "script")) { json!({}) } else { registry()? };
    let key = run_key(&args, &config)?;
    let (cancel, cancelled) = oneshot::channel();
    claim(&app.state::<MachineFlows>(), &key, &run_id, cancel)?;
    tauri::async_runtime::spawn(async move {
        let grace = Duration::from_secs(if args.get(1).is_some_and(|arg| arg == "test") { 60 } else { 3 });
        let mut command = crate::trantor_cli::async_command();
        command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
        #[cfg(unix)] { command.process_group(0); }
        let result = run(command, cancelled, grace, |row| publish(&app, &run_id, row)).await;
        release(&app.state::<MachineFlows>(), &key, &run_id);
        publish(&app, &run_id, match result {
            Ok(success) => json!({"transport": "ended", "success": success}),
            Err(reason) => json!({"transport": "ended", "success": false, "reason": reason}),
        });
    });
    Ok(())
}
#[tauri::command]
pub(crate) fn machine_flow_cancel(state: tauri::State<'_, MachineFlows>, run_id: String) -> Result<(), String> {
    let mut runs = state.0.lock().map_err(|_| "Could not read running machine tasks.")?;
    let key = runs.iter().find(|(_, (id, _))| id == &run_id).map(|(key, _)| key.clone());
    if let Some(key) = key {
        // Keep the machine reserved until the process has really stopped.
        let (replacement, _) = oneshot::channel();
        if let Some((_, cancel)) = runs.get_mut(&key) { let _ = std::mem::replace(cancel, replacement).send(()); }
    }
    Ok(())
}
async fn lines<R: tokio::io::AsyncRead + Unpin>(stdout: R, mut emit: impl FnMut(Value)) -> Result<(), String> {
    let mut reader = BufReader::new(stdout);
    let mut count = 0;
    loop {
        let mut bytes = Vec::new();
        let read = (&mut reader).take(LIMIT + 1).read_until(b'\n', &mut bytes).await
            .map_err(|_| "The machine connection stopped answering. Check its connection and try again.")?;
        if read == 0 { return if count > 0 { Ok(()) } else { Err("No progress arrived. Update the CLI and try again.".into()) }; }
        if read as u64 > LIMIT || count >= MAX_ROWS { return Err("The machine sent too much output. Update the CLI and try again.".into()); }
        let row: ProgressRow = serde_json::from_slice(&bytes).map_err(|_| "The machine sent unreadable progress. Update the CLI and try again.")?;
        count += 1;
        emit(serde_json::to_value(row).map_err(|_| "Could not read machine progress.")?);
    }
}
async fn stop(child: &mut tokio::process::Child, grace: Duration) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        // The child owns a fresh process group; descendants must not keep an invitation open.
        unsafe { libc::kill(-(pid as i32), libc::SIGTERM); }
    }
    if tokio::time::timeout(grace, child.wait()).await.is_err() {
        #[cfg(unix)]
        if let Some(pid) = child.id() { unsafe { libc::kill(-(pid as i32), libc::SIGKILL); } }
        let _ = child.kill().await;
    }
}
async fn run(mut command: tokio::process::Command, mut cancelled: oneshot::Receiver<()>, grace: Duration, emit: impl FnMut(Value)) -> Result<bool, String> {
    let mut child = command.spawn().map_err(|_| "Could not start Trantor. Check the CLI installation and try again.")?;
    let stdout = child.stdout.take().ok_or("Could not read Trantor progress.")?;
    let output = tokio::select! {
        _ = &mut cancelled => Err("Stopped. You can try again when you are ready.".into()),
        _ = tokio::time::sleep(Duration::from_secs(3 * 60 * 60)) => Err("Setup took too long. Check the connection and try the unfinished step again.".into()),
        result = lines(stdout, emit) => result,
    };
    if let Err(reason) = output { stop(&mut child, grace).await; return Err(reason); }
    match tokio::time::timeout(Duration::from_secs(5), child.wait()).await {
        Ok(Ok(status)) => Ok(status.success()),
        _ => { stop(&mut child, grace).await; Err("Trantor did not finish. Check the machine before trying again.".into()) }
    }
}

fn login_args(machine: &str, agent: &str, config: &Value, bus: &std::path::Path) -> Result<Vec<String>, String> {
    let login = match agent { "claude" => "claude auth login", "codex" => "codex login --device-auth", "kimi" => "kimi login", _ => return Err("Choose Claude, Codex or Kimi.".into()) };
    let entry = &config["machines"][machine];
    let route = entry["ssh"].as_str().filter(|v| !v.is_empty() && !v.starts_with('-') && !v.chars().any(char::is_whitespace))
        .ok_or("This machine has no saved SSH connection. Add it first.")?;
    let id = entry["join"]["id"].as_str().filter(|v| v.len() == 36 && v.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-'))
        .ok_or("This machine has no managed SSH connection. Add it first.")?;
    let path = bus.join("machine-ssh").join(id).join("config");
    // This deadline lives on the remote host as well: a lost connection cannot orphan a login.
    let script = format!(r#"const {{spawn}}=require("node:child_process");
const child=spawn("/bin/sh",["-lc","{login}"],{{stdio:"inherit",detached:true}});
const stop=()=>{{if(child.pid){{try{{process.kill(-child.pid,"SIGKILL")}}catch{{}}}}}};
const timer=setTimeout(()=>{{console.error("Sign-in was not confirmed within ten minutes.");stop()}},600000);
for(const signal of ["SIGHUP","SIGINT","SIGTERM"])process.once(signal,()=>{{stop();clearTimeout(timer);process.exit(1)}});
child.once("error",()=>{{clearTimeout(timer);console.error("Could not start the sign-in command.");process.exitCode=1}});
child.once("exit",code=>{{clearTimeout(timer);stop();process.exitCode=code??1}});"#);
    let remote = format!("exec node -e '{}'", script.replace('\'', "'\\''"));
    let remote = format!("exec \"${{SHELL:-/bin/sh}}\" -lc '{}'", remote.replace('\'', "'\\''"));
    Ok(vec!["-F".into(), path.to_string_lossy().into(), "-tt".into(), "-o".into(), "BatchMode=yes".into(), "-o".into(), "ConnectTimeout=10".into(), "-o".into(), "ControlMaster=no".into(), "-o".into(), "ControlPath=none".into(), route.into(), remote])
}
fn private_config(path: &std::path::Path) -> Result<(), String> {
    let info = std::fs::symlink_metadata(path).map_err(|_| "The saved SSH configuration is missing. Add the machine again.")?;
    if !info.is_file() || info.file_type().is_symlink() { return Err("The saved SSH configuration is not a regular file. Check its permissions.".into()); }
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        if info.permissions().mode() & 0o077 != 0 { return Err("The saved SSH configuration is not private. Check its permissions.".into()); }
    }
    Ok(())
}
/// The same sign-in on this computer. The CLI runs the provider's own command and exits with its result.
fn local_login(agent: &str) -> Result<String, String> {
    if !matches!(agent, "claude" | "codex" | "kimi") { return Err("Choose Claude, Codex or Kimi.".into()); }
    Ok(format!("exec {}", crate::trantor_cli::shell_command(&["provider", "login", agent])))
}
/// An empty machine is this computer; no saved machine has an empty label.
#[tauri::command]
pub(crate) async fn machine_login_open(machine: String, agent: String, on_bytes: tauri::ipc::Channel<Vec<u8>>, app: tauri::AppHandle, terminals: tauri::State<'_, crate::terminal::TerminalManager>) -> Result<u64, String> {
    let mut command = if machine.is_empty() {
        let line = local_login(&agent)?;
        crate::trantor_cli::require_compatible().await?;
        let mut shell = portable_pty::CommandBuilder::new("/bin/sh");
        shell.args(["-c", line.as_str()]);
        shell
    } else {
        let args = login_args(&machine, &agent, &registry()?, &crate::desktop_bus_dir())?;
        private_config(std::path::Path::new(&args[1]))?;
        let mut ssh = portable_pty::CommandBuilder::new("ssh");
        ssh.args(args);
        ssh
    };
    command.env("TERM", "xterm-256color");
    let (ended, end) = oneshot::channel();
    let ended = Mutex::new(Some(ended));
    let events = app.clone();
    let sub = terminals.attach_shell(command, Arc::new(move |bytes| { let _ = on_bytes.send(bytes); }), Arc::new(move |sub, code| {
        let _ = events.emit("machine-login-exit", json!({"sub": sub, "code": code}));
        if let Ok(mut sender) = ended.lock() { if let Some(sender) = sender.take() { let _ = sender.send(()); } }
    }))?;
    // The terminal manager also owns this child during app shutdown. The webview is not its owner.
    tauri::async_runtime::spawn(async move {
        let _ = tokio::time::timeout(Duration::from_secs(600), end).await;
        let _ = tauri::async_runtime::spawn_blocking(move || app.state::<crate::terminal::TerminalManager>().detach(sub)).await;
    });
    Ok(sub)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn args(values: &[&str]) -> Vec<String> { values.iter().map(|v| v.to_string()).collect() }
    #[test]
    fn commands_are_closed_and_retry_is_scoped() {
        assert!(allowed(&args(&["machine", "invite", "--device", "node-1", "--name", "Office computer", "--account", "worker", "--json"])));
        assert!(allowed(&args(&["machine", "setup", "studio", "--project", "demo", "--step", "node", "--json"])));
        assert!(allowed(&args(&["machine", "script", "--account", "worker", "--json"])));
        assert!(!account("root"));
        assert!(allowed(&args(&["machine", "test", "studio", "--project", "demo", "--agent", "codex", "--json"])));
        assert!(!allowed(&args(&["machine", "test", "studio", "--project", "demo", "--agent", "other", "--json"])));
        let many = |count: usize| -> Vec<String> {
            let mut all = args(&["machine", "setup", "studio"]);
            for n in 0..count { all.extend(["--project".to_string(), format!("project-{n}")]); }
            all.push("--json".into());
            all
        };
        assert!(allowed(&many(97)), "everything the window offers can be ticked");
        assert!(!allowed(&many(201)));
        assert!(allowed(&args(&["machine", "add-projects", "studio", "--project", "demo", "--project", "other", "--json"])));
        assert!(allowed(&args(&["machine", "update", "studio", "--json"])));
        for bad in [args(&["machine", "add-projects", "studio", "--json"]), args(&["machine", "add-projects", "--all", "--project", "demo", "--json"]), args(&["machine", "update", "--all", "--json"]), args(&["machine", "update", "studio", "--project", "demo", "--json"]),
            args(&["machine", "setup", "studio", "--step", "all", "--json"]), args(&["machine", "setup", "studio", "--project", "--all", "--json"]), args(&["machine", "invite", "--device", "x", "--name", "Name", "--account", "root;id", "--json"]), args(&["up", "codex", "--json"])] { assert!(!allowed(&bad)); }
    }
    #[test]
    fn an_invite_and_its_saved_machine_share_one_lock() {
        let config = json!({"machines":{"studio":{"device":"node-1", "ssh":"worker@studio", "join":{"id":"fixture-join"}}}});
        let invite = run_key(&args(&["machine", "invite", "--device", "node-1"]), &config).unwrap();
        assert_eq!(invite, run_key(&args(&["machine", "setup", "studio"]), &config).unwrap());
        assert_eq!(invite, run_key(&args(&["machine", "setup", "joined-fixture-join"]), &config).unwrap());
        assert_eq!(invite, run_key(&args(&["machine", "check", "--ssh", "worker@studio"]), &config).unwrap());
        assert!(run_key(&args(&["machine", "setup", "unknown"]), &config).is_err());
        let state = MachineFlows::default();
        assert!(claim(&state, &invite, "first", oneshot::channel().0).is_ok());
        assert!(claim(&state, &invite, "second", oneshot::channel().0).is_err());
        assert!(claim(&state, "other-device", "first", oneshot::channel().0).is_err());
        release(&state, &invite, "wrong");
        assert!(claim(&state, &invite, "second", oneshot::channel().0).is_err());
        release(&state, &invite, "first");
        assert!(claim(&state, &invite, "second", oneshot::channel().0).is_ok());
    }
    #[tokio::test]
    async fn progress_is_json_and_bounded() {
        let mut seen = vec![];
        lines(&b"{\"state\":\"waiting\"}\n{\"state\":\"checked\"}\n"[..], |row| seen.push(row)).await.unwrap();
        assert_eq!(seen.len(), 2);
        assert!(lines(&b"not-json\n"[..], |_| {}).await.is_err());
        // 200 projects, each running and then done, and the last row names what failed.
        let mut copying: String = (1..=200).flat_map(|n| ["running", "ok"].map(|state| format!("{{\"id\":\"projects\",\"project\":\"p-{n}\",\"state\":\"{state}\",\"at\":{n},\"of\":200}}\n"))).collect();
        copying.push_str("{\"ok\":false,\"label\":\"studio\",\"steps\":[],\"failed\":[\"p-7\"]}\n");
        let mut rows = vec![];
        lines(copying.as_bytes(), |row| rows.push(row)).await.unwrap();
        assert_eq!(rows.len(), 401);
        assert_eq!((rows[399]["project"].as_str(), rows[399]["at"].as_u64(), rows[399]["of"].as_u64()), (Some("p-200"), Some(200), Some(200)));
        assert_eq!(rows[400]["failed"], json!(["p-7"]));
        assert!(lines("{\"state\":\"running\"}\n".repeat(MAX_ROWS + 1).as_bytes(), |_| {}).await.is_err());
        assert!(lines(&b""[..], |_| {}).await.is_err());
        assert!(lines(&b"{\"ok\":\"yes\"}\n"[..], |_| {}).await.is_err());
        assert!(lines(&vec![b' '; LIMIT as usize + 1][..], |_| {}).await.is_err());
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn cancelling_reaps_the_fake_process_without_real_cli_or_herdr() {
        let mut command = tokio::process::Command::new("/bin/sh");
        command.args(["-c", "printf '%s\\n' '{\"state\":\"waiting\"}'; sleep 30"])
            .stdout(Stdio::piped()).stderr(Stdio::null()).process_group(0);
        let (cancel, cancelled) = oneshot::channel();
        let mut cancel = Some(cancel);
        let result = tokio::time::timeout(Duration::from_secs(5), run(command, cancelled, Duration::from_secs(3), |_| { if let Some(cancel) = cancel.take() { let _ = cancel.send(()); } })).await.unwrap();
        assert!(result.unwrap_err().starts_with("Stopped."));
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn streams_progress_before_returning_a_failed_exit() {
        let mut command = tokio::process::Command::new("/bin/sh");
        command.args(["-c", "printf '%s\\n' '{\"id\":\"node\",\"state\":\"failed\"}'; exit 3"])
            .stdout(Stdio::piped()).stderr(Stdio::null()).process_group(0);
        let (_cancel, cancelled) = oneshot::channel();
        let mut seen = vec![];
        assert!(!run(command, cancelled, Duration::from_secs(3), |row| seen.push(row)).await.unwrap());
        assert_eq!(seen[0]["id"], "node");
        assert_eq!(seen[0]["state"], "failed");
    }
    #[cfg(unix)]
    #[test]
    fn sign_in_refuses_public_or_symlinked_ssh_configuration() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent-bus-out")
            .join(format!("machine-flow-config-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("config");
        std::fs::write(&file, "Host fixture\n").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(private_config(&file).is_ok());
        let link = dir.join("linked-config");
        symlink(&file, &link).unwrap();
        assert!(private_config(&link).is_err());
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(private_config(&file).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn login_here_runs_the_cli_for_known_agents_only() {
        for agent in ["claude", "codex", "kimi"] {
            let line = local_login(agent).unwrap();
            assert!(line.starts_with("exec '"));
            assert!(line.ends_with(&format!("'provider' 'login' '{agent}'")));
        }
        assert!(local_login("agy").is_err());
        assert!(local_login("codex;id").is_err());
    }
    #[test]
    fn login_uses_the_managed_account_and_fixed_commands() {
        let config = json!({"machines":{"studio":{"ssh":"worker@studio", "join":{"id":"00000000-0000-0000-0000-000000000001"}}}});
        let args = login_args("studio", "codex", &config, std::path::Path::new("/private/bus")).unwrap();
        assert_eq!(args[0], "-F");
        assert!(args[1].ends_with("/config"));
        assert!(args.contains(&"worker@studio".to_string()));
        assert!(args.last().unwrap().contains("codex login --device-auth"));
        assert!(login_args("studio", "codex;id", &config, std::path::Path::new("/private/bus")).is_err());
    }
}

use crate::bounded::Bounded as _;
use crate::terminal_path::{Answer, Memory};
#[allow(unused_imports)]
use super::*;

/// Keep genesis, bundle copying and orchestrator delivery in the intake CLI.
/// Always scope the decision to the displayed tickets on the same hub.
#[tauri::command]
pub(crate) async fn capture_intake(base: String, start: bool, project: String, ids: Vec<u64>) -> Result<serde_json::Value, String> {
    if ids.is_empty() || ids.contains(&0) || !project.starts_with(|c: char| c.is_ascii_alphanumeric())
        || !project.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) {
        return Err("Choose a valid project and at least one ticket".into());
    }
    let only = ids.iter().map(u64::to_string).collect::<Vec<_>>().join(",");
    let mut cmd = trantor_cli::async_command();
    cmd.env("RELAY_URL", base).args(["intake", if start { "start" } else { "file" }, &project, "--only", &only, "--json"]);
    if start {
        cmd.args(["--permissions", "ask"]);
    }
    let out = cmd.output().await.map_err(|e| e.to_string())?;
    let reply: serde_json::Value = serde_json::from_slice(&out.stdout)
        .map_err(|e| format!("trantor intake: {e} {}", String::from_utf8_lossy(&out.stderr)))?;
    // Exit 2 means the cards were filed with a bundle or delivery warning.
    if !out.status.success() && out.status.code() != Some(2) {
        return Err(reply["errors"][0].as_str().unwrap_or("Could not file tickets").into());
    }
    Ok(reply)
}

/// The identity this app signs as. Configurable so a second machine or a test can use another key.
pub(crate) fn owner_identity() -> String {
    identity::owner_name()
}

/// The name this app SIGNS as. The hub rejects any /send whose `from` does not match the signer,
/// so the web side reads the resolved owner identity rather than assuming a personal name,
/// and a hardcoded copy would 403 the moment it did.
#[tauri::command]
pub(crate) async fn identity_name(base: Option<String>) -> Result<String, String> {
    identity::resolve_owner(&base.unwrap_or_else(|| identity::hub_for_project(""))).await
}

#[tauri::command]
pub(crate) fn hub_for_project(project: String) -> String {
    identity::hub_for_project(&project)
}

#[tauri::command]
pub(crate) fn known_projects() -> Vec<String> {
    identity::known_projects()
}

#[derive(serde::Serialize)]
pub struct HubResponse {
    pub status: u16,
    pub body: String,
}

#[tauri::command]
pub(crate) async fn hub_request(
    base: String,
    method: String,
    path: String,
    body: Option<String>,
) -> Result<HubResponse, String> {
    if method == "GET" && path == "/health" {
        let response = reqwest::Client::new().get(format!("{}/health", base.trim_end_matches('/')))
            .timeout(std::time::Duration::from_secs(8)).send().await.map_err(|e| format!("Hub unreachable: {e}"))?;
        let status = response.status().as_u16();
        let body = response.text().await.map_err(|e| e.to_string())?;
        return Ok(HubResponse { status, body });
    }
    let owner = identity::resolve_owner(&base).await?;
    let (status, body) = request_with_local_enrollment(
        &owner, &base, &method, &path, body,
        |method, path, body| {
            let owner = &owner;
            let base = &base;
            async move { identity::request(owner, base, &method, &path, body).await }
        },
    ).await?;
    Ok(HubResponse { status, body })
}

pub(crate) fn loopback_hub(base: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(base) else { return false };
    if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty()
        || url.password().is_some() || url.query().is_some() || url.fragment().is_some()
        || url.path() != "/" {
        return false;
    }
    match url.host_str() {
        Some("localhost" | "[::1]") => true,
        Some(host) => host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback()),
        None => false,
    }
}

pub(crate) fn unknown_identity(body: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(body).ok()
        .is_some_and(|value| value.get("error").and_then(|error| error.as_str()) == Some("unknown identity"))
}

// Recovery is bounded to one enroll and one replay per request; remote owners require an invite.
async fn request_with_local_enrollment<F, Fut>(
    owner: &str, base: &str, method: &str, path: &str, body: Option<String>, mut send: F,
) -> Result<(u16, String), String>
where
    F: FnMut(String, String, Option<String>) -> Fut,
    Fut: std::future::Future<Output = Result<(u16, String), String>>,
{
    let response = send(method.into(), path.into(), body.clone()).await?;
    if response.0 == 401 && unknown_identity(&response.1) && identity::finish_rotation(owner, base) {
        return send(method.into(), path.into(), body).await;
    }
    if response.0 != 401 || !unknown_identity(&response.1) || !loopback_hub(base) || path == "/enroll" {
        return Ok(response);
    }
    let enrollment = serde_json::json!({ "name": owner, "kind": "human" }).to_string();
    let enrolled = send("POST".into(), "/enroll".into(), Some(enrollment)).await?;
    if !(200..300).contains(&enrolled.0) {
        let reason = serde_json::from_str::<serde_json::Value>(&enrolled.1).ok()
            .and_then(|value| value.get("error").and_then(|error| error.as_str()).map(str::to_owned))
            .unwrap_or_else(|| format!("HTTP {}", enrolled.0));
        return Err(format!("Local hub enrollment refused: {reason}"));
    }
    send(method.into(), path.into(), body).await
}

/// Streams already running, keyed by hub base URL: one stream per hub, fanned out over Tauri's
/// event bus, or BOARD and FEED each open their own connection and every event renders twice.
pub(crate) static STREAMS: std::sync::Mutex<Option<std::collections::HashSet<String>>> =
    std::sync::Mutex::new(None);

#[tauri::command]
pub(crate) async fn start_stream(app: tauri::AppHandle, base: String) {
    use tauri::Emitter;
    let base = base.trim_end_matches('/').to_string();
    {
        let mut g = lock_or_recover(&STREAMS);
        let set = g.get_or_insert_with(std::collections::HashSet::new);
        if !set.insert(base.clone()) {
            return;
        } // already streaming this hub
    }
    tauri::async_runtime::spawn(async move {
        let event_base = base.clone();
        let connect_base = base.clone();
        let owner = match identity::resolve_owner(&base).await {
            Ok(owner) => owner,
            Err(error) => {
                eprintln!("Hub stream: {error}");
                if let Some(streams) = lock_or_recover(&STREAMS).as_mut() { streams.remove(&base); }
                return;
            }
        };
        identity::stream(&owner, &base, move |data| {
            remote::stream_event(&event_base, &data);
            // Streams outlive project switches and share one webview channel.
            // A release from another hub must never wake a same-named local project.
            if data.contains("capture") {
                if let Ok(event) = serde_json::from_str::<serde_json::Value>(&data) {
                    let released = event["type"] == "capture.approved"
                        || (event["source"] == "capture" && event["needsApproval"] == false);
                    if released {
                        let project = event["project"].as_str().unwrap_or_default();
                        if identity::hub_for_project(project).trim_end_matches('/') != event_base {
                            return;
                        }
                    }
                }
            }
            let _ = app.emit("hub-event", data);
        }, move || remote::stream_connected(&connect_base))
        .await;
    });
}

/// The PATH a terminal would have. A Finder-launched app inherits a bare PATH, so every brew/npm/
/// cargo CLI is invisible to what we spawn; the login shell's answer wins, then the usual roots.
pub(crate) fn terminal_path() -> String {
    // one login shell per app run: every CLI spawn asked for it, about 60 shells a minute
    static PATH: Memory = Memory::new();
    PATH.path(resolve_terminal_path)
}

fn resolve_terminal_path(limit: Duration) -> Answer {
    let home = std::env::var("HOME").unwrap_or_default();
    let mut parts: Vec<String> = Vec::new();
    let mut push = |raw: &str| {
        for p in raw.split(':') {
            let p = p.trim();
            if !p.is_empty() && !parts.iter().any(|q| q == p) {
                parts.push(p.to_string());
            }
        }
    };

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
    // -lic so rc files that set PATH are read. Take the LAST line: a noisy profile may print a
    // banner first, and a banner silently swallowing the PATH is exactly this bug again.
    let asked = std::process::Command::new(&shell)
        .arg("-lic")
        .arg("printf '%s' \"$PATH\"")
        .output_within(limit);
    let late = asked.as_ref().is_err_and(|error| error.kind() == std::io::ErrorKind::TimedOut);
    if let Ok(out) = asked {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some(line) = text.lines().filter(|l| l.contains('/')).next_back() {
                push(line);
            }
        }
    }
    for p in [
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
        "/usr/local/bin",
        &format!("{home}/.local/bin"),
        &format!("{home}/.bun/bin"),
        &format!("{home}/.cargo/bin"),
        &format!("{home}/.volta/bin"),
    ] {
        push(p);
    }
    push(&std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin:/usr/sbin:/sbin".to_string()));
    let path = parts.join(":");
    if late { Answer::Late(path) } else { Answer::Known(path) }
}

/// Run the installed Trantor CLI and hand back its JSON stdout. TRANTOR_ROOT deliberately changes
/// this same resolver for every app-spawned Trantor command; no command chooses its own checkout.
pub(crate) async fn run_cli_json(args: &[&str]) -> Result<String, String> {
    run_cli_json_at(args, None).await
}

fn cli_exit(code: Option<i32>, spawned: bool) -> String {
    if !spawned {
        return "not-spawned".to_string();
    }
    code.map_or_else(|| "terminated-by-signal".to_string(), |code| code.to_string())
}

fn cli_failure_trace(command: &str, code: Option<i32>, spawned: bool, stderr: &str) -> String {
    format!("cli FAILED command={command} exit={} stderr={stderr:?}", cli_exit(code, spawned))
}

fn trace_cli_failure(command: &str, code: Option<i32>, spawned: bool, stderr: &str) {
    crate::changes::trace(cli_failure_trace(command, code, spawned, stderr));
}

fn cli_error_reason(command: &str, code: Option<i32>, spawned: bool, stdout: &str, stderr: &str) -> String {
    let detail = if stderr.trim().is_empty() { stdout.trim() } else { stderr.trim() };
    if !detail.is_empty() {
        return detail.to_string();
    }
    let exit = match (spawned, code) {
        (false, _) => "was not spawned".to_string(),
        (true, Some(code)) => format!("exited {code}"),
        (true, None) => "was terminated by a signal".to_string(),
    };
    format!("{command} {exit} without an error message")
}

fn trace_workspace_cli(args: &[&str]) -> bool {
    args.first().is_some_and(|arg| matches!(*arg, "up" | "down" | "swap" | "seat-why"))
}

pub(crate) async fn run_cli_json_at(args: &[&str], project: Option<&str>) -> Result<String, String> {
    let traced = trace_workspace_cli(args);
    let command = if traced { trantor_cli::shell_command(args) } else { args.join(" ") };
    let mut cmd = trantor_cli::async_command();
    if let Some(project) = project {
        let dir = match project_dir(project) {
            Some(dir) => dir,
            None => {
                let error = format!("No local checkout for {project}");
                if traced {
                    trace_cli_failure(&command, None, false, &error);
                }
                return Err(error);
            }
        };
        cmd.current_dir(&dir).env("PWD", &dir).env("RELAY_PROJECT", project);
    }
    cmd.args(args);
    let out = match cmd.output().await {
        Ok(out) => out,
        Err(error) => {
            let error = error.to_string();
            if traced {
                trace_cli_failure(&command, None, false, &error);
                return Err(cli_error_reason(&command, None, false, "", &error));
            }
            return Err(format!("{command}: {error}"));
        }
    };
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if traced && (!out.status.success() || stdout.is_empty()) {
        trace_cli_failure(&command, out.status.code(), true, &stderr);
    }
    if stdout.is_empty() {
        if traced {
            return Err(cli_error_reason(&command, out.status.code(), true, "", &stderr));
        }
        return Err(stderr);
    }
    Ok(stdout)
}

/// Run the EXISTING doctor engine and hand back its JSON.
#[tauri::command]
pub(crate) async fn doctor() -> Result<String, String> {
    run_cli_json(&["doctor", "--json"]).await
}

/// The release-owned CLI minimum is captured at build time from package.json.
/// The app probes it at launch and Accounts probes it again before using provider commands.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrantorCliCompatibility {
    pub(crate) installed: Option<String>,
    pub(crate) minimum: &'static str,
    pub(crate) compatible: bool,
    pub(crate) reason: Option<String>,
}

pub(crate) fn cli_compatibility(installed: Option<&str>) -> TrantorCliCompatibility {
    let reason = trantor_cli::incompatibility_reason(installed);
    let compatible = reason.is_none();
    let installed = installed.map(str::to_string);
    TrantorCliCompatibility {
        installed,
        minimum: trantor_cli::MIN_VERSION,
        compatible,
        reason,
    }
}

#[tauri::command]
pub(crate) async fn trantor_cli_compatibility() -> TrantorCliCompatibility {
    let installed = trantor_cli::version().await;
    cli_compatibility(installed.as_deref())
}

#[cfg(test)]
mod cli_compatibility_tests {
    use super::*;

    #[test]
    fn installed_version_is_checked_against_the_rust_owned_minimum() {
        let old = cli_compatibility(Some("0.18.46"));
        assert!(!old.compatible);
        assert_eq!(old.minimum, trantor_cli::MIN_VERSION);
        let reason = old.reason.unwrap();
        assert!(reason.contains("trantor CLI 0.18.46 is older"), "{reason}");
        assert!(reason.contains(&format!("npm i -g trantor@{}", trantor_cli::MIN_VERSION)), "{reason}");
        assert!(cli_compatibility(Some(trantor_cli::MIN_VERSION)).compatible);
        assert!(cli_compatibility(Some("99.0.0")).compatible);
    }

    #[test]
    fn exact_cli_tracing_is_limited_to_workspace_seat_commands() {
        assert!(trace_workspace_cli(&["up", "kimi", "--json"]));
        assert!(trace_workspace_cli(&["down", "kimi", "--json"]));
        assert!(trace_workspace_cli(&["swap", "kimi", "codex", "--json"]));
        assert!(trace_workspace_cli(&["seat-why", "kimi", "--json"]));
        assert!(!trace_workspace_cli(&["provider", "verify", "kimi", "--key", "secret", "--json"]));
        assert!(!trace_workspace_cli(&["doctor", "--json"]));
    }

    #[test]
    fn failed_cli_trace_preserves_the_command_exit_and_exact_stderr() {
        assert_eq!(
            cli_failure_trace("'node' '/srv/example/trantor/bin/cli.mjs' 'up' 'kimi' '--json'", Some(1), true, "auth failed\nrun kimi login\n"),
            "cli FAILED command='node' '/srv/example/trantor/bin/cli.mjs' 'up' 'kimi' '--json' exit=1 stderr=\"auth failed\\nrun kimi login\\n\""
        );
        assert_eq!(
            cli_failure_trace("'trantor' 'up' 'kimi'", None, false, "spawn failed"),
            "cli FAILED command='trantor' 'up' 'kimi' exit=not-spawned stderr=\"spawn failed\""
        );
        assert_eq!(
            cli_failure_trace("'trantor' 'up' 'kimi'", None, true, ""),
            "cli FAILED command='trantor' 'up' 'kimi' exit=terminated-by-signal stderr=\"\""
        );
    }

    #[test]
    fn failed_cli_reason_prefers_stderr_and_never_returns_blank() {
        assert_eq!(
            cli_error_reason("trantor up kimi", Some(1), true, "diagnostic stdout", "kimi login required\n"),
            "kimi login required"
        );
        assert_eq!(
            cli_error_reason("trantor up kimi", Some(1), true, "", ""),
            "trantor up kimi exited 1 without an error message"
        );
        assert_eq!(
            cli_error_reason("trantor up kimi", None, false, "", ""),
            "trantor up kimi was not spawned without an error message"
        );
    }
}

/// #6390 — the provider registry's frozen status contract (lib/providers.mjs →
/// `trantor provider status --json`): state + reason per provider, "connected" = a LIVE usage
/// call succeeded, never "file exists". The Accounts pane renders exactly this JSON; the CLI is
/// its only renderer, same rule as doctor above.
#[tauri::command]
pub(crate) async fn provider_status() -> Result<String, String> {
    trantor_cli::require_compatible().await?;
    run_cli_json(&["provider", "status", "--json"]).await
}

/// #6390 — the pre-save verify seam #6391 asked for: run the registry's own probe against a
/// CANDIDATE key and return the row, writing NOTHING anywhere. The pane can tell the operator a
/// key is live BEFORE `provider add --key` commits it to ~/.agent-bus/.env.
#[tauri::command]
pub(crate) async fn provider_verify(name: String, key: String) -> Result<String, String> {
    trantor_cli::require_compatible().await?;
    run_cli_json(&["provider", "verify", &name, "--key", &key, "--json"]).await
}

#[tauri::command]
pub(crate) async fn agent_settings_status() -> Result<String, String> {
    trantor_cli::require_compatible().await?;
    run_cli_json(&["agent-settings", "status", "--json"]).await
}

#[tauri::command]
pub(crate) async fn agent_settings_set_enabled(id: String, enabled: bool) -> Result<String, String> {
    trantor_cli::require_compatible().await?;
    run_cli_json(&[
        "agent-settings",
        "set-enabled",
        &id,
        if enabled { "true" } else { "false" },
        "--json",
    ])
    .await
}

#[tauri::command]
pub(crate) async fn agent_settings_set_default(id: Option<String>) -> Result<String, String> {
    trantor_cli::require_compatible().await?;
    run_cli_json(&[
        "agent-settings",
        "set-default",
        id.as_deref().unwrap_or("auto"),
        "--json",
    ])
    .await
}

/// Where a project's code lives on THIS machine: the resolved projects root, a per-project
/// folder override, then bounded Claude transcript records. Renames answer by recorded id.
/// Returns None when the repo simply isn't here — a card can reference code on another
/// operator's machine and the UI degrades to text.
pub(crate) fn project_dir(project: &str) -> Option<std::path::PathBuf> {
    crate::projects_folder::project_dir(project)
}

#[cfg(test)]
mod local_enrollment_tests {
    use super::*;
    use std::future::ready;

    const UNKNOWN: &str = r#"{"error":"unknown identity"}"#;

    #[tokio::test]
    async fn enrolls_loopback_owner_and_replays_exact_request_once() {
        for base in ["http://127.0.0.1:4477", "http://localhost:4477/", "http://[::1]:4477"] {
            let mut calls = Vec::new();
            let result = request_with_local_enrollment("test-owner", base, "POST", "/balances?x=1", Some("{\"ts\":42}".into()),
                |method, path, body| {
                    calls.push((method, path, body));
                    ready(Ok(if calls.len() == 1 { (401, UNKNOWN.into()) } else { (200, "{}".into()) }))
                }).await.unwrap();
            assert_eq!(result.0, 200);
            assert_eq!(calls.len(), 3);
            assert_eq!(calls[0], calls[2]);
            assert_eq!((&*calls[1].0, &*calls[1].1), ("POST", "/enroll"));
            let payload: serde_json::Value = serde_json::from_str(calls[1].2.as_ref().unwrap()).unwrap();
            assert_eq!(payload, serde_json::json!({ "name": "test-owner", "kind": "human" }));
        }
    }

    #[tokio::test]
    async fn never_enrolls_remote_or_deceptive_hosts() {
        for base in ["https://example.com", "http://127.0.0.1.example.com", "http://localhost@example.com", "http://example.com/?localhost", "http://0.0.0.0:4477", "file://localhost", "http://127.0.0.1:4477/proxy", "not a url"] {
            let mut count = 0;
            let response = request_with_local_enrollment("test-owner", base, "GET", "/balances", None,
                |_, _, _| { count += 1; ready(Ok((401, UNKNOWN.into()))) }).await.unwrap();
            assert_eq!(response.0, 401, "{base}");
            assert_eq!(count, 1, "{base}");
        }
    }

    #[tokio::test]
    async fn leaves_success_and_other_auth_failures_untouched() {
        for (status, body) in [(200, "{}"), (403, UNKNOWN), (401, r#"{"error":"bad signature"}"#), (401, "unknown identity")] {
            let mut count = 0;
            let response = request_with_local_enrollment("test-owner", "http://127.0.0.1:4477", "GET", "/balances", None,
                |_, _, _| { count += 1; ready(Ok((status, body.into()))) }).await.unwrap();
            assert_eq!(response, (status, body.into()));
            assert_eq!(count, 1);
        }
    }

    #[tokio::test]
    async fn enrollment_refusal_is_visible_and_does_not_replay() {
        let mut count = 0;
        let error = request_with_local_enrollment("test-owner", "http://127.0.0.1:4477", "GET", "/balances", None,
            |_, _, _| {
                count += 1;
                ready(Ok(if count == 1 { (401, UNKNOWN.into()) } else { (403, r#"{"error":"tofu enrollment refused"}"#.into()) }))
            }).await.unwrap_err();
        assert_eq!(count, 2);
        assert!(error.contains("tofu enrollment refused"));
    }

    #[tokio::test]
    async fn retry_failure_never_loops() {
        let mut count = 0;
        let response = request_with_local_enrollment("test-owner", "http://127.0.0.1:4477", "GET", "/balances", None,
            |_, _, _| {
                count += 1;
                ready(Ok(if count == 2 { (200, "{}".into()) } else { (401, UNKNOWN.into()) }))
            }).await.unwrap();
        assert_eq!(count, 3);
        assert_eq!(response.0, 401);
    }

    #[tokio::test]
    async fn transport_failure_does_not_enroll() {
        let mut count = 0;
        let error = request_with_local_enrollment("test-owner", "http://127.0.0.1:4477", "GET", "/balances", None,
            |_, _, _| { count += 1; ready(Err("connection refused".into())) }).await.unwrap_err();
        assert_eq!(count, 1);
        assert_eq!(error, "connection refused");
    }
}

#[cfg(test)]
mod terminal_path_tests {
    #[test]
    fn terminal_path_runs_the_login_shell_once_per_app_run() {
        let first = super::terminal_path();
        let started = std::time::Instant::now();
        for _ in 0..50 {
            assert_eq!(super::terminal_path(), first);
        }
        assert!(started.elapsed() < std::time::Duration::from_millis(50), "{:?}", started.elapsed());
    }
}

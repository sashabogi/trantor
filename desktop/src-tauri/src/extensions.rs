//! The Extensions screen's inventory: `trantor extensions --json` through the app's one CLI
//! resolver, parsed here so the UI gets JSON or a typed reason.
use std::time::Duration;

/// The first CLI release that carries `trantor extensions`.
pub(crate) const EXTENSIONS_MIN_VERSION: &str = "0.18.167";
const TIMEOUT: Duration = Duration::from_secs(25);
/// The CLI's usage banner: an older CLI prints it, exit 0, for a command it does not know.
const USAGE_BANNER: &str = "the hub-world for AI agent crews";

#[derive(Debug, PartialEq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(crate) enum ExtensionsError {
    /// The installed CLI predates the command; the UI says to update and names the version.
    CliTooOld { installed: Option<String>, needs: &'static str },
    /// The command ran past its cap and was killed.
    Timeout { seconds: u64 },
    /// Anything else, with the CLI's own words.
    Failed { message: String },
}

fn args_for(project_dir: Option<&str>, health: bool) -> Vec<String> {
    let mut args = vec!["extensions".to_string(), "--json".to_string()];
    if let Some(dir) = project_dir {
        args.push("--project".to_string());
        args.push(dir.to_string());
    }
    if health {
        args.push("--health".to_string());
    }
    args
}

/// What one finished run means. `None` asks the caller to probe the installed version.
fn classify(stdout: &str, stderr: &str) -> Result<serde_json::Value, Option<ExtensionsError>> {
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(stdout.trim()) {
        if value.get("schema").and_then(serde_json::Value::as_u64) == Some(1) {
            return Ok(value);
        }
        let schema = value.get("schema").map_or_else(|| "none".to_string(), ToString::to_string);
        return Err(Some(ExtensionsError::Failed { message: format!("trantor extensions printed schema {schema}; this app reads schema 1") }));
    }
    let unknown = stdout.contains(USAGE_BANNER) || stderr.to_ascii_lowercase().contains("unknown command");
    if unknown {
        return Err(None);
    }
    let detail = if stderr.trim().is_empty() { stdout.trim() } else { stderr.trim() };
    let message = if detail.is_empty() { "trantor extensions printed nothing".to_string() } else { detail.chars().take(600).collect() };
    Err(Some(ExtensionsError::Failed { message }))
}

async fn run(project: Option<String>, health: bool) -> Result<serde_json::Value, ExtensionsError> {
    let dir = project.as_deref().and_then(crate::hub::project_dir);
    let dir_text = dir.as_ref().map(|d| d.to_string_lossy().into_owned());
    let mut cmd = crate::trantor_cli::async_command();
    if let Some(dir) = &dir {
        cmd.current_dir(dir);
    }
    cmd.args(args_for(dir_text.as_deref(), health)).kill_on_drop(true);
    let out = match tokio::time::timeout(TIMEOUT, cmd.output()).await {
        Err(_) => return Err(ExtensionsError::Timeout { seconds: TIMEOUT.as_secs() }),
        Ok(Err(error)) => return Err(ExtensionsError::Failed { message: format!("trantor extensions could not start: {error}") }),
        Ok(Ok(out)) => out,
    };
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    match classify(&stdout, &stderr) {
        Ok(value) => Ok(value),
        Err(Some(error)) => Err(error),
        Err(None) => Err(ExtensionsError::CliTooOld { installed: crate::trantor_cli::version().await, needs: EXTENSIONS_MIN_VERSION }),
    }
}

/// The task boundary turns a panic into a typed error the UI can show (doctrine 8): an async
/// command's panic would otherwise leave the JS promise pending forever.
async fn guarded<F>(work: F) -> Result<serde_json::Value, ExtensionsError>
where
    F: std::future::Future<Output = Result<serde_json::Value, ExtensionsError>> + Send + 'static,
{
    match tokio::spawn(work).await {
        Ok(result) => result,
        Err(join) if join.is_panic() => {
            let message = crate::app::panic_payload_message(&*join.into_panic());
            crate::app::append_panic_log(&message, "extensions_inventory", "");
            Err(ExtensionsError::Failed { message: format!("reading extensions crashed: {message}") })
        }
        Err(join) => Err(ExtensionsError::Failed { message: format!("reading extensions was cancelled: {join}") }),
    }
}

#[tauri::command]
pub(crate) async fn extensions_inventory(project: Option<String>, health: Option<bool>) -> Result<serde_json::Value, ExtensionsError> {
    guarded(run(project, health.unwrap_or(false))).await
}

#[derive(serde::Deserialize)]
pub(crate) struct ActionArgs {
    operation: String,
    name: String,
    project: Option<String>,
    harness: Option<String>,
    scope: Option<String>,
    command: Option<Vec<String>>,
    url: Option<String>,
    transport: Option<String>,
}

fn action_args(kind: &str, args: &ActionArgs, project_dir: Option<&str>) -> Result<Vec<String>, ExtensionsError> {
    let valid = match kind {
        "plugin" => matches!(args.operation.as_str(), "enable" | "disable" | "install"),
        "mcp" => matches!(args.operation.as_str(), "add" | "remove" | "login"),
        _ => false,
    };
    if !valid {
        return Err(ExtensionsError::Failed { message: "Unknown extension action".into() });
    }
    let mut argv = vec!["extensions".into(), kind.into(), args.operation.clone(), args.name.clone(), "--json".into()];
    for (flag, value) in [("--project", project_dir), ("--harness", args.harness.as_deref()),
        ("--scope", args.scope.as_deref()), ("--url", args.url.as_deref()), ("--transport", args.transport.as_deref())] {
        if let Some(value) = value { argv.extend([flag.into(), value.into()]); }
    }
    if let Some(command) = &args.command {
        argv.push("--".into());
        argv.extend(command.iter().cloned());
    }
    Ok(argv)
}

async fn run_action(kind: String, args: ActionArgs) -> Result<serde_json::Value, ExtensionsError> {
    let dir = args.project.as_deref().and_then(crate::hub::project_dir);
    if args.project.is_some() && dir.is_none() {
        return Err(ExtensionsError::Failed { message: "The selected project has no local directory".into() });
    }
    let dir_text = dir.as_ref().map(|d| d.to_string_lossy().into_owned());
    let argv = action_args(&kind, &args, dir_text.as_deref())?;
    let mut cmd = crate::trantor_cli::async_command();
    if let Some(dir) = dir { cmd.current_dir(dir); }
    cmd.args(argv).kill_on_drop(true);
    // Login also rechecks health (20 seconds); leave time for the CLI to return its error.
    let timeout = Duration::from_secs(if args.operation == "login" { 150 } else { 130 });
    let out = match tokio::time::timeout(timeout, cmd.output()).await {
        Err(_) => return Err(ExtensionsError::Timeout { seconds: timeout.as_secs() }),
        Ok(Err(error)) => return Err(ExtensionsError::Failed { message: format!("Extension action could not start: {error}") }),
        Ok(Ok(out)) => out,
    };
    if !out.status.success() {
        return Err(ExtensionsError::Failed { message: String::from_utf8_lossy(&out.stderr).chars().take(600).collect() });
    }
    let value: serde_json::Value = serde_json::from_slice(&out.stdout)
        .map_err(|_| ExtensionsError::Failed { message: "Extension action did not return an inventory row. Update the Trantor CLI.".into() })?;
    if value.get("id").and_then(serde_json::Value::as_str).is_none() {
        return Err(ExtensionsError::Failed { message: "Extension action returned no inventory row".into() });
    }
    Ok(value)
}

#[tauri::command]
pub(crate) async fn extensions_action(kind: String, args: ActionArgs) -> Result<serde_json::Value, ExtensionsError> {
    guarded(run_action(kind, args)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actions_preserve_command_boundaries_and_project_scope() {
        let args: ActionArgs = serde_json::from_value(serde_json::json!({
            "operation": "add", "name": "example", "harness": "claude", "scope": "project",
            "command": ["/path with spaces/server", "--json", "$(literal)"]
        })).unwrap();
        assert_eq!(action_args("mcp", &args, Some("/checkout with spaces")).unwrap(), [
            "extensions", "mcp", "add", "example", "--json", "--project", "/checkout with spaces",
            "--harness", "claude", "--scope", "project", "--", "/path with spaces/server", "--json", "$(literal)"
        ]);
        assert!(action_args("shell", &args, None).is_err());
    }

    #[test]
    fn actions_build_plugin_remove_and_url_arguments() {
        for operation in ["enable", "disable", "install"] {
            let args: ActionArgs = serde_json::from_value(serde_json::json!({ "operation": operation, "name": "x@official" })).unwrap();
            assert_eq!(action_args("plugin", &args, None).unwrap(), ["extensions", "plugin", operation, "x@official", "--json"]);
            assert!(action_args("mcp", &args, None).is_err());
        }
        let args: ActionArgs = serde_json::from_value(serde_json::json!({ "operation": "add", "name": "x", "harness": "claude", "scope": "user", "url": "https://x.test/mcp", "transport": "sse" })).unwrap();
        assert_eq!(action_args("mcp", &args, None).unwrap(), ["extensions", "mcp", "add", "x", "--json", "--harness", "claude", "--scope", "user", "--url", "https://x.test/mcp", "--transport", "sse"]);
        let args: ActionArgs = serde_json::from_value(serde_json::json!({ "operation": "remove", "name": "x", "harness": "claude", "scope": "local" })).unwrap();
        assert_eq!(action_args("mcp", &args, None).unwrap(), ["extensions", "mcp", "remove", "x", "--json", "--harness", "claude", "--scope", "local"]);
    }

    #[test]
    fn login_keeps_plugin_name_and_omits_scope() {
        let args: ActionArgs = serde_json::from_value(serde_json::json!({
            "operation": "login", "name": "plugin:tools:supabase", "harness": "claude"
        })).unwrap();
        assert_eq!(action_args("mcp", &args, None).unwrap(), [
            "extensions", "mcp", "login", "plugin:tools:supabase", "--json", "--harness", "claude"
        ]);
        assert!(action_args("plugin", &args, None).is_err());
    }

    #[test]
    fn args_carry_project_and_health_only_when_asked() {
        assert_eq!(args_for(None, false), ["extensions", "--json"]);
        assert_eq!(args_for(Some("/x/trantor"), true), ["extensions", "--json", "--project", "/x/trantor", "--health"]);
    }

    #[test]
    fn schema_one_json_is_returned_as_is() {
        let out = r#"{"schema":1,"mcp":[{"id":"claude:mcp:user:mobbin"}],"skills":[],"plugins":[],"errors":[]}"#;
        let value = classify(out, "").expect("schema 1 parses");
        assert_eq!(value["mcp"][0]["id"], "claude:mcp:user:mobbin");
    }

    #[test]
    fn an_old_cli_printing_its_usage_asks_for_the_version_probe() {
        let usage = "trantor — the hub-world for AI agent crews\n\n  trantor setup ...";
        assert_eq!(classify(usage, ""), Err(None));
        assert_eq!(classify("", "error: Unknown command extensions"), Err(None));
    }

    #[test]
    fn other_failures_and_other_schemas_keep_the_cli_words() {
        assert_eq!(classify("", "boom: EACCES"), Err(Some(ExtensionsError::Failed { message: "boom: EACCES".into() })));
        let Err(Some(ExtensionsError::Failed { message })) = classify(r#"{"schema":2}"#, "") else { panic!("schema 2 must fail") };
        assert!(message.contains("schema 2"), "{message}");
    }

    #[test]
    fn the_error_serializes_with_a_kind_tag_the_ui_switches_on() {
        let json = serde_json::to_value(ExtensionsError::CliTooOld { installed: Some("0.18.166".into()), needs: EXTENSIONS_MIN_VERSION }).expect("serializes");
        assert_eq!(json, serde_json::json!({ "kind": "cli-too-old", "installed": "0.18.166", "needs": EXTENSIONS_MIN_VERSION }));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_panic_inside_the_read_becomes_a_typed_error() {
        let _lock = crate::local_sessions::BUS_DIR_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let prior = std::env::var("AGENT_BUS_DIR").ok();
        let dir = std::env::temp_dir().join(format!("t14826-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("temp bus dir");
        unsafe { std::env::set_var("AGENT_BUS_DIR", &dir) };
        let hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let result = guarded(async { panic!("parser blew up") }).await;
        std::panic::set_hook(hook);
        match prior {
            Some(value) => unsafe { std::env::set_var("AGENT_BUS_DIR", value) },
            None => unsafe { std::env::remove_var("AGENT_BUS_DIR") },
        }
        let _ = std::fs::remove_dir_all(&dir);
        let Err(ExtensionsError::Failed { message }) = result else { panic!("a panic must not escape") };
        assert!(message.contains("parser blew up"), "{message}");
    }
}

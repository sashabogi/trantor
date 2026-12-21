use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use tauri::Emitter;

static JOBS: Mutex<Vec<String>> = Mutex::new(Vec::new());
static SETTINGS: Mutex<()> = Mutex::new(());

fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 100
        && value.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}
fn directory(project: &str) -> Result<PathBuf, String> {
    if !valid_id(project) { return Err("Invalid project id".into()); }
    Ok(crate::desktop_bus_dir().join("switches"))
}
fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}
fn read_json(path: &Path) -> Result<Value, String> {
    serde_json::from_str(&fs::read_to_string(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}
fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, value.to_string()).map_err(|e| e.to_string())?;
    fs::rename(tmp, path).map_err(|e| e.to_string())
}
fn command_args(project: &str, agent: &str, model: &str, id: &str) -> Result<Vec<String>, String> {
    if !valid_id(project) || !valid_id(id) || !valid_id(agent) || !agent.as_bytes()[0].is_ascii_alphanumeric() {
        return Err("Project and orchestrator agent id required".into());
    }
    if model.len() > 200 || model.chars().any(char::is_control) || model.starts_with('-') {
        return Err("Invalid starting model".into());
    }
    let mut args = vec!["switch".into(), project.into(), "--agent".into(), agent.into(), "--run-id".into(), id.into()];
    if !model.is_empty() { args.extend(["--model".into(), model.into()]); }
    Ok(args)
}
struct Job(String);
impl Drop for Job {
    fn drop(&mut self) { JOBS.lock().unwrap_or_else(|e| e.into_inner()).retain(|p| p != &self.0); }
}
fn reserve(project: &str) -> Result<Job, String> {
    let mut jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    if jobs.iter().any(|p| p == project) { return Err("already switching".into()); }
    jobs.push(project.into());
    Ok(Job(project.into()))
}

/// The app owns the child through completion. Dropping a webview never cancels a switch.
#[tauri::command]
pub(crate) fn orchestrator_switch_start(app: tauri::AppHandle, project: String, agent: String, model: String) -> Result<String, String> {
    let id = format!("{}-{:016x}", now(), rand::random::<u64>());
    let args = command_args(&project, &agent, &model, &id)?;
    let guard = reserve(&project)?;
    let dir = directory(&project)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    if let Ok(owner) = fs::read_link(dir.join(format!("{project}.lock"))) {
        if owner.to_string_lossy().parse::<i64>().is_ok_and(|pid| !process_gone(pid)) {
            return Err("already switching".into());
        }
    }
    let record_path = dir.join(format!("{project}-{id}.json"));
    let log_path = dir.join(format!("{project}-{id}.log"));
    let log = OpenOptions::new().create_new(true).append(true).open(log_path).map_err(|e| e.to_string())?;
    let mut record = json!({"id": id, "project": project, "agent": agent, "model": model,
        "startedAt": now(), "pid": std::process::id(), "stages": [], "result": null});
    write_json(&record_path, &record)?;
    let spawned = crate::trantor_cli::command().args(args).stdin(Stdio::null()).stdout(Stdio::piped())
        .stderr(Stdio::from(log.try_clone().map_err(|e| e.to_string())?)).spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => {
            record["result"] = json!({"ok": false, "reason": error.to_string()});
            record["finishedAt"] = json!(now());
            write_json(&record_path, &record)?;
            return Err(error.to_string());
        }
    };
    let stdout = child.stdout.take();
    std::thread::spawn(move || {
        let _guard = guard;
        let mut log = log;
        let mut result = None;
        if let Some(stdout) = stdout {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let _ = writeln!(log, "{line}");
                if let Ok(event) = serde_json::from_str::<Value>(&line) {
                    if event["type"] == "result" { result = Some(event); }
                    let _ = app.emit("orchestrator-switch-progress", &project);
                }
            }
        }
        let status = child.wait();
        let mut saved = read_json(&record_path).unwrap_or(record);
        if saved["result"].is_null() {
            saved["result"] = result.unwrap_or_else(|| json!({"ok": false,
                "reason": format!("Switch process ended without a result: {status:?}. Check the running agent before retrying.")}));
            saved["finishedAt"] = json!(now());
            let _ = write_json(&record_path, &saved);
        }
        let _ = app.emit("orchestrator-switch-progress", &project);
    });
    Ok(id)
}

fn process_gone(pid: i64) -> bool {
    if pid <= 0 || pid > i32::MAX as i64 { return true; }
    // SAFETY: signal zero only probes this recorded PID; it never signals or stops a process.
    unsafe { libc::kill(pid as i32, 0) == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) }
}
#[tauri::command]
pub(crate) fn orchestrator_switch_records(project: String) -> Result<Vec<Value>, String> {
    let dir = directory(&project)?;
    if !dir.exists() { return Ok(Vec::new()); }
    let mut records = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().and_then(|x| x.to_str()) != Some("json") { continue; }
        let mut record = read_json(&path)?;
        if record["project"] != project { continue; }
        if record["result"].is_null() && record["pid"].as_i64().is_some_and(process_gone) {
            record["result"] = json!({"ok": false, "reason": "Switch process is no longer running. Check the running agent before retrying."});
            record["finishedAt"] = json!(now());
            write_json(&path, &record)?;
        }
        records.push(record);
    }
    records.sort_by_key(|r| std::cmp::Reverse(r["startedAt"].as_u64().unwrap_or(0)));
    records.truncate(20);
    Ok(records)
}
#[tauri::command]
pub(crate) fn orchestrator_switch_log(project: String, id: String) -> Result<String, String> {
    if !valid_id(&id) { return Err("Invalid run id".into()); }
    let dir = directory(&project)?;
    let record = fs::read_to_string(dir.join(format!("{project}-{id}.json"))).map_err(|e| e.to_string())?;
    let log = fs::read_to_string(dir.join(format!("{project}-{id}.log"))).unwrap_or_default();
    Ok(format!("{record}\n{log}"))
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SwitchSettings {
    enabled: bool,
    ask: bool,
    #[serde(default)]
    models: BTreeMap<String, String>,
    #[serde(default, skip_serializing)]
    claude: Option<String>,
    #[serde(default, skip_serializing)]
    codex: Option<String>,
}
impl Default for SwitchSettings {
    fn default() -> Self { Self { enabled: true, ask: true, models: BTreeMap::new(), claude: None, codex: None } }
}
fn migrate_settings(mut settings: SwitchSettings) -> SwitchSettings {
    for (agent, model) in [("claude", settings.claude.take()), ("codex", settings.codex.take())] {
        if let Some(model) = model { settings.models.entry(agent.into()).or_insert(model); }
    }
    settings
}
fn preferences(dir: &Path, project: &str, settings: Option<SwitchSettings>) -> Result<SwitchSettings, String> {
    let path = dir.join(format!("{project}.json"));
    if let Some(settings) = settings {
        let settings = migrate_settings(settings);
        for (agent, model) in &settings.models { command_args(project, agent, model, "settings")?; }
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        write_json(&path, &serde_json::to_value(&settings).map_err(|e| e.to_string())?)?;
        return Ok(settings);
    }
    if !path.exists() { return Ok(SwitchSettings::default()); }
    serde_json::from_value(read_json(&path)?).map(migrate_settings).map_err(|e| e.to_string())
}
#[tauri::command]
pub(crate) fn orchestrator_switch_settings(project: String, settings: Option<SwitchSettings>) -> Result<SwitchSettings, String> {
    let dir = directory(&project)?.join("preferences");
    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    preferences(&dir, &project, settings)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn command_is_an_argument_vector_and_rejects_invalid_agents_and_paths() {
        assert_eq!(command_args("demo", "codex", "model-name", "run-1").unwrap(),
            ["switch", "demo", "--agent", "codex", "--run-id", "run-1", "--model", "model-name"]);
        for agent in ["../glm", "--help", ""] { assert!(command_args("demo", agent, "", "run").is_err()); }
        for project in ["../demo", "a/b", ""] { assert!(command_args(project, "claude", "", "run").is_err()); }
        assert!(command_args("demo", "claude", "--help", "run").is_err());
    }
    #[test]
    fn logical_provider_agents_are_forwarded_to_cli_validation() {
        for agent in ["kimi", "glm", "deepseek", "custom-provider"] {
            let args = command_args("demo", agent, "", "run").unwrap();
            assert_eq!(args[3], agent);
        }
    }
    #[test]
    fn legacy_models_migrate_without_overwriting_explicit_map_entries() {
        let legacy: SwitchSettings = serde_json::from_value(json!({
            "enabled": true, "ask": false, "claude": "legacy-claude", "codex": "legacy-codex",
            "models": {"codex": "chosen-codex", "glm": "chosen-glm"}
        })).unwrap();
        let migrated = migrate_settings(legacy);
        assert_eq!(migrated.models["claude"], "legacy-claude");
        assert_eq!(migrated.models["codex"], "chosen-codex");
        assert_eq!(migrated.models["glm"], "chosen-glm");
        let saved = serde_json::to_value(&migrated).unwrap();
        assert!(saved.get("claude").is_none() && saved.get("codex").is_none());
        let reopened: SwitchSettings = serde_json::from_value(saved).unwrap();
        assert_eq!(reopened.models, migrated.models);
        assert!(!reopened.ask);
    }
    #[test]
    fn a_second_job_is_refused_until_the_owned_job_finishes() {
        let first = reserve("switch-unit-test").unwrap();
        assert!(matches!(reserve("switch-unit-test"), Err(e) if e == "already switching"));
        drop(first);
        assert!(reserve("switch-unit-test").is_ok());
    }
    #[test]
    fn settings_are_persisted_per_project() {
        let dir = std::env::temp_dir().join(format!("switch-settings-{}", rand::random::<u64>()));
        let mut settings = preferences(&dir, "alpha", None).unwrap();
        assert!(settings.enabled && settings.ask);
        settings.ask = false;
        settings.models.insert("codex".into(), "chosen-model".into());
        preferences(&dir, "alpha", Some(settings)).unwrap();
        assert!(!preferences(&dir, "alpha", None).unwrap().ask);
        assert_eq!(preferences(&dir, "alpha", None).unwrap().models["codex"], "chosen-model");
        assert!(preferences(&dir, "beta", None).unwrap().ask);
        fs::remove_dir_all(dir).unwrap();
    }
}

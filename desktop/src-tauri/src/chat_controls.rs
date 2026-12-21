use super::ChatBinding;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::Stdio;
use std::time::Duration;

#[derive(Clone, Debug, serde::Serialize)]
pub(crate) struct ModelChoice {
    value: String,
    label: String,
}

fn reply(reader: &mut impl BufRead, id: u64) -> Result<Value, String> {
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).map_err(|e| e.to_string())? == 0 {
            return Err("Codex control connection closed; check that its app-server daemon is running".into());
        }
        let row: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
        if row["id"] != id { continue; }
        if let Some(error) = row.get("error") {
            return Err(error["message"].as_str().unwrap_or("Codex control failed").into());
        }
        return row.get("result").cloned().ok_or_else(|| "Codex returned no control result".into());
    }
}

fn write(writer: &mut impl Write, row: Value) -> Result<(), String> {
    writeln!(writer, "{row}").and_then(|_| writer.flush()).map_err(|e| e.to_string())
}

fn exchange(reader: &mut impl BufRead, input: &mut impl Write, method: &str, params: Value,
    current: impl FnOnce() -> bool) -> Result<Value, String> {
    write(input, json!({"id":1,"method":"initialize","params":{
        "clientInfo":{"name":"trantor","version":"1"},"capabilities":{"experimentalApi":true}}}))?;
    reply(reader, 1)?;
    write(input, json!({"method":"initialized"}))?;
    if !current() { return Err("Chat session changed".into()); }
    write(input, json!({"id":2,"method":method,"params":params}))?;
    reply(reader, 2)
}

// The proxy attaches to the running daemon; starting a second app-server would control a different
// thread runtime. Only our short-lived proxy process is stopped on completion or timeout.
fn codex(method: &str, params: Value, binding: &ChatBinding) -> Result<Value, String> {
    let mut child = crate::identity_env::command("codex")
        .args(["app-server", "proxy"]).env("PATH", crate::terminal_path())
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().map_err(|e| format!("Codex control: {e}"))?;
    let input = child.stdin.take();
    let output = child.stdout.take();
    let method = method.to_string();
    let binding = binding.clone();
    let (sender, receiver) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let run = || -> Result<Value, String> {
            let mut input = input.ok_or("Codex control stdin unavailable")?;
            let mut reader = BufReader::new(output.ok_or("Codex control stdout unavailable")?);
            exchange(&mut reader, &mut input, &method, params, || binding.current())
        };
        let _ = sender.send(run());
    });
    let result = receiver.recv_timeout(Duration::from_secs(10))
        .map_err(|_| "Codex control timed out; refresh the session before retrying".to_string());
    let _ = child.kill();
    let _ = child.wait();
    let _ = worker.join();
    result?
}

fn model_choices(raw: &Value) -> Result<Vec<ModelChoice>, String> {
    let rows = raw["data"].as_array().ok_or("Codex returned no model catalog")?;
    Ok(rows.iter().filter(|row| row["hidden"] != true).filter_map(|row| {
        Some(ModelChoice { value: row["model"].as_str()?.into(), label: row["displayName"].as_str()?.into() })
    }).collect())
}

pub(crate) fn models(binding: &ChatBinding) -> Result<Vec<ModelChoice>, String> {
    if !binding.current() { return Err("Chat session changed".into()); }
    match binding.agent.as_str() {
        "claude" => Ok([("default", "Default"), ("opus", "Opus"), ("fable", "Fable"), ("sonnet", "Sonnet")]
            .into_iter().map(|(value, label)| ModelChoice { value: value.into(), label: label.into() }).collect()),
        "codex" => {
            let mut choices = Vec::new();
            let mut cursor = Value::Null;
            loop {
                let raw = codex("model/list", json!({"cursor":cursor}), binding)?;
                choices.extend(model_choices(&raw)?);
                let next = raw["nextCursor"].clone();
                if next.is_null() { break; }
                if next == cursor { return Err("Codex model catalog repeated its cursor".into()); }
                cursor = next;
            }
            Ok(choices)
        }
        _ => Ok(Vec::new()),
    }
}

pub(crate) fn set_model(binding: &ChatBinding, value: &str) -> Result<(), String> {
    if !models(binding)?.iter().any(|choice| choice.value == value) {
        return Err("That model is not offered by this session".into());
    }
    if !binding.current() { return Err("Chat session changed".into()); }
    match binding.agent.as_str() {
        "codex" => { codex("thread/settings/update", json!({"threadId":binding.session_id,"model":value}), binding)?; }
        "claude" => {
            crate::settings::project_model_pick(binding.project.clone(), value.into())?;
            if !binding.current() { return Err("Chat session changed".into()); }
            let sent = crate::panes::deliver_prompt(&binding.pane, &format!("/model {value}"));
            if !matches!(sent.outcome, "delivered" | "sent") { return Err(sent.error.unwrap_or_else(|| sent.outcome.into())); }
        }
        _ => return Err("Model switching is unavailable for this agent".into()),
    }
    Ok(())
}

fn binding(target: &str) -> Result<ChatBinding, String> {
    let generation = target.strip_prefix("chat:").and_then(|s| s.parse().ok()).ok_or("No verified Chat session")?;
    crate::watchers::live_chat_binding(generation)
}

#[tauri::command]
pub(crate) async fn chat_models(target: String) -> Result<Vec<ModelChoice>, String> {
    tokio::task::spawn_blocking(move || models(&binding(&target)?)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn chat_model_set(app: tauri::AppHandle, target: String, model: String) -> Result<(), String> {
    let (bound, restore) = tokio::task::spawn_blocking(move || {
        let bound = binding(&target)?;
        let restore = if bound.agent == "claude" {
            Some(crate::project_model::ModelRestore::start(&crate::project_model::BASELINE, crate::project_model::home_dir())?)
        } else { None };
        set_model(&bound, &model)?;
        Ok::<_, String>((bound, restore))
    }).await.map_err(|e| e.to_string())??;
    let result = if bound.agent == "claude" && bound.seat == "orchestrator" {
        crate::startup_trust::wait_model(&app, &bound).await
    } else { Ok(()) };
    if let Some(restore) = restore {
        tokio::task::spawn_blocking(move || restore.finish()).await.map_err(|e| e.to_string())??;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_uses_cli_values_and_omits_hidden_models() {
        let list = model_choices(&json!({"data":[{"model":"cli-model", "displayName":"From CLI", "hidden":false},
            {"model":"hidden", "displayName":"Hidden", "hidden":true}]})).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].value, "cli-model");
        assert!(model_choices(&json!({})).is_err());
    }

    #[test]
    fn control_reply_skips_notifications_and_reports_errors() {
        let mut input = std::io::Cursor::new(b"{\"method\":\"notice\"}\n{\"id\":2,\"result\":{}}\n");
        assert_eq!(reply(&mut input, 2).unwrap(), json!({}));
        assert!(reply(&mut std::io::Cursor::new(b"{\"id\":2,\"error\":{\"message\":\"stale\"}}\n"), 2).unwrap_err().contains("stale"));
    }

    #[test]
    fn codex_model_update_names_the_bound_thread_and_rechecks_after_initialize() {
        let responses = b"{\"id\":1,\"result\":{}}\n{\"id\":2,\"result\":{}}\n";
        let mut wire = Vec::new();
        exchange(&mut std::io::Cursor::new(responses), &mut wire, "thread/settings/update",
            json!({"threadId":"bound-id","model":"cli-model"}), || true).unwrap();
        let sent: Vec<Value> = String::from_utf8(wire).unwrap().lines().map(|row| serde_json::from_str(row).unwrap()).collect();
        assert_eq!(sent[2]["method"], "thread/settings/update");
        assert_eq!(sent[2]["params"], json!({"threadId":"bound-id","model":"cli-model"}));
        let mut wire = Vec::new();
        assert!(exchange(&mut std::io::Cursor::new(responses), &mut wire, "thread/settings/update", json!({}), || false).is_err());
        assert!(!String::from_utf8(wire).unwrap().contains("thread/settings/update"));
    }
}

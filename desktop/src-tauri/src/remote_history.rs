//! Phone history is read from the local CLI only after the signed hub claim succeeds.
use super::{enabled, hub, hub_base, read_config, Hub, LiveHub};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    process::Stdio,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command, sync::Semaphore};

const CLI_TIMEOUT: Duration = Duration::from_secs(20);
const ANSWER_BYTES: usize = 255 * 1024;
// A show page may need trimming. Bound the pipe too, even for broken CLIs.
const SHOW_BYTES: usize = 8 * 1024 * 1024;
static READS: Semaphore = Semaphore::const_new(2);

pub(super) async fn listen(app: &tauri::AppHandle) {
    // Include hubs with no open projects. start_stream shares one connection per base.
    let bases = tokio::task::spawn_blocking(|| {
        let mut bases = HashSet::from([hub_base("")]);
        if let Ok(config) = read_config(&crate::desktop_bus_dir().join("config.json")) {
            if let Some(pins) = config["hubs"].as_object() {
                bases.extend(pins.keys().map(|project| hub_base(project)));
            }
        }
        bases
    })
    .await
    .unwrap_or_default();
    for base in bases {
        hub::start_stream(app.clone(), base).await;
    }
}

fn valid_project(project: &str) -> bool {
    project.len() <= 80
        && !project.contains("..")
        && project.starts_with(|c: char| c.is_ascii_alphanumeric())
        && project
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

pub(super) fn requested(base: &str, event: &Value) {
    let (Some(project), Some(id)) = (event["project"].as_str(), event["id"].as_str()) else {
        return;
    };
    if !valid_project(project) || id.is_empty() || id.len() > 80 {
        return;
    }
    let (base, project, id) = (base.to_owned(), project.to_owned(), id.to_owned());
    tauri::async_runtime::spawn(async move {
        if hub_base(&project) == base {
            answer(
                &LiveHub { base },
                &project,
                &id,
                enabled(),
                crate::trantor_cli::async_command,
                CLI_TIMEOUT,
                &READS,
            )
            .await;
        }
    });
}

fn argv(project: &str, request: &Value) -> Option<Vec<String>> {
    let op = request["op"].as_str()?;
    let max = if op == "show" { 100 } else { 50 };
    let limit = request["limit"].as_u64().unwrap_or(max);
    if !(1..=max).contains(&limit) {
        return None;
    }
    let mut args = vec![
        "history".into(),
        op.into(),
        "--project".into(),
        project.into(),
        "--limit".into(),
        limit.to_string(),
        "--json".into(),
    ];
    match op {
        "list" => {
            if let Some(before) = request["before"].as_str() {
                if before.starts_with('-') {
                    return None;
                }
                args.extend(["--before".into(), before.into()]);
            }
        }
        "show" => {
            let chat = request["chat"].as_str()?;
            if chat.is_empty() || chat.starts_with('-') {
                return None;
            }
            args.extend(["--chat".into(), chat.into()]);
            if let Some(around) = request["around"].as_u64() {
                args.extend(["--around".into(), around.to_string()]);
            }
        }
        "search" => {
            let query = request["query"].as_str()?;
            if query.trim().is_empty() {
                return None;
            }
            if query.starts_with('-') {
                args.push(format!("--query={query}"));
            } else {
                args.extend(["--query".into(), query.into()]);
            }
        }
        _ => return None,
    }
    if matches!(op, "list" | "search") && request["excludeSeats"] == true {
        args.push("--exclude-seats".into());
    }
    Some(args)
}

#[derive(Debug)]
enum CliFailure {
    Failed,
    UnsupportedSeatFilter,
}

fn refused_seat_filter(args: &[String], code: Option<i32>, stdout: &[u8], stderr: &[u8]) -> bool {
    const OLD_USAGE: &str = "History command failed. Check its arguments, local store access, and SQLite availability. trantor history list|show|search|forget --project <name> [--chat <id>] [--query <words>] [--around <turn>] [--limit n] [--before cursor] --json";
    // Old history parses arguments before opening storage; this flag always fails there.
    // Match its complete diagnostic, not the generic prefix shared with storage failures.
    args.last().is_some_and(|arg| arg == "--exclude-seats")
        && code == Some(1)
        && stdout.is_empty()
        && std::str::from_utf8(stderr).is_ok_and(|text| text.trim() == OLD_USAGE)
}

async fn read_cli(
    mut command: Command,
    args: &[String],
    cap: usize,
    deadline: tokio::time::Instant,
) -> Result<Value, CliFailure> {
    if tokio::time::Instant::now() >= deadline {
        return Err(CliFailure::Failed);
    }
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn().map_err(|_| CliFailure::Failed)?;
    let mut stdout = child.stdout.take().ok_or(CliFailure::Failed)?.take(cap as u64 + 1);
    let mut stderr = child.stderr.take().ok_or(CliFailure::Failed)?;
    let mut bytes = Vec::new();
    let mut diagnostic = Vec::new();
    let result = tokio::time::timeout_at(deadline, async {
        let (out, ()) = tokio::try_join!(
            stdout.read_to_end(&mut bytes),
            async {
                let mut chunk = [0; 1024];
                loop {
                    let count = stderr.read(&mut chunk).await?;
                    if count == 0 { break; }
                    let keep = count.min(4097 - diagnostic.len());
                    diagnostic.extend_from_slice(&chunk[..keep]);
                }
                Ok::<(), std::io::Error>(())
            },
        ).ok()?;
        if out > cap {
            return None;
        }
        child.wait().await.ok()
    })
    .await;
    let Ok(Some(status)) = result else {
        #[cfg(unix)]
        if let Some(pid) = child.id() {
            // SAFETY: the unreaped dispatcher owns this fresh group, including its history child.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
        let _ = child.kill().await;
        return Err(CliFailure::Failed);
    };
    if !status.success() {
        return Err(if refused_seat_filter(args, status.code(), &bytes, &diagnostic) {
            CliFailure::UnsupportedSeatFilter
        } else {
            CliFailure::Failed
        });
    }
    serde_json::from_slice(&bytes).map_err(|_| CliFailure::Failed)
}

fn fit(request: &Value, mut value: Value) -> Option<Value> {
    if value["enabled"] == false && value["message"].is_string() {
        return (serde_json::to_vec(&value).ok()?.len() <= ANSWER_BYTES).then_some(value);
    }
    if !value["indexing"].is_boolean() || !value["total"].is_u64() {
        return None;
    }
    match request["op"].as_str()? {
        "list" if value["chats"].is_array() => Some(value),
        "search" if value["hits"].is_array() => Some(value),
        "show" if value["chat"] == request["chat"] => {
            let center = request["around"].as_u64().unwrap_or(1);
            let mut size = serde_json::to_vec(&value).ok()?.len();
            let turns = value["turns"].as_array_mut()?;
            if turns.len() > 100 {
                return None;
            }
            while size > ANSWER_BYTES {
                if turns.len() < 2 {
                    return None;
                }
                let distance = |turn: &Value| turn["turn"].as_u64().map(|n| n.abs_diff(center));
                let last = turns.len() - 1;
                let index = if distance(&turns[0])? > distance(&turns[last])? {
                    0
                } else {
                    last
                };
                size -= serde_json::to_vec(&turns.remove(index)).ok()?.len() + 1;
            }
            Some(value)
        }
        _ => None,
    }
}

async fn answer(
    hub: &impl Hub,
    project: &str,
    id: &str,
    on: &AtomicBool,
    mut command: impl FnMut() -> Command,
    timeout: Duration,
    reads: &Semaphore,
) {
    if !on.load(Ordering::SeqCst) {
        return;
    }
    let Ok((200, claim)) = hub
        .request("POST", "/phone/history/claim", Some(json!({"id":id})))
        .await
    else {
        return;
    };
    let request = &claim["request"];
    let result = async {
        if request["project"] != project || request["id"] != id {
            return None;
        }
        let args = argv(project, request)?;
        let deadline = tokio::time::Instant::now() + timeout;
        let _slot = tokio::time::timeout_at(deadline, reads.acquire())
            .await
            .ok()?
            .ok()?;
        if !on.load(Ordering::SeqCst) {
            return None;
        }
        let cap = if request["op"] == "show" {
            SHOW_BYTES
        } else {
            ANSWER_BYTES
        };
        let value = match read_cli(command(), &args, cap, deadline).await {
            Ok(value) => value,
            Err(CliFailure::UnsupportedSeatFilter)
                if on.load(Ordering::SeqCst) && tokio::time::Instant::now() < deadline =>
            {
                let legacy = &args[..args.len() - 1];
                read_cli(command(), legacy, cap, deadline).await.ok()?
            }
            Err(_) => return None,
        };
        fit(request, value)
    }
    .await;
    let failed = || json!({"id":id, "status":"no-answer"});
    let body = match result {
        Some(value) if on.load(Ordering::SeqCst) => json!({"id":id, "answer":value}),
        _ => failed(),
    };
    // A mismatched CLI schema is a failure too. Never surface the hub's error text.
    if let Ok((400 | 413, _)) = hub
        .request("POST", "/phone/history/answer", Some(body))
        .await
    {
        let _ = hub
            .request("POST", "/phone/history/answer", Some(failed()))
            .await;
    }
}

#[tauri::command]
pub(crate) async fn history_search(
    project: String,
    query: String,
    limit: Option<u64>,
) -> Result<String, String> {
    search(&project, &query, limit, crate::trantor_cli::async_command, CLI_TIMEOUT, &READS).await
}

async fn search(
    project: &str,
    query: &str,
    limit: Option<u64>,
    command: impl FnOnce() -> Command,
    timeout: Duration,
    reads: &Semaphore,
) -> Result<String, String> {
    let failure = "The conversations could not be searched.";
    if !valid_project(project) {
        return Err("Open a project first.".into());
    }
    let request = json!({"op":"search", "query":query, "limit":limit.unwrap_or(50)});
    let args = argv(project, &request).ok_or(failure)?;
    let deadline = tokio::time::Instant::now() + timeout;
    let _slot = tokio::time::timeout_at(deadline, reads.acquire())
        .await.map_err(|_| failure)?.map_err(|_| failure)?;
    // Local reads do not depend on the phone's permission switch or a hub claim.
    let value = read_cli(command(), &args, ANSWER_BYTES, deadline).await.map_err(|_| failure)?;
    let value = fit(&request, value).ok_or(failure)?;
    Ok(value.to_string())
}

#[tauri::command]
pub(crate) async fn history_forget(project: String) -> Result<(), String> {
    if !valid_project(&project) {
        return Err("Open a project first.".into());
    }
    forget(crate::trantor_cli::async_command(), &project).await
}

async fn forget(mut command: Command, project: &str) -> Result<(), String> {
    let _work = crate::slow_work::begin("deleting saved chats");
    let failure = "Could not delete saved chats on this Mac.";
    let output = command
        .args(["history", "forget", "--project", project, "--json"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .await
        .map_err(|_| failure)?;
    let result: Value = serde_json::from_slice(&output.stdout).map_err(|_| failure)?;
    if output.status.success() && (result["forgotten"].is_u64() || result["enabled"] == false) {
        Ok(())
    } else {
        Err(failure.into())
    }
}

#[cfg(test)]
#[path = "remote_history_tests.rs"]
mod tests;

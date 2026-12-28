use std::process::Stdio;
use tauri::Emitter;
use tauri_plugin_dialog::DialogExt;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

pub(crate) fn progress(app: &tauri::AppHandle, project: &str, step: &str, state: &str, detail: Option<String>) {
    let _ = app.emit("genesis-progress", serde_json::json!({ "project": project, "step": step, "state": state, "detail": detail }));
}

#[tauri::command]
pub(crate) async fn genesis_choose_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        app.dialog().file().blocking_pick_folder().map(|p| p.into_path()
            .map(|p| p.to_string_lossy().into_owned()).map_err(|e| e.to_string())).transpose()
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn genesis_choose_file(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        app.dialog().file().blocking_pick_file().map(|p| p.into_path()
            .map(|p| p.to_string_lossy().into_owned()).map_err(|e| e.to_string())).transpose()
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn genesis_inspect(folder: String) -> Result<serde_json::Value, String> {
    crate::trantor_cli::require_compatible().await?;
    let mut cmd = crate::trantor_cli::async_command();
    cmd.args(["new", "--inspect", &folder, "--json"]).kill_on_drop(true);
    let output = tokio::time::timeout(std::time::Duration::from_secs(10), crate::run_command_output(cmd, "Look at folder"))
        .await.map_err(|_| "Looking at this folder took too long. Try again.".to_string())??;
    serde_json::from_str(&output.0).map_err(|e| format!("Could not read the folder details: {e}"))
}

pub(crate) async fn create(app: &tauri::AppHandle, args: Vec<String>) -> Result<String, String> {
    // An older CLI ignores --folder and would put the project somewhere else.
    crate::trantor_cli::require_compatible().await?;
    let mut command = crate::trantor_cli::async_command();
    command.args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let stdout = child.stdout.take().ok_or("Could not read project creation output.")?;
    let stderr = child.stderr.take().ok_or("Could not read project creation progress.")?;
    let output = async {
        let out = async {
            let mut bytes = Vec::new();
            stdout.take(1024 * 1024).read_to_end(&mut bytes).await?;
            Ok::<_, std::io::Error>(String::from_utf8_lossy(&bytes).into_owned())
        };
        let err = async {
            let mut lines = BufReader::new(stderr).lines();
            let mut errors = String::new();
            while let Some(line) = lines.next_line().await? {
                if let Some(json) = line.strip_prefix("genesis-progress ") {
                    if let Ok(event) = serde_json::from_str::<serde_json::Value>(json) {
                        let _ = app.emit("genesis-progress", event);
                    }
                } else if errors.len() < 65536 { errors.push_str(&line); errors.push('\n'); }
            }
            Ok::<_, std::io::Error>(errors)
        };
        tokio::try_join!(out, err, child.wait())
    };
    match output.await {
        Ok((out, _, status)) if status.success() => Ok(out),
        Ok((_, error, _)) => Err(error.trim().to_string()),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn message(kickoff: String, files: &[String]) -> Result<String, String> {
    if files.iter().any(|p| !std::path::Path::new(p).is_absolute() || p.contains(['\n', '\r', '\0'])) {
        return Err("Choose files with absolute paths on this machine.".into());
    }
    if files.is_empty() { Ok(kickoff) }
    else { Ok(format!("{kickoff}\nFiles: {}", files.join(", "))) }
}

#[cfg(test)]
mod tests {
    use super::*;
    /// One permission file of our own makes Tauri refuse every app command that has none.
    #[test]
    fn the_app_defines_no_permissions_of_its_own() {
        assert!(!std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("permissions").exists());
    }

    #[test]
    fn message_preserves_every_character_and_appends_one_line() {
        assert_eq!(message("  Hello\n\nworld! \n".into(), &[]).unwrap(), "  Hello\n\nworld! \n");
        assert_eq!(message("Build this".into(), &["/tmp/my design.md".into()]).unwrap(), "Build this\nFiles: /tmp/my design.md");
        assert!(message("go".into(), &["relative.md".into()]).is_err());
    }
}

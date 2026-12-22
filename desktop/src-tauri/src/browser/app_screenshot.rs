use super::core::{Backend, Gate};
use super::scripts;
use super::types::{BrowserError, BrowserResult};
use serde_json::{json, Value};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

/// How long `app_click` keeps trying while the shell renders what `app_navigate` just asked for;
/// after that the not-found error is the explicit answer.
const CLICK_RETRY: Duration = Duration::from_secs(2);

/// The screens the shell can show, the same names as routes.ts's FLEET_SCREENS and LENS_SCREENS;
/// `app_navigate` accepts any of them.
pub const SCREENS: &[&str] = &[
    "dashboard", "inbox", "messages", "agents", "usage", "extensions", "settings", "projects",
    "workspace", "code", "graph", "board", "feed", "bus",
];

/// The `window` field every app verb shares: main (the default) or a project's pop-out, which
/// needs the project named.
fn window_of(req: &Value) -> BrowserResult<(String, String)> {
    let window = match req.get("window") {
        None => "main".to_string(),
        Some(Value::String(s)) if s == "main" || s == "popout" => s.clone(),
        _ => return Err(BrowserError::new("bad_request", "window must be main or popout")),
    };
    let project = req.get("project").and_then(Value::as_str).unwrap_or("").to_string();
    if window == "popout" && project.trim().is_empty() {
        return Err(BrowserError::new("bad_request", "popout requires a project"));
    }
    // a main-window verb ignores the project, the way app_screenshot always has
    let project = if window == "main" { String::new() } else { project };
    Ok((window, project))
}

pub fn capture(backend: &dyn Backend, bus: &Path, req: &Value) -> BrowserResult<Value> {
    let (window, project) = window_of(req)?;
    // No core state lock or browser control lease is needed to observe the app's own window.
    let shot = backend.app_snapshot(&window, &project)?;
    let dir = bus.join("app-shots");
    let io_error = |e| BrowserError::new("write_failed", format!("cannot write app screenshot: {e}"));
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir).map_err(io_error)?;
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let (path, mut file) = loop {
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = dir.join(format!("{}-{n}-{window}.png", std::process::id()));
        match std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path) {
            Ok(file) => break (path, file),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(io_error(e)),
        }
    };
    if let Err(e) = file.write_all(&shot.png) {
        let _ = std::fs::remove_file(&path);
        return Err(io_error(e));
    }
    let mut out = json!({ "path": path, "window": window });
    // #14604: a webview that never answered is left out of the picture, and the answer says which
    if !shot.skipped.is_empty() {
        out["skipped"] = json!(shot.skipped);
    }
    if let Some(warning) = shot.warning {
        out["warning"] = json!(warning);
    }
    Ok(out)
}

/// #14584: the in-app control verbs — `app_window`, `app_navigate`, `app_click`, `app_read`.
/// They drive the app's own chrome and UI, so they need no project state, host gating or driver
/// line, exactly like `app_screenshot`.
pub fn control(backend: &dyn Backend, op: &str, req: &Value, eval_timeout: Duration, gate: &Gate) -> BrowserResult<Value> {
    match op {
        "app_window" => {
            let (window, project) = window_of(req)?;
            let action = req.get("action").and_then(Value::as_str)
                .filter(|a| matches!(*a, "fullscreen" | "unfullscreen" | "focus" | "size"))
                .ok_or_else(|| BrowserError::new("bad_request", "action must be fullscreen, unfullscreen, focus or size"))?
                .to_string();
            if action == "size" {
                let raw = req.get("size").and_then(Value::as_str).unwrap_or("");
                let size = if raw == "restore" { None } else {
                    let invalid = || BrowserError::new("bad_request", "size must be positive integer WxH logical pixels or restore");
                    let (w, h) = raw.split_once('x').ok_or_else(invalid)?;
                    let dimension = |s: &str| -> BrowserResult<u32> {
                        if s.starts_with('0') || !s.bytes().all(|b| b.is_ascii_digit()) { return Err(invalid()); }
                        s.parse::<u32>().ok().filter(|n| *n > 0).ok_or_else(invalid)
                    };
                    Some((dimension(w)?, dimension(h)?))
                };
                return backend.app_window_size(&window, &project, size);
            }
            if req.get("size").is_some() {
                return Err(BrowserError::new("bad_request", "size is only valid with the size action"));
            }
            backend.app_window(&window, &project, &action)
        }
        "app_navigate" => {
            let screen = req.get("screen").or_else(|| req.get("lens")).and_then(Value::as_str)
                .filter(|s| SCREENS.contains(s))
                .ok_or_else(|| BrowserError::new("bad_request", format!("screen must be one of {}", SCREENS.join(", "))))?
                .to_string();
            let project = req.get("project").and_then(Value::as_str).unwrap_or("").trim().to_string();
            backend.app_navigate(&screen, &project, gate)?;
            Ok(json!({ "screen": screen, "project": project }))
        }
        "app_click" => {
            let (window, project) = window_of(req)?;
            let name = req.get("name").and_then(Value::as_str).map(str::trim).filter(|n| !n.is_empty());
            let selector = req.get("selector").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
            if name.is_some() == selector.is_some() {
                return Err(BrowserError::new("bad_request", "give a name or a selector"));
            }
            let target = json!({ "name": name, "selector": selector });
            // a navigate just before this click may still be rendering; retry while it settles
            let deadline = Instant::now() + CLICK_RETRY;
            let v = loop {
                let raw = backend.app_eval(&window, &project, &scripts::app_click(&target), eval_timeout, gate)?;
                match script_result(&raw) {
                    Ok(v) => break v,
                    Err(e) if e.code == "not_found" && Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(250));
                    }
                    Err(e) => return Err(e),
                }
            };
            Ok(json!({ "name": v["name"] }))
        }
        "app_type" | "app_key" => {
            let (window, project) = window_of(req)?;
            let field = if op == "app_type" { "text" } else { "chord" };
            let value = req.get(field).and_then(Value::as_str)
                .ok_or_else(|| BrowserError::new("bad_request", format!("{field} must be a string")))?;
            if let Some(selector) = req.get("selector") {
                if !selector.is_string() || selector.as_str().unwrap_or("").trim().is_empty() {
                    return Err(BrowserError::new("bad_request", "selector must be a nonempty string"));
                }
            }
            let args = json!({ "op": op, "value": value, "selector": req.get("selector") });
            let raw = backend.app_eval(&window, &project, &scripts::app_input(&args), eval_timeout, gate)?;
            script_result(&raw)
        }
        "app_read" => {
            let (window, project) = window_of(req)?;
            let selector = req.get("selector").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
            let max = req.get("max_chars").and_then(Value::as_u64).unwrap_or(20_000) as usize;
            let raw = backend.app_eval(&window, &project, &scripts::app_read(selector, max), eval_timeout, gate)?;
            let v = script_result(&raw)?;
            Ok(json!({ "screen": v["screen"], "text": v["text"] }))
        }
        other => Err(BrowserError::new("bad_request", format!("unknown op {other}"))),
    }
}

/// Parses a script result from the app's own webview, mapping its `{ok:false}` answers to errors.
fn script_result(raw: &str) -> BrowserResult<Value> {
    let v = scripts::parse_result(raw).ok_or_else(|| BrowserError::new("timeout", "the app window returned no result"))?;
    if v["ok"].as_bool() == Some(false) {
        // not_found and ambiguous are the script's own answers; anything else is a bad request
        let code = match v["error"].as_str() {
            Some("not_found") => "not_found",
            Some("ambiguous") => "ambiguous",
            _ => "bad_request",
        };
        return Err(BrowserError::new(code, v["message"].as_str().unwrap_or("the app window refused the script").to_string()));
    }
    Ok(v)
}

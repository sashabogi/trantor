use super::core::Backend;
use super::types::{BrowserError, BrowserResult};
use serde_json::{json, Value};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

pub fn capture(backend: &dyn Backend, bus: &Path, req: &Value) -> BrowserResult<Value> {
    let window = match req.get("window") {
        None => "main",
        Some(Value::String(s)) if s == "main" || s == "popout" => s,
        _ => return Err(BrowserError::new("bad_request", "window must be main or popout")),
    };
    let project = req.get("project").and_then(Value::as_str).unwrap_or("");
    if window == "popout" && project.trim().is_empty() {
        return Err(BrowserError::new("bad_request", "popout requires a project"));
    }
    // No core state lock or browser control lease is needed to observe the app's own window.
    let png = backend.app_snapshot(window, if window == "main" { "" } else { project })?;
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
    if let Err(e) = file.write_all(&png) {
        let _ = std::fs::remove_file(&path);
        return Err(io_error(e));
    }
    Ok(json!({ "path": path, "window": window }))
}

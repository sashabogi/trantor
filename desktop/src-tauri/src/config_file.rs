//! config.json holds machine addresses and drafts: it stays private, and a reader never sees half
//! of it (#16846).
use serde_json::Value;
use std::fs;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT: AtomicU64 = AtomicU64::new(0);

/// Replaces the file at `path` in one step, readable by its owner alone.
pub(crate) fn write(path: &Path, value: &Value) -> Result<(), String> {
    let text = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    // A linked file is replaced where it really is, so the link stays.
    let path = fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
    let turn = NEXT.fetch_add(1, Ordering::Relaxed);
    let temp = path.with_extension(format!("{}-{turn}.tmp", std::process::id()));
    // Left by an earlier process with this id, perhaps with another mode.
    let _ = fs::remove_file(&temp);
    let written = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temp)
        .and_then(|mut file| file.write_all(&text))
        .and_then(|()| fs::rename(&temp, &path));
    if written.is_err() {
        let _ = fs::remove_file(&temp);
    }
    written.map_err(|e| e.to_string())
}

#[cfg(test)]
#[path = "config_file_tests.rs"]
mod tests;

//! Helpers shared by unit tests across modules.

use std::path::Path;

/// Writes an executable fixture script without ever holding a writable fd in the test process.
/// #14567/#14611/#14694: a sibling test's fork inherits any fd the parent has open, and exec of
/// a script still open for writing fails with ETXTBSY. A child shell writes a staging file, then
/// the closed file is renamed into place with its mode already set.
pub fn write_script(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    let staging = path.with_extension("staging");
    let status = std::process::Command::new("/bin/sh")
        .args(["-c", "printf '%s' \"$1\" > \"$2\"", "fixture-writer"])
        .arg(body)
        .arg(&staging)
        .status()
        .expect("write fixture script");
    assert!(status.success(), "fixture writer failed: {status}");
    std::fs::set_permissions(&staging, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::rename(&staging, path).expect("publish closed fixture script");
}

/// A bus dir of its own, with the environment pointing at it.
pub(crate) struct Bus {
    pub(crate) dir: std::path::PathBuf,
    prior: Option<std::ffi::OsString>,
    _lock: std::sync::MutexGuard<'static, ()>,
}

impl Bus {
    pub(crate) fn new(name: &str) -> Self {
        let lock = crate::BUS_DIR_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!("trantor-config-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let prior = std::env::var_os("AGENT_BUS_DIR");
        unsafe { std::env::set_var("AGENT_BUS_DIR", &dir) };
        Self { dir, prior, _lock: lock }
    }

    pub(crate) fn config(&self) -> std::path::PathBuf {
        self.dir.join("config.json")
    }
}

impl Drop for Bus {
    fn drop(&mut self) {
        match self.prior.take() {
            Some(v) => unsafe { std::env::set_var("AGENT_BUS_DIR", v) },
            None => unsafe { std::env::remove_var("AGENT_BUS_DIR") },
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

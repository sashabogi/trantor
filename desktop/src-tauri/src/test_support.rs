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

//! The agent socket: `<bus>/browser.sock`, mode 0600, one JSON object per line each way.

use super::core::BrowserCore;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

const MAX_LINE: u64 = 1 << 20;

pub fn socket_path(bus: &Path) -> PathBuf {
    bus.join("browser.sock")
}

/// Binds the socket and serves it on background threads. Returns the path, or an error when
/// another live app already owns the socket.
pub fn serve(core: Arc<BrowserCore>) -> std::io::Result<PathBuf> {
    let bus = core.bus_dir().clone();
    std::fs::create_dir_all(&bus)?;
    let path = socket_path(&bus);
    if path.exists() {
        if UnixStream::connect(&path).is_ok() {
            return Err(std::io::Error::new(std::io::ErrorKind::AddrInUse, "another Trantor already serves the browser socket"));
        }
        let _ = std::fs::remove_file(&path);
    }
    // Keep the socket inaccessible until its permissions are set, without changing other threads' umask.
    static NEXT_DIR: AtomicU64 = AtomicU64::new(0);
    let private = loop {
        let n = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let dir = bus.join(format!(".sock-{}-{n}", std::process::id()));
        match std::fs::DirBuilder::new().mode(0o700).create(&dir) {
            Ok(()) => break dir,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    };
    let temporary = private.join("s");
    let bound = (|| {
        // Restore owner access if the caller's umask removed it from the private directory.
        std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o700))?;
        let listener = UnixListener::bind(&temporary)?;
        std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o600))?;
        std::fs::rename(&temporary, &path)?;
        Ok::<_, std::io::Error>(listener)
    })();
    if bound.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    let cleanup = std::fs::remove_dir(&private);
    let listener = bound?;
    cleanup?;
    std::thread::spawn(move || {
        for conn in listener.incoming().flatten() {
            let core = core.clone();
            std::thread::spawn(move || serve_connection(&core, conn));
        }
    });
    Ok(path)
}

pub fn serve_connection(core: &Arc<BrowserCore>, conn: UnixStream) {
    let Ok(mut out) = conn.try_clone() else { return };
    let mut reader = BufReader::new(conn);
    loop {
        let mut line = String::new();
        match reader.by_ref().take(MAX_LINE).read_line(&mut line) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        if line.trim().is_empty() {
            continue;
        }
        let mut resp = core.handle_line(line.trim());
        resp.push('\n');
        if out.write_all(resp.as_bytes()).is_err() {
            return;
        }
    }
}

pub fn remove(bus: &Path) {
    let _ = std::fs::remove_file(socket_path(bus));
}

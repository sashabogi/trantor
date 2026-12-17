//! Keep recovery independent of AppKit. Even Tauri's normal restart and geometry
//! save need a working event loop, so the watchdog uses the last healthy snapshot.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

const DEFAULT_SECONDS: u64 = 20;
const TICK: Duration = Duration::from_millis(500);
const SETTING: &str = "desktop-hang-timeout";
const RECOVERY: &str = "TRANTOR_HANG_RECOVERY_PID";
const DRILL: &str = "TRANTOR_HANG_DRILL_SECONDS";

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Workspace {
    project: String,
    screen: String,
    layout: Option<String>,
}

type Windows = BTreeMap<String, Workspace>;

struct Watchdog {
    timeout: AtomicU64,
    stopped: AtomicBool,
    windows: Mutex<Windows>,
    restore: Mutex<Windows>,
}

#[derive(Default)]
struct Probe {
    pending: Option<Instant>,
    last_tick: Option<Instant>,
}

#[derive(Debug, PartialEq)]
enum Action {
    Ping,
    Wait,
    Recover,
}

impl Probe {
    fn tick(&mut self, now: Instant, answered: bool, timeout: Duration) -> Action {
        let gap = self
            .last_tick
            .replace(now)
            .is_some_and(|last| now.duration_since(last) > TICK * 4);
        if answered {
            self.pending = None;
        }
        match self.pending {
            None => {
                self.pending = Some(now);
                Action::Ping
            }
            // Sleep or process suspension is not evidence of an unresponsive UI.
            Some(_) if gap => {
                self.pending = Some(now);
                Action::Wait
            }
            Some(start) if now.duration_since(start) >= timeout => Action::Recover,
            Some(_) => Action::Wait,
        }
    }
}

fn timeout_seconds(value: &str) -> Option<u64> {
    value
        .trim()
        .parse()
        .ok()
        .filter(|s| matches!(s, 10 | 20 | 30 | 60 | 120))
}

#[tauri::command]
pub(crate) async fn hang_timeout(app: AppHandle, seconds: Option<u64>) -> Result<u64, String> {
    let guard = app.state::<Arc<Watchdog>>();
    if let Some(value) = seconds {
        let value = timeout_seconds(&value.to_string()).ok_or("Invalid hang timeout")?;
        std::fs::write(crate::desktop_bus_dir().join(SETTING), value.to_string())
            .map_err(|error| error.to_string())?;
        guard.timeout.store(value, Ordering::Release);
    }
    Ok(guard.timeout.load(Ordering::Acquire))
}

#[tauri::command]
pub(crate) fn hang_checkpoint(window: tauri::Window, workspace: Workspace) {
    let label = window.label();
    if label != "main" && label != crate::project_window_route::label(&workspace.project) {
        return;
    }
    let guard = window.state::<Arc<Watchdog>>();
    crate::lock_or_recover(&guard.windows).insert(label.to_owned(), workspace);
}

#[tauri::command]
pub(crate) fn hang_restore(window: tauri::Window) -> Option<Workspace> {
    let guard = window.state::<Arc<Watchdog>>();
    let workspace = crate::lock_or_recover(&guard.restore).remove(window.label());
    workspace
}

pub(crate) fn on_event(app: &AppHandle, event: &tauri::RunEvent) {
    match event {
        tauri::RunEvent::Exit => {
            app.state::<Arc<Watchdog>>()
                .stopped
                .store(true, Ordering::Release);
        }
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::Destroyed,
            ..
        } => {
            crate::lock_or_recover(&app.state::<Arc<Watchdog>>().windows).remove(label);
        }
        _ => {}
    }
}

fn load_windows(dir: &Path, pid: u32) -> Windows {
    let path = dir.join(format!("hang-{pid}.json"));
    let Ok(bytes) = std::fs::read(&path) else {
        return Windows::new();
    };
    let _ = std::fs::remove_file(path);
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_windows(dir: &Path, pid: u32, windows: &Windows) -> std::io::Result<()> {
    let path = dir.join(format!("hang-{pid}.json"));
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_vec(windows)?)?;
    std::fs::rename(tmp, path)
}

fn recover(guard: &Watchdog, seconds: u64) -> std::io::Result<()> {
    let pid = std::process::id();
    let log = |message: &str| crate::app::append_panic_log(message, "hang watchdog", "");
    log(&format!(
        "main thread unresponsive for {seconds}s, relaunching pid={pid}"
    ));
    if let Ok(windows) = guard.windows.try_lock() {
        if let Err(error) = save_windows(&crate::desktop_bus_dir(), pid, &windows) {
            log(&format!("could not save workspace: {error}"));
        }
    }
    crate::identity_env::command(std::env::current_exe()?)
        .env(RECOVERY, pid.to_string())
        .env_remove(DRILL)
        .spawn()?;
    // SAFETY: the replacement has started. Exit handlers may wait forever on WebKit.
    unsafe { libc::_exit(0) }
}

fn monitor(app: AppHandle, guard: Arc<Watchdog>, recovering: bool) {
    let answered = Arc::new(AtomicBool::new(false));
    let mut probe = Probe::default();
    let mut armed = !recovering;
    while !guard.stopped.load(Ordering::Acquire) {
        let reply = answered.swap(false, Ordering::AcqRel);
        // Do not loop on a replacement that cannot even process its first event.
        armed |= reply;
        let seconds = guard.timeout.load(Ordering::Acquire);
        match probe.tick(Instant::now(), reply, Duration::from_secs(seconds)) {
            Action::Ping => {
                let ack = answered.clone();
                if app
                    .run_on_main_thread(move || ack.store(true, Ordering::Release))
                    .is_err()
                {
                    break;
                }
            }
            Action::Recover
                if armed
                    && !answered.load(Ordering::Acquire)
                    && !guard.stopped.load(Ordering::Acquire) =>
            {
                if let Err(error) = recover(&guard, seconds) {
                    crate::app::append_panic_log(
                        &format!("relaunch failed: {error}"),
                        "hang watchdog",
                        "",
                    );
                    probe.pending = Some(Instant::now());
                }
            }
            _ => {}
        }
        std::thread::sleep(TICK);
    }
}

pub(crate) fn arm(app: &AppHandle) {
    let dir = crate::desktop_bus_dir();
    let seconds = std::fs::read_to_string(dir.join(SETTING))
        .ok()
        .and_then(|s| timeout_seconds(&s))
        .unwrap_or(DEFAULT_SECONDS);
    let previous = std::env::var(RECOVERY).ok().and_then(|s| s.parse().ok());
    let windows = previous
        .map(|pid| load_windows(&dir, pid))
        .unwrap_or_default();
    let projects: Vec<_> = windows
        .iter()
        .filter(|(label, w)| **label == crate::project_window_route::label(&w.project))
        .map(|(_, w)| w.project.clone())
        .collect();
    let guard = Arc::new(Watchdog {
        timeout: AtomicU64::new(seconds),
        stopped: AtomicBool::new(false),
        windows: Mutex::new(windows.clone()),
        restore: Mutex::new(windows),
    });
    app.manage(guard.clone());
    let handle = app.clone();
    std::thread::spawn(move || monitor(handle, guard, previous.is_some()));
    if !projects.is_empty() {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            for project in projects {
                if let Err(error) =
                    crate::project_window::project_window_open(handle.clone(), project).await
                {
                    crate::app::append_panic_log(&error, "restore project window", "");
                }
            }
        });
    }
    #[cfg(debug_assertions)]
    if let Some(delay) = std::env::var(DRILL)
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
    {
        let handle = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(10));
            let _ =
                handle.run_on_main_thread(move || std::thread::sleep(Duration::from_secs(delay)));
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_one_ping_until_the_full_timeout() {
        let mut p = Probe::default();
        let now = Instant::now();
        let timeout = Duration::from_secs(DEFAULT_SECONDS);
        assert_eq!(p.tick(now, false, timeout), Action::Ping);
        for step in 1..40 {
            assert_eq!(p.tick(now + step * TICK, false, timeout), Action::Wait);
        }
        assert_eq!(p.tick(now + timeout, false, timeout), Action::Recover);
    }

    #[test]
    fn a_reply_at_the_deadline_resets_the_entire_window() {
        let mut p = Probe::default();
        let now = Instant::now();
        for step in 0..100 {
            let answered = step % 20 == 0;
            let action = p.tick(now + step * TICK, answered, Duration::from_secs(10));
            assert_eq!(action, if answered { Action::Ping } else { Action::Wait });
        }
    }

    #[test]
    fn suspension_restarts_the_clock_and_settings_apply_live() {
        let mut p = Probe::default();
        let now = Instant::now();
        let wake = now + Duration::from_secs(600);
        p.tick(now, false, TICK * 40);
        for step in 0..20 {
            assert_eq!(p.tick(wake + step * TICK, false, TICK * 40), Action::Wait);
        }
        assert_eq!(
            p.tick(wake + TICK * 20, false, Duration::from_secs(10)),
            Action::Recover
        );
        assert_eq!(timeout_seconds("0"), None);
        assert_eq!(timeout_seconds("60\n"), Some(60));
        assert_eq!(timeout_seconds("bad").unwrap_or(DEFAULT_SECONDS), 20);
    }

    #[test]
    fn recovery_is_consumed_once_and_only_by_the_replacement() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join(".agent-bus-out")
            .join(format!("watchdog-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let workspace = Workspace {
            project: "one".into(),
            screen: "workspace".into(),
            layout: Some("grid".into()),
        };
        save_windows(&dir, 42, &Windows::from([("main".into(), workspace)])).unwrap();
        assert!(load_windows(&dir, 41).is_empty());
        let saved = load_windows(&dir, 42);
        assert_eq!(saved["main"].project, "one");
        assert_eq!(saved["main"].layout.as_deref(), Some("grid"));
        assert!(load_windows(&dir, 42).is_empty());
        std::fs::remove_dir(dir).unwrap();
    }
}

//! Keep recovery independent of AppKit. Even Tauri's normal restart and geometry
//! save need a working event loop, so the watchdog uses the last healthy snapshot.
use crate::hang_decision::{Action, Probe, Reading, TICK};
use crate::hang_stack::Recording;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter, Manager};

const DEFAULT_SECONDS: u64 = 20;
/// How long a relaunch may wait for the recorded stack.
const STACK_WAIT: Duration = Duration::from_secs(20);
/// A replacement counts as fresh this long.
const FRESH: Duration = Duration::from_secs(300);
const BUSY_LANE: Duration = Duration::from_secs(30);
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

fn log(message: &str, stack: &str) {
    crate::app::append_panic_log(message, "hang watchdog", stack);
}

/// What the windows showed, for the log.
fn showing(windows: &Windows) -> String {
    let shown: Vec<_> = windows
        .iter()
        .map(|(label, w)| {
            let layout = w.layout.as_deref().unwrap_or("no layout");
            format!("{label}: {} {} ({layout})", w.project, w.screen)
        })
        .collect();
    if shown.is_empty() { "nothing saved".into() } else { shown.join(", ") }
}

fn recover(app: &AppHandle, guard: &Watchdog, after: Duration, load: f64, stack: &str) -> std::io::Result<()> {
    let pid = std::process::id();
    // The main thread may hold this lock for ever.
    let windows = guard.windows.try_lock().map(|w| w.clone()).unwrap_or_default();
    log(
        &format!(
            "main thread unresponsive for {}s, relaunching pid={pid} load={load:.1} per core showing {}",
            after.as_secs(),
            showing(&windows)
        ),
        stack,
    );
    if let Err(error) = save_windows(&crate::desktop_bus_dir(), pid, &windows) {
        log(&format!("could not save workspace: {error}"), "");
    }
    crate::identity_env::command(std::env::current_exe()?)
        .env(RECOVERY, pid.to_string())
        .env_remove(DRILL)
        .spawn()?;
    // A terminal client left behind would keep its pane from the replacement.
    if let Some(terminals) = app.try_state::<crate::terminal::TerminalManager>() {
        terminals.kill_now();
    }
    // SAFETY: the replacement has started. Exit handlers may wait forever on WebKit.
    unsafe { libc::_exit(0) }
}

fn load_per_core() -> f64 {
    let mut load = [0f64; 1];
    // SAFETY: the buffer holds the one value asked for.
    if unsafe { libc::getloadavg(load.as_mut_ptr(), 1) } != 1 {
        return 0.0;
    }
    load[0] / std::thread::available_parallelism().map_or(1, |n| n.get()) as f64
}

fn record() -> Option<Recording> {
    let pid = std::process::id();
    let file = crate::desktop_bus_dir().join(format!("hang-{pid}.sample"));
    Recording::start(pid, file)
        .map_err(|error| log(&format!("could not record the main thread: {error}"), ""))
        .ok()
}

fn stack_of(recording: Option<Recording>) -> String {
    match recording.map(|r| r.finish(STACK_WAIT)) {
        Some(Ok(stack)) => stack,
        Some(Err(why)) => format!("    no stack: {why}"),
        None => "    no stack: it was not recorded".into(),
    }
}

fn ping(app: &AppHandle, answered: &Arc<AtomicBool>) -> bool {
    let ack = answered.clone();
    app.run_on_main_thread(move || ack.store(true, Ordering::Release)).is_ok()
}

fn monitor(app: AppHandle, guard: Arc<Watchdog>, recovering: bool) {
    let answered = Arc::new(AtomicBool::new(false));
    let mut probe = Probe::default();
    let mut armed = !recovering;
    let mut recording = None;
    // On macOS an Instant stands still while the Mac sleeps; the system time does not.
    let started = Instant::now();
    while !guard.stopped.load(Ordering::Acquire) {
        let reply = answered.swap(false, Ordering::AcqRel);
        // Do not loop on a replacement that cannot even process its first event.
        armed |= reply;
        let timeout = Duration::from_secs(guard.timeout.load(Ordering::Acquire));
        let now = Reading {
            awake: started.elapsed(),
            wall: SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default(),
            load: load_per_core(),
            answered: reply,
            fresh: recovering && started.elapsed() < FRESH,
        };
        match probe.tick(now, timeout) {
            Action::Ping => {
                if !ping(&app, &answered) {
                    break;
                }
            }
            Action::Record => recording = record(),
            Action::WaitLonger { until } => log(
                &format!(
                    "main thread silent for {}s while the Mac is busy, waiting up to {}s load={:.1} per core",
                    timeout.as_secs(), until.as_secs(), now.load
                ),
                "",
            ),
            Action::CameBack { after } => {
                log(
                    &format!("main thread was silent for {}s and came back", after.as_secs()),
                    &stack_of(recording.take()),
                );
            }
            Action::Recover { after } if armed => {
                let stack = stack_of(recording.take());
                // It may have answered, or the app may have quit, while the stack was read.
                if !answered.load(Ordering::Acquire) && !guard.stopped.load(Ordering::Acquire) {
                    if let Err(error) = recover(&app, &guard, after, now.load, &stack) {
                        log(&format!("relaunch failed: {error}"), "");
                        probe.restart();
                    }
                }
            }
            Action::Wait | Action::Recover { .. } => {}
        }
        for news in crate::slow_work::news(crate::slow_work::PATIENCE) {
            let _ = app.emit("slow-work", news);
        }
        for name in crate::command_lanes::overdue(BUSY_LANE) {
            log(&format!("still running after {}s: {name}", BUSY_LANE.as_secs()), "");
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
    fn only_the_offered_timeouts_are_accepted() {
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
        assert_eq!(showing(&saved), "main: one workspace (grid)");
        assert!(load_windows(&dir, 42).is_empty());
        std::fs::remove_dir(dir).unwrap();
    }
}

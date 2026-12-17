// #16866: the stock plugin replays unchecked physical sizes and writes them again on exit.
// Own both paths so a bad resize cannot replace the last usable frame.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::mpsc;
use std::time::Duration;
use tauri::{AppHandle, Manager, Window, WindowEvent};

/// How long the geometry stream must be quiet before a save: ~500ms, so a drag burst writes
/// once after it settles instead of on every mouse move.
pub(crate) const SAVE_DEBOUNCE: Duration = Duration::from_millis(500);

/// Workspace windows are remembered by the window-state plugin. It once tracked every
/// window, so the browser's pop-out ("browser-<project>") and site popups ("bv-…") were restored
/// over the browser's own sizing: the pop-out reopened squashed to a 1px sliver at an old spot.
/// The browser keeps its windows' frames itself, and site popups are not remembered at all.
pub(crate) fn tracks_window_state(label: &str) -> bool {
    label == "main" || label.starts_with("project-")
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(default)]
struct Frame {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(default)]
struct State {
    #[serde(flatten)]
    frame: Frame,
    prev_x: i32,
    prev_y: i32,
    maximized: bool,
    fullscreen: bool,
    decorated: bool,
    visible: bool,
    // Older files have only physical pixels, without the originating backing scale.
    scale: Option<f64>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            frame: Frame::default(), prev_x: 0, prev_y: 0, maximized: false,
            fullscreen: false, decorated: true, visible: true, scale: None,
        }
    }
}

type States = BTreeMap<String, State>;

struct Display {
    area: Frame,
    scale: f64,
}

impl Frame {
    fn overlap(self, other: Self) -> u64 {
        let span = |a: i32, w: u32, b: i32, h: u32| {
            let end = (a as i64 + w as i64).min(b as i64 + h as i64);
            (end - a.max(b) as i64).max(0) as u64
        };
        span(self.x, self.width, other.x, other.width)
            * span(self.y, self.height, other.y, other.height)
    }

    fn scaled(self, ratio: f64) -> Self {
        Self {
            x: (self.x as f64 * ratio).round() as i32,
            y: (self.y as f64 * ratio).round() as i32,
            width: (self.width as f64 * ratio).round() as u32,
            height: (self.height as f64 * ratio).round() as u32,
        }
    }
}

fn displays(app: &AppHandle) -> Vec<Display> {
    let mut monitors = app.available_monitors().unwrap_or_default();
    if let Ok(Some(primary)) = app.primary_monitor() {
        monitors.sort_by_key(|m| m.position() != primary.position());
    }
    monitors.iter().filter_map(|m| {
        let work = m.work_area();
        let area = Frame {
            x: work.position.x, y: work.position.y,
            width: work.size.width, height: work.size.height,
        };
        (area.width > 0 && area.height > 0).then_some(Display { area, scale: m.scale_factor() })
    }).collect()
}

impl State {
    fn place(&mut self, displays: &[Display], saving: bool) -> bool {
        let Some(primary) = displays.first() else { return false };
        let mut frame = self.frame;
        if self.maximized && self.scale.is_none() {
            frame.x = self.prev_x;
            frame.y = self.prev_y;
        }
        // Tao on macOS multiplies both the global origin and size by the window's
        // backing scale. Compare overlaps in points, including across a Retina boundary.
        let mut best = 0.0;
        let mut target = primary;
        let mut fitted = frame;
        for display in displays {
            let ratio = if cfg!(target_os = "macos") {
                display.scale / self.scale.unwrap_or(display.scale)
            } else { 1.0 };
            let candidate = frame.scaled(ratio);
            let overlap = candidate.overlap(display.area) as f64 / display.scale.powi(2);
            if overlap > best {
                best = overlap;
                target = display;
                fitted = candidate;
            }
        }
        let area = target.area;
        if saving && (best == 0.0 || fitted.width > area.width || fitted.height > area.height) {
            return false;
        }
        if best == 0.0 {
            fitted = Frame { width: 1280, height: 820, ..Frame::default() }.scaled(primary.scale);
        }
        fitted.width = fitted.width.min(area.width);
        fitted.height = fitted.height.min(area.height);
        let fit = |pos: i32, start: i32, room: u32| {
            if best == 0.0 { start.saturating_add_unsigned(room / 2) }
            else { pos.clamp(start, start.saturating_add_unsigned(room)) }
        };
        fitted.x = fit(fitted.x, area.x, area.width - fitted.width);
        fitted.y = fit(fitted.y, area.y, area.height - fitted.height);
        self.frame = fitted;
        self.prev_x = fitted.x;
        self.prev_y = fitted.y;
        self.scale = Some(target.scale);
        true
    }
}

fn repair(states: &mut States, screens: &[Display]) {
    // Browser pop-outs own their frames. Discard stale plugin entries for them and site popups.
    states.retain(|label, state| tracks_window_state(label) && state.place(screens, false));
}

// All callers run serially on the main thread. Replace the file atomically even on a
// debounced save so an interrupted write cannot lose every workspace.
fn update(app: &AppHandle, change: impl FnOnce(&mut States, &[Display])) -> std::io::Result<()> {
    let screens = displays(app);
    if screens.is_empty() { return Ok(()) }
    let dir = app.path().app_config_dir().map_err(std::io::Error::other)?;
    let path = dir.join(".window-state.json");
    let mut states: States = match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => States::new(),
        Err(e) => return Err(e),
    };
    let old = states.clone();
    repair(&mut states, &screens);
    change(&mut states, &screens);
    if states != old {
        std::fs::create_dir_all(dir)?;
        let temp = path.with_extension("json.tmp");
        std::fs::write(&temp, serde_json::to_vec_pretty(&states)?)?;
        std::fs::rename(temp, path)?;
    }
    Ok(())
}

fn capture(window: &Window, states: &mut States, screens: &[Display]) -> tauri::Result<()> {
    if window.is_minimized()? { return Ok(()) }
    let mut state = states.get(window.label()).cloned().unwrap_or_default();
    state.maximized = window.is_maximized()?;
    state.fullscreen = window.is_fullscreen()?;
    state.decorated = window.is_decorated()?;
    state.visible = window.is_visible()?;
    if !state.maximized && !state.fullscreen {
        let pos = window.outer_position()?;
        let size = window.inner_size()?;
        state.frame = Frame { x: pos.x, y: pos.y, width: size.width, height: size.height };
        state.scale = Some(window.scale_factor()?);
        if !state.place(screens, true) { return Ok(()) }
    } else {
        state.place(screens, false);
    }
    states.insert(window.label().into(), state);
    Ok(())
}

fn save(app: &AppHandle) {
    let _ = update(app, |states, screens| {
        for (label, window) in app.windows() {
            if tracks_window_state(&label) {
                let _ = capture(&window, states, screens);
            }
        }
    });
}

fn restore(window: Window) {
    if !tracks_window_state(window.label()) { return }
    let mut saved = None;
    let _ = update(window.app_handle(), |states, _| saved = states.get(window.label()).cloned());
    let Some(state) = saved else { return };
    let f = state.frame;
    let _ = window.set_decorations(state.decorated);
    // Physical setters convert using the old screen's scale before the asynchronous
    // move completes. Supply points directly on macOS to avoid a resize feedback loop.
    let size = tauri::PhysicalSize::new(f.width, f.height);
    let pos = tauri::PhysicalPosition::new(f.x, f.y);
    #[cfg(target_os = "macos")]
    let (size, pos) = {
        let scale = state.scale.unwrap_or(1.0);
        (size.to_logical::<f64>(scale), pos.to_logical::<f64>(scale))
    };
    let _ = window.set_size(size);
    let _ = window.set_position(pos);
    if state.maximized { let _ = window.maximize(); }
    if state.fullscreen { let _ = window.set_fullscreen(true); }
    if state.visible { let _ = window.show(); }
}

pub(crate) fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("window-state")
        .on_window_ready(restore)
        .on_event(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) { save(app); }
        })
        .build()
}

/// The window events that carry new geometry: Moved and Resized. Fullscreen has no event of
/// its own — enter and exit arrive as Resized — so it rides along, and a save reads the live
/// fullscreen state anyway. Pure over the event so cargo test can pin the rule.
pub(crate) fn is_geometry_event(event: &WindowEvent) -> bool {
    matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_))
}

/// Arm the debounced saver on a workspace window: every geometry event pings a watcher thread,
/// which waits for the stream to go quiet, then flushes the state file on the main thread
/// (AppKit geometry reads are main-thread-only). A closed channel ends the thread; the
/// exit handler also saves if the app quits before the timer fires.
pub(crate) fn arm(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return; };
    arm_window(&window.as_ref().window());
}

pub(crate) fn arm_window(window: &tauri::Window) {
    let (tx, rx) = mpsc::channel::<()>();
    let app = window.app_handle().clone();
    let closing = app.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::CloseRequested { .. }) {
            save(&closing);
        } else if is_geometry_event(event) {
            let _ = tx.send(());
        }
    });
    std::thread::spawn(move || {
        while rx.recv().is_ok() {
            // Each arriving ping resets the quiet window; a burst is one save at its end.
            while rx.recv_timeout(SAVE_DEBOUNCE).is_ok() {}
            let saver = app.clone();
            let _ = app.run_on_main_thread(move || {
                save(&saver);
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::{PhysicalPosition, PhysicalSize};

    #[test]
    fn moved_and_resized_carry_geometry_and_the_rest_does_not() {
        assert!(is_geometry_event(&WindowEvent::Moved(PhysicalPosition::new(10, 20))));
        assert!(is_geometry_event(&WindowEvent::Resized(PhysicalSize::new(800, 600))));
        // Fullscreen enter/exit arrives as Resized, so it is covered by the same arm.
        assert!(is_geometry_event(&WindowEvent::Resized(PhysicalSize::new(1920, 1080))));
        assert!(!is_geometry_event(&WindowEvent::Focused(true)));
        assert!(!is_geometry_event(&WindowEvent::Focused(false)));
        assert!(!is_geometry_event(&WindowEvent::Destroyed));
    }

    #[test]
    fn workspace_windows_are_remembered() {
        assert!(tracks_window_state("main"));
        assert!(tracks_window_state("project-7472616e746f72"));
        for label in ["browser-trantor", "bv-trantor-pop0", "bv-trantor-pg1", "browser-drill-browser"] {
            assert!(!tracks_window_state(label), "{label} must not be restored by the window-state plugin");
        }
    }

    #[test]
    fn the_debounce_window_is_about_half_a_second() {
        // ~500ms: short enough that a quit soon after a move still finds the new state on
        // disk, long enough that a drag never writes on every event.
        assert!(SAVE_DEBOUNCE >= Duration::from_millis(400));
        assert!(SAVE_DEBOUNCE <= Duration::from_millis(600));
    }

    fn laptop() -> Display {
        Display { area: Frame { x: 0, y: 60, width: 3456, height: 2110 }, scale: 2.0 }
    }

    fn sidecar() -> Display {
        Display { area: Frame { x: 3456, y: 100, width: 3588, height: 2628 }, scale: 2.0 }
    }

    #[test]
    fn repairs_legacy_file_once_and_discards_stale_browser_frames() {
        let frame = serde_json::json!({"width":20388,"height":2628,"x":5120,"y":408,"prev_x":7064});
        let mut states: States = serde_json::from_value(serde_json::json!({
            "main": frame, "browser-test": frame, "bv-test-pop0": frame
        })).unwrap();
        let screens = [laptop(), sidecar()];
        repair(&mut states, &screens);
        assert_eq!(states.len(), 1);
        assert_eq!(states["main"].frame, screens[1].area);
        assert_eq!(states["main"].prev_x, 3456);
        for _ in 0..3 {
            let mut next = serde_json::from_slice(&serde_json::to_vec(&states).unwrap()).unwrap();
            repair(&mut next, &screens);
            assert_eq!(next, states);
        }
        repair(&mut states, &[laptop()]);
        assert_eq!(states["main"].frame, Frame { x:448, y:295, width:2560, height:1640 });
    }

    #[test]
    fn refuses_oversize_and_disconnected_saves() {
        for (x, width, height) in [(5120,20388,2628), (5120,800,2629), (8000,800,600), (0,0,600)] {
            let mut state = State { frame: Frame { x, y:408, width, height }, ..State::default() };
            assert!(!state.place(&[laptop(), sidecar()], true));
        }
    }

    #[test]
    fn most_overlap_wins_and_title_bar_stays_inside_work_area() {
        let mut state = State {
            frame: Frame { x:3200, y:-100, width:1500, height:1100 },
            ..State::default()
        };
        assert!(state.place(&[laptop(), sidecar()], false));
        assert_eq!(state.frame, Frame { x:3456, y:100, width:1500, height:1100 });
        assert!(state.place(&[laptop(), sidecar()], true));
        assert_eq!(state.frame.x, 3456);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mixed_scale_sidecar_uses_points_and_keeps_valid_frames() {
        let screens = [laptop(), Display {
            area: Frame { x:1728, y:50, width:1794, height:1314 }, scale:1.0,
        }];
        let frame = Frame { x:1900, y:100, width:1200, height:800 };
        let mut state = State { frame, scale: Some(1.0), ..State::default() };
        assert!(state.place(&screens, true));
        assert_eq!(state.frame, frame);
        assert!(state.place(&[laptop(), sidecar()], false));
        assert_eq!(state.frame, frame.scaled(2.0));
        assert!(state.place(&screens, false));
        assert_eq!(state.frame, frame);
    }
}

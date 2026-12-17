// #16866: the stock plugin replays unchecked physical sizes and writes them again on exit.
// Own both paths so a bad resize cannot replace the last usable frame.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::mpsc;
use std::time::Duration;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Window, WindowEvent};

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
    // Only the two legacy pixel formats need conversion. Once marked, scale is metadata.
    display: Option<String>,
    logical: bool,
    scale: Option<f64>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            frame: Frame::default(), prev_x: 0, prev_y: 0, maximized: false,
            fullscreen: false, decorated: true, visible: true, display: None, logical: false, scale: None,
        }
    }
}

type States = BTreeMap<String, State>;

struct Display {
    name: Option<String>,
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

    fn from_pixels(pos: PhysicalPosition<i32>, size: PhysicalSize<u32>, scale: f64) -> Self {
        let pos = pos.to_logical(scale);
        let size = size.to_logical(scale);
        Self { x: pos.x, y: pos.y, width: size.width, height: size.height }
    }

    fn size(self) -> LogicalSize<u32> {
        LogicalSize::new(self.width, self.height)
    }
}

fn displays(app: &AppHandle) -> Vec<Display> {
    let mut monitors = app.available_monitors().unwrap_or_default();
    if let Ok(Some(primary)) = app.primary_monitor() {
        monitors.sort_by_key(|m| m.position() != primary.position());
    }
    monitors.iter().filter_map(|m| {
        let work = m.work_area();
        let area = Frame::from_pixels(work.position, work.size, m.scale_factor());
        (area.width > 0 && area.height > 0).then_some(Display { name: m.name().cloned(), area, scale: m.scale_factor() })
    }).collect()
}

impl State {
    fn place(&mut self, displays: &[Display], saving: bool) -> bool {
        let Some(primary) = displays.first() else { return false };
        // Legacy prev_x/prev_y can describe a different display. Keep the
        // saved rectangle together when choosing a display.
        let frame = self.frame;
        let mut best = 0;
        let mut target = primary;
        let mut fitted = frame;
        for display in displays {
            // The stock plugin omitted scale. Try each display's own backing scale
            // for its candidate, including the global origin on macOS.
            let candidate = if self.logical {
                frame
            } else {
                let scale = self.scale.filter(|s| s.is_finite() && *s > 0.0).unwrap_or(display.scale);
                Frame::from_pixels(PhysicalPosition::new(frame.x, frame.y),
                    PhysicalSize::new(frame.width, frame.height), scale)
            };
            let overlap = candidate.overlap(display.area);
            if overlap > best {
                best = overlap;
                target = display;
                fitted = candidate;
            }
        }
        let area = target.area;
        if saving && (best == 0 || fitted.width > area.width || fitted.height > area.height) {
            return false;
        }
        // Legacy files lack a monitor name. Require full containment before
        // clamping so a remaining sliver cannot maximize on a different screen.
        let contained = best > 0 && best == u64::from(fitted.width) * u64::from(fitted.height);
        let same_display = self.display.is_none() || self.display == target.name;
        self.maximized &= !self.fullscreen && contained && same_display;
        self.display = target.name.clone();
        if best == 0 {
            fitted = Frame { width: 1280, height: 820, ..Frame::default() };
        }
        fitted.width = fitted.width.min(area.width);
        fitted.height = fitted.height.min(area.height);
        let fit = |pos: i32, start: i32, room: u32| {
            if best == 0 { start.saturating_add_unsigned(room / 2) }
            else { pos.clamp(start, start.saturating_add_unsigned(room)) }
        };
        fitted.x = fit(fitted.x, area.x, area.width - fitted.width);
        fitted.y = fit(fitted.y, area.y, area.height - fitted.height);
        self.fullscreen = false;
        self.logical = true;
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
    // Preserve the last normal geometry while AppKit owns the frame.
    if window.is_minimized()? { return Ok(()) }
    if window.is_fullscreen()? {
        if let Some(state) = states.get_mut(window.label()) {
            state.maximized = false;
        }
        return Ok(());
    }
    let mut state = State {
        maximized: window.is_maximized()?,
        decorated: window.is_decorated()?,
        visible: window.is_visible()?,
        frame: Frame::from_pixels(window.outer_position()?, window.inner_size()?, window.scale_factor()?),
        logical: true,
        ..State::default()
    };
    if !state.place(screens, true) { return Ok(()) }
    if state.maximized {
        if let Some(previous) = states.get(window.label()) {
            if previous.display == state.display && previous.frame.overlap(state.frame) > 0 {
                state.frame = previous.frame;
                state.prev_x = previous.frame.x;
                state.prev_y = previous.frame.y;
            }
        }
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
    let _ = window.set_size(f.size());
    let _ = window.set_position(LogicalPosition::new(f.x, f.y));
    if state.maximized { let _ = window.maximize(); }
    if state.visible { let _ = window.show(); }
}

fn content_bounds(inner: PhysicalSize<u32>, scale: f64) -> tauri::Rect {
    tauri::Rect {
        position: LogicalPosition::new(0, 0).into(),
        size: inner.to_logical::<f64>(scale).into(),
    }
}

// The unstable Tauri runtime hosts even the workspace as a child view. Its
// proportional auto-resize can preserve a half-size view across resizes.
// Read the actual inner size after AppKit applies the asynchronous window
// setters, including when crossing displays. Never resize browser children.
fn fit_workspace(view: &tauri::Webview) -> tauri::Result<()> {
    let window = view.window();
    let inner = window.inner_size()?;
    if inner.width > 0 && inner.height > 0 {
        view.set_bounds(content_bounds(inner, window.scale_factor()?))?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(crate) fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("window-state")
        .on_webview_ready(|view| {
            if tracks_window_state(view.label()) {
                let _ = view.set_auto_resize(false);
                restore(view.window());
                let _ = fit_workspace(&view);
            }
        })
        .on_event(|app, event| match event {
            tauri::RunEvent::Exit => save(app),
            tauri::RunEvent::WindowEvent {
                label, event: WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. }, ..
            } if tracks_window_state(label) => {
                if let Some(view) = app.get_webview(label) {
                    let _ = fit_workspace(&view);
                }
            }
            _ => {}
        })
        .build()
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_window_state::Builder::new().with_filter(tracks_window_state).build()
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
    #[cfg(target_os = "macos")]
    let closing = app.clone();
    window.on_window_event(move |event| {
        #[cfg(target_os = "macos")]
        if matches!(event, WindowEvent::CloseRequested { .. }) {
            save(&closing);
        }
        if is_geometry_event(event) {
            let _ = tx.send(());
        }
    });
    std::thread::spawn(move || {
        while rx.recv().is_ok() {
            // Each arriving ping resets the quiet window; a burst is one save at its end.
            while rx.recv_timeout(SAVE_DEBOUNCE).is_ok() {}
            let saver = app.clone();
            let _ = app.run_on_main_thread(move || {
                #[cfg(target_os = "macos")]
                save(&saver);
                #[cfg(not(target_os = "macos"))]
                {
                    use tauri_plugin_window_state::{AppHandleExt, StateFlags};
                    let _ = saver.save_window_state(StateFlags::all());
                }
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
        Display { name: Some("internal".into()), area: Frame { x: 0, y: 30, width: 1728, height: 1055 }, scale: 2.0 }
    }

    fn sidecar() -> Display {
        Display { name: Some("tablet".into()), area: Frame { x: 1728, y: 50, width: 1794, height: 1314 }, scale: 2.0 }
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
        assert_eq!(states["main"].prev_x, 1728);
        for _ in 0..3 {
            let mut next = serde_json::from_slice(&serde_json::to_vec(&states).unwrap()).unwrap();
            repair(&mut next, &screens);
            assert_eq!(next, states);
        }
        repair(&mut states, &[laptop()]);
        assert_eq!(states["main"].frame, Frame { x:224, y:147, width:1280, height:820 });
    }

    #[test]
    fn refuses_oversize_and_disconnected_saves() {
        for (x, width, height) in [(2560,10194,1314), (2560,800,1315), (4000,800,600), (0,0,600)] {
            let mut state = State { logical:true, frame: Frame { x, y:204, width, height }, ..State::default() };
            assert!(!state.place(&[laptop(), sidecar()], true));
        }
    }

    #[test]
    fn most_overlap_wins_and_title_bar_stays_inside_work_area() {
        let mut state = State {
            logical:true, frame: Frame { x:1600, y:-50, width:750, height:550 },
            ..State::default()
        };
        assert!(state.place(&[laptop(), sidecar()], false));
        assert_eq!(state.frame, Frame { x:1728, y:50, width:750, height:550 });
        assert!(state.place(&[laptop(), sidecar()], true));
        assert_eq!(state.frame.x, 1728);
    }

    fn assert_workspace(frame: Frame, inner: PhysicalSize<u32>, scale: f64, w: u32, h: u32) {
        assert_eq!(frame.size(), LogicalSize::new(w, h));
        let bounds = content_bounds(inner, scale);
        assert_eq!(bounds.position, tauri::Position::Logical(LogicalPosition::new(0.0, 0.0)));
        assert_eq!(bounds.size, tauri::Size::Logical(LogicalSize::new(w as f64, h as f64)));
    }

    fn extended_sidecar() -> Display {
        Display { name: Some("tablet".into()), area: Frame { x: 2560, y: 204, width: 1794, height: 1314 }, scale: 2.0 }
    }

    #[test]
    fn legacy_fullscreen_never_returns_and_maximize_requires_sidecar() {
        let legacy: State = serde_json::from_str(
            r#"{"width":3430,"height":1296,"x":5120,"y":408,"prev_x":6974,"prev_y":820,
                "maximized":true,"fullscreen":true}"#
        ).unwrap();
        for (maximized, fullscreen) in [(true, true), (false, true), (true, false)] {
            let mut state = State { maximized, fullscreen, ..legacy.clone() };
            let mut unplugged = state.clone();
            assert!(state.place(&[laptop(), extended_sidecar()], false));
            assert_eq!(state.frame, Frame { x:2560, y:204, width:1715, height:648 });
            assert_workspace(state.frame, PhysicalSize::new(3430,1296), 2.0, 1715, 648);
            assert!(!state.fullscreen);
            assert_eq!(state.maximized, maximized && !fullscreen);

            assert!(unplugged.place(&[laptop()], false));
            assert_eq!(unplugged.frame, Frame { x:224, y:147, width:1280, height:820 });
            assert_workspace(unplugged.frame, PhysicalSize::new(2560,1640), 2.0, 1280, 820);
            assert!(!unplugged.maximized && !unplugged.fullscreen);
            assert!(state.place(&[laptop()], false));
            assert_eq!(state, unplugged);
        }
    }

    #[test]
    fn replacement_display_or_partial_overlap_cannot_inherit_maximize() {
        let mut state = State {
            frame: Frame { x: 2600, y: 300, width: 1200, height: 800 },
            logical: true, maximized: true, ..State::default()
        };
        assert!(state.place(&[laptop(), extended_sidecar()], true));
        assert!(state.maximized);
        let replacement = Display { name: Some("external".into()), ..extended_sidecar() };
        assert!(state.place(&[laptop(), replacement], false));
        assert!(!state.maximized);
        assert_eq!(state.frame.x, 2600);

        state.display = None;
        state.maximized = true;
        state.frame.x = 1600;
        assert!(state.place(&[laptop()], false));
        assert!(!state.maximized);
        assert_eq!(state.frame.x, 528);
    }

    #[test]
    fn sidecar_restore_converts_pixels_once_then_follows_live_resizes() {
        let mut state: State = serde_json::from_str(
            r#"{"x":5120,"y":410,"width":1774,"height":1294,"scale":2}"#
        ).unwrap();
        for scale in [2.0, 1.0, 2.0] {
            let screens = [laptop(), Display { scale, ..extended_sidecar() }];
            assert!(state.place(&screens, false));
            assert_eq!((state.frame.x, state.frame.y), (2560, 205));
            let inner = if scale == 2.0 { PhysicalSize::new(1774,1294) } else { PhysicalSize::new(887,647) };
            assert_workspace(state.frame, inner, scale, 887, 647);
            let resized = LogicalSize::new(920, 700).to_physical(scale);
            let frame = Frame::from_pixels(PhysicalPosition::new(0,0), resized, scale);
            assert_workspace(frame, resized, scale, 920, 700);
            state = serde_json::from_slice(&serde_json::to_vec(&state).unwrap()).unwrap();
        }
    }
}

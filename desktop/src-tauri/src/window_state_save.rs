// #14513: window state must survive a kill, not only the plugin's clean-exit write. The plugin
// flushes the file on RunEvent::Exit; an update install or a signal ends the process without
// that event, so the relaunch restores a stale snapshot. This module flushes on the main
// window's own geometry events instead, debounced. The plugin and its exit write stay.
use std::sync::mpsc;
use std::time::Duration;
use tauri::{AppHandle, Manager, WindowEvent};
use tauri_plugin_window_state::AppHandleExt;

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

/// The window events that carry new geometry: Moved and Resized. Fullscreen has no event of
/// its own — enter and exit arrive as Resized — so it rides along, and a save reads the live
/// fullscreen state anyway. Pure over the event so cargo test can pin the rule.
pub(crate) fn is_geometry_event(event: &WindowEvent) -> bool {
    matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_))
}

/// Arm the debounced saver on a workspace window: every geometry event pings a watcher thread,
/// which waits for the stream to go quiet, then flushes the state file on the main thread
/// (AppKit geometry reads are main-thread-only). A closed channel ends the thread; the
/// plugin's exit write and in-memory cache are untouched.
pub(crate) fn arm(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    arm_window(&window.as_ref().window());
}

pub(crate) fn arm_window(window: &tauri::Window) {
    let (tx, rx) = mpsc::channel::<()>();
    let app = window.app_handle().clone();
    window.on_window_event(move |event| {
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
                // A failed write is dropped the way the plugin drops its own exit write.
                if saver
                    .save_window_state(tauri_plugin_window_state::StateFlags::all())
                    .is_ok()
                {
                    #[cfg(target_os = "macos")]
                    sanitize(&saver.config().identifier);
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
        assert!(is_geometry_event(&WindowEvent::Moved(
            PhysicalPosition::new(10, 20)
        )));
        assert!(is_geometry_event(&WindowEvent::Resized(PhysicalSize::new(
            800, 600
        ))));
        // Fullscreen enter/exit arrives as Resized, so it is covered by the same arm.
        assert!(is_geometry_event(&WindowEvent::Resized(PhysicalSize::new(
            1920, 1080
        ))));
        assert!(!is_geometry_event(&WindowEvent::Focused(true)));
        assert!(!is_geometry_event(&WindowEvent::Focused(false)));
        assert!(!is_geometry_event(&WindowEvent::Destroyed));
    }

    #[test]
    fn workspace_windows_are_remembered() {
        assert!(tracks_window_state("main"));
        assert!(tracks_window_state("project-7472616e746f72"));
        for label in [
            "browser-trantor",
            "bv-trantor-pop0",
            "bv-trantor-pg1",
            "browser-drill-browser",
        ] {
            assert!(
                !tracks_window_state(label),
                "{label} must not be restored by the window-state plugin"
            );
        }
    }

    #[test]
    fn the_debounce_window_is_about_half_a_second() {
        // ~500ms: short enough that a quit soon after a move still finds the new state on
        // disk, long enough that a drag never writes on every event.
        assert!(SAVE_DEBOUNCE >= Duration::from_millis(400));
        assert!(SAVE_DEBOUNCE <= Duration::from_millis(600));
    }
}

// #16866: leave window creation, restore and webview autoresizing entirely to Tauri.
// Plugin 2.4.1 has no pre-write filter, so also normalize its completed snapshots.
#[cfg(target_os = "macos")]
pub(crate) fn sanitize(identifier: &str) {
    let Some(home) = std::env::home_dir() else {
        return;
    };
    let path = home
        .join("Library/Application Support")
        .join(identifier)
        .join(tauri_plugin_window_state::DEFAULT_FILENAME);
    if let Err(err) = frames::repair_file(&path, &frames::active_displays()) {
        if err.kind() != std::io::ErrorKind::NotFound {
            eprintln!("window state repair failed: {err}");
        }
    }
}

#[cfg(any(target_os = "macos", test))]
mod frames {
    use serde_json::{Map, Value};
    use std::{fs, io, path::Path};

    #[derive(Clone, Copy, Debug, PartialEq)]
    pub(super) struct Frame {
        x: i64,
        y: i64,
        width: i64,
        height: i64,
    }

    impl Frame {
        // Tao scales the global origin as well as the size by this display's scale.
        fn physical(x: f64, y: f64, width: f64, height: f64, scale: f64) -> Self {
            let px = |v: f64| (v * scale).round() as i64;
            Self {
                x: px(x),
                y: px(y),
                width: px(width),
                height: px(height),
            }
        }

        fn coord(entry: &Value, key: &str) -> Option<i64> {
            i32::try_from(entry.get(key)?.as_i64()?).ok().map(i64::from)
        }

        fn read(entry: &Value) -> Option<Self> {
            let frame = Self {
                x: Self::coord(entry, "x")?,
                y: Self::coord(entry, "y")?,
                width: Self::coord(entry, "width")?,
                height: Self::coord(entry, "height")?,
            };
            (frame.width > 0 && frame.height > 0).then_some(frame)
        }

        fn previous(self, entry: &Value) -> Option<Self> {
            Some(Self {
                x: Self::coord(entry, "prev_x")?,
                y: Self::coord(entry, "prev_y")?,
                ..self
            })
        }

        fn overlap(self, other: Self) -> i64 {
            let w = (self.x + self.width).min(other.x + other.width) - self.x.max(other.x);
            let h = (self.y + self.height).min(other.y + other.height) - self.y.max(other.y);
            w.max(0) * h.max(0)
        }

        fn fit(self, displays: &[Self]) -> Option<Self> {
            let screen = displays.iter().max_by_key(|d| self.overlap(**d))?;
            if self.overlap(*screen) == 0 {
                return None;
            }
            let width = self.width.min(screen.width);
            let height = self.height.min(screen.height);
            Some(Self {
                x: self.x.clamp(screen.x, screen.x + screen.width - width),
                y: self.y.clamp(screen.y, screen.y + screen.height - height),
                width,
                height,
            })
        }
    }

    #[cfg(target_os = "macos")]
    pub(super) fn active_displays() -> Vec<Frame> {
        use core_graphics::display::CGDisplay;
        CGDisplay::active_displays()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|id| {
                let display = CGDisplay::new(id);
                let bounds = display.bounds();
                let mode = display.display_mode()?;
                let scale = mode.pixel_width() as f64 / mode.width() as f64;
                if !scale.is_finite() || scale <= 0.0 {
                    return None;
                }
                let frame = Frame::physical(
                    bounds.origin.x,
                    bounds.origin.y,
                    bounds.size.width,
                    bounds.size.height,
                    scale,
                );
                (frame.width > 0 && frame.height > 0).then_some(frame)
            })
            .collect()
    }

    fn sanitize_entries(entries: &mut Map<String, Value>, displays: &[Frame]) {
        entries.retain(|_, entry| {
            let Some(frame) = Frame::read(entry).and_then(|f| f.fit(displays)) else {
                return false;
            };
            // Both origins share the repaired size. Keep the previous pair only if it fits as-is.
            let previous = frame
                .previous(entry)
                .filter(|prev| prev.fit(displays) == Some(*prev))
                .unwrap_or(frame);
            entry["prev_x"] = previous.x.into();
            entry["prev_y"] = previous.y.into();
            entry["fullscreen"] = false.into();
            entry["maximized"] = false.into();
            entry["x"] = frame.x.into();
            entry["y"] = frame.y.into();
            entry["width"] = frame.width.into();
            entry["height"] = frame.height.into();
            true
        });
    }

    pub(super) fn repair_file(path: &Path, displays: &[Frame]) -> io::Result<()> {
        // A transient failure to enumerate displays is not evidence of a disconnect.
        if displays.is_empty() {
            return Ok(());
        }
        let mut entries: Map<String, Value> = serde_json::from_slice(&fs::read(path)?)?;
        let original = entries.clone();
        sanitize_entries(&mut entries, displays);
        if entries != original {
            let temp = path.with_extension(format!("{}.tmp", std::process::id()));
            fs::write(&temp, serde_json::to_vec_pretty(&entries)?)?;
            fs::rename(temp, path)?;
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use serde_json::json;

        fn displays() -> [Frame; 2] {
            [
                Frame::physical(0., 0., 1728., 1117., 2.),
                Frame::physical(2560., 0., 1794., 1345., 2.),
            ]
        }

        fn saved() -> Map<String, Value> {
            serde_json::from_value(json!({"main": {
                "x":5120, "y":408, "width":3430, "height":1296,
                "prev_x":7064, "prev_y":0, "fullscreen":true,
                "maximized":true, "visible":true, "decorated":false
            }}))
            .unwrap()
        }

        #[test]
        fn connected_sidecar_retains_exact_pixels_and_opens_normal() {
            let mut entries = saved();
            let mut expected = entries.clone();
            expected["main"]["fullscreen"] = false.into();
            expected["main"]["maximized"] = false.into();
            expected["main"]["prev_x"] = 5120.into();
            expected["main"]["prev_y"] = 408.into();
            sanitize_entries(&mut entries, &displays());
            assert_eq!(entries, expected);
        }

        #[test]
        fn sidecar_previous_position_must_fit_the_whole_frame() {
            let mut entries: Map<String, Value> = serde_json::from_value(json!({"main": {
                "x":5120, "y":408, "width":3588, "height":2628,
                "prev_x":8126, "prev_y":410, "maximized":false, "fullscreen":false
            }}))
            .unwrap();
            // Model a vertically offset Sidecar where the reported current frame fits.
            let mut screens = displays();
            screens[1].y = 408;
            sanitize_entries(&mut entries, &screens);
            let main = &entries["main"];
            assert_eq!(main["prev_x"], 5120);
            assert_eq!(main["prev_y"], 408);
            assert_eq!(main["x"], 5120);
            assert_eq!(main["y"], 408);

            // A different display arrangement may also require clamping the current frame.
            sanitize_entries(&mut entries, &displays());
            assert_eq!(entries["main"]["prev_y"], 62);
            assert_eq!(entries["main"]["prev_y"], entries["main"]["y"]);
        }

        #[test]
        fn valid_previous_position_on_another_display_is_preserved() {
            let mut entries = saved();
            entries["main"]["prev_x"] = 26.into();
            entries["main"]["prev_y"] = 938.into();
            sanitize_entries(&mut entries, &displays());
            assert_eq!(entries["main"]["prev_x"], 26);
            assert_eq!(entries["main"]["prev_y"], 938);
        }

        #[test]
        fn disconnected_sidecar_falls_back_to_plugin_defaults() {
            let mut entries = saved();
            sanitize_entries(&mut entries, &displays()[..1]);
            assert!(!entries.contains_key("main"));
        }

        #[test]
        fn oversized_file_repaired_once_including_other_windows() {
            let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent-bus-out");
            fs::create_dir_all(&dir).unwrap();
            let path = dir.join(format!("window-state-{}.json", std::process::id()));
            let mut entries = saved();
            entries["main"]["width"] = 20388.into();
            entries["main"]["height"] = 2628.into();
            entries.insert(
                "project-a".into(),
                json!({"x":0,"y":0,"width":5000,"height":5000}),
            );
            entries.insert("bv-old".into(), json!({"x":0,"y":0,"width":0,"height":20}));
            fs::write(&path, serde_json::to_vec(&entries).unwrap()).unwrap();
            repair_file(&path, &displays()).unwrap();
            let first = fs::read(&path).unwrap();
            repair_file(&path, &displays()).unwrap();
            let second = fs::read(&path).unwrap();
            fs::remove_file(path).unwrap();
            assert_eq!(first, second);
            let repaired: Map<String, Value> = serde_json::from_slice(&first).unwrap();
            assert_eq!(
                Frame::read(&repaired["main"]),
                Some(Frame {
                    x: 5120,
                    y: 62,
                    width: 3588,
                    height: 2628
                })
            );
            assert_eq!(Frame::read(&repaired["project-a"]), Some(displays()[0]));
            for key in ["main", "project-a"] {
                assert_eq!(repaired[key]["prev_x"], repaired[key]["x"]);
                assert_eq!(repaired[key]["prev_y"], repaired[key]["y"]);
            }
            assert!(!repaired.contains_key("bv-old"));
        }

        #[test]
        fn largest_overlap_wins_across_mixed_scales_and_negative_origins() {
            let left = Frame::physical(-1920., -100., 1920., 1080., 1.);
            let crossing = Frame {
                x: -800,
                y: -10,
                width: 1000,
                height: 600,
            };
            assert_eq!(
                crossing.fit(&[left, displays()[0]]),
                Some(Frame {
                    x: -1000,
                    ..crossing
                })
            );
        }
    }
}

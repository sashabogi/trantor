use std::collections::{HashMap, HashSet};
use tauri::{DragDropEvent, Manager, RunEvent, WebviewEvent, WindowEvent};

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
enum Phase {
    Entered,
    Updated,
    Performed,
    Exited,
}

impl Phase {
    fn name(self) -> &'static str {
        match self {
            Self::Entered => "entered",
            Self::Updated => "updated",
            Self::Performed => "performed",
            Self::Exited => "exited",
        }
    }
}

#[derive(Default)]
struct DragTrace {
    seen: HashSet<Phase>,
    last_point: Option<tauri::PhysicalPosition<f64>>,
}

impl DragTrace {
    fn record(&mut self, event: &DragDropEvent) -> Option<String> {
        let (phase, point) = match event {
            DragDropEvent::Enter { position, .. } => (Phase::Entered, Some(*position)),
            DragDropEvent::Over { position } => (Phase::Updated, Some(*position)),
            DragDropEvent::Drop { position, .. } => (Phase::Performed, Some(*position)),
            DragDropEvent::Leave => (Phase::Exited, None),
            _ => return None,
        };
        if matches!(phase, Phase::Entered | Phase::Updated)
            && (self.seen.contains(&Phase::Performed) || self.seen.contains(&Phase::Exited))
        {
            self.seen.clear();
            self.last_point = None;
        }
        if let Some(point) = point {
            self.last_point = Some(point);
        }
        if !self.seen.insert(phase) {
            return None;
        }
        let source = if point.is_some() {
            "event"
        } else if self.last_point.is_some() {
            "last"
        } else {
            "none"
        };
        let location = self
            .last_point
            .map(|p| format!("{},{}", p.x, p.y))
            .unwrap_or_else(|| "unknown".into());
        Some(format!(
            "phase={} point={location} point_source={source}",
            phase.name()
        ))
    }
}

#[cfg(target_os = "macos")]
fn screen_info(window: &tauri::Window) -> String {
    let Ok(ptr) = window.ns_window() else {
        return "screen=unknown scale=unknown".into();
    };
    // SAFETY: plugin events run on the main thread and the live Tauri window owns this NSWindow.
    let Some(window) = (unsafe { ptr.cast::<objc2_app_kit::NSWindow>().as_ref() }) else {
        return "screen=unknown scale=unknown".into();
    };
    let name = window
        .screen()
        .map(|screen| screen.localizedName().to_string());
    format!(
        "screen={:?} scale={}",
        name.as_deref().unwrap_or("unknown"),
        window.backingScaleFactor()
    )
}

#[cfg(not(target_os = "macos"))]
fn screen_info(window: &tauri::Window) -> String {
    let name = window
        .current_monitor()
        .ok()
        .flatten()
        .and_then(|m| m.name().cloned());
    let scale = window
        .scale_factor()
        .map(|s| s.to_string())
        .unwrap_or_else(|_| "unknown".into());
    format!(
        "screen={:?} scale={scale}",
        name.as_deref().unwrap_or("unknown")
    )
}

// #15451: trace Wry's native delivery separately from JavaScript to locate lost Sidecar drops.
pub(crate) fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    let mut drags: HashMap<(bool, String), (String, DragTrace)> = HashMap::new();
    tauri::plugin::Builder::new("drag-trace")
        .on_event(move |app, event| {
            let (label, child, event) = match event {
                RunEvent::WindowEvent {
                    label,
                    event: WindowEvent::DragDrop(event),
                    ..
                } => (label, false, event),
                RunEvent::WebviewEvent {
                    label,
                    event: WebviewEvent::DragDrop(event),
                    ..
                } => (label, true, event),
                RunEvent::WindowEvent {
                    label,
                    event: WindowEvent::Destroyed,
                    ..
                } => {
                    drags.retain(|_, (owner, _)| owner != label);
                    return;
                }
                _ => return,
            };
            let window = if child {
                app.get_webview(label).map(|v| v.window())
            } else {
                app.get_window(label)
            };
            let Some(window) = window else { return };
            let (_, trace) = drags
                .entry((child, label.clone()))
                .or_insert_with(|| (window.label().into(), DragTrace::default()));
            let Some(detail) = trace.record(event) else {
                return;
            };
            crate::app_trace(&format!(
                "drag #15451 native window={:?} {}={label:?} role={} {detail} {}",
                window.label(),
                if child { "webview" } else { "window_event" },
                if child && label == window.label() { "main" } else { "child" },
                screen_info(&window)
            ));
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn over(x: f64, y: f64) -> DragDropEvent {
        DragDropEvent::Over {
            position: tauri::PhysicalPosition::new(x, y),
        }
    }

    fn enter() -> DragDropEvent {
        DragDropEvent::Enter {
            paths: vec![],
            position: tauri::PhysicalPosition::new(12.0, 34.0),
        }
    }

    fn drop_event() -> DragDropEvent {
        DragDropEvent::Drop {
            paths: vec![],
            position: tauri::PhysicalPosition::new(50.0, 60.0),
        }
    }

    #[test]
    fn many_updates_write_once_but_exit_uses_the_latest_point() {
        let mut trace = DragTrace::default();
        assert!(trace.record(&enter()).unwrap().contains("phase=entered"));
        assert!(trace.record(&enter()).is_none());
        assert!(trace
            .record(&over(1.0, 2.0))
            .unwrap()
            .contains("phase=updated"));
        for x in 2..1000 {
            assert!(trace.record(&over(x as f64, 3.0)).is_none());
        }
        assert_eq!(
            trace.record(&DragDropEvent::Leave).unwrap(),
            "phase=exited point=999,3 point_source=last"
        );
        assert!(trace.record(&DragDropEvent::Leave).is_none());
    }

    #[test]
    fn drop_and_cancel_both_rearm_the_next_drag() {
        let mut trace = DragTrace::default();
        for end in [drop_event(), DragDropEvent::Leave, drop_event()] {
            assert!(trace.record(&enter()).is_some());
            assert!(trace.record(&over(4.0, 5.0)).is_some());
            assert!(trace.record(&end).is_some());
            assert!(trace.record(&end).is_none());
        }
    }

    #[test]
    fn mid_drag_subscription_and_missing_leave_point_are_explicit() {
        let mut trace = DragTrace::default();
        assert_eq!(
            trace.record(&DragDropEvent::Leave).unwrap(),
            "phase=exited point=unknown point_source=none"
        );
        assert!(trace.record(&over(-200.0, 1200.0)).is_some());
        assert_eq!(
            trace.record(&drop_event()).unwrap(),
            "phase=performed point=50,60 point_source=event"
        );
        assert_eq!(
            trace.record(&DragDropEvent::Leave).unwrap(),
            "phase=exited point=50,60 point_source=last"
        );
        assert!(trace.record(&over(1.0, 2.0)).is_some());
    }

    #[test]
    fn windows_have_independent_drag_lifecycles() {
        let mut first = DragTrace::default();
        let mut second = DragTrace::default();
        assert!(first.record(&over(1.0, 2.0)).is_some());
        assert!(second.record(&over(1.0, 2.0)).is_some());
        assert!(first.record(&over(2.0, 3.0)).is_none());
        assert!(second.record(&over(2.0, 3.0)).is_none());
    }
}

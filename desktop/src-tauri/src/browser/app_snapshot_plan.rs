//! #14604: which webviews an app snapshot captures, and what it composites when some never
//! answer. Pure, so the platform code only walks views and draws.

use std::time::Duration;

/// How long each webview gets to hand back its snapshot before the picture is composited without it.
pub const LAYER_DEADLINE: Duration = Duration::from_secs(3);

/// What an app snapshot returns: the PNG, the webviews left out because they never answered or
/// failed, and a warning when the picture is partial.
#[derive(Debug, Clone, PartialEq)]
pub struct AppShot {
    pub png: Vec<u8>,
    pub skipped: Vec<String>,
    pub warning: Option<String>,
}

/// A rectangle in the window's content view coordinates.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Frame {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Frame {
    pub fn new(x: f64, y: f64, w: f64, h: f64) -> Self {
        Self { x, y, w, h }
    }

    fn area(&self) -> f64 {
        self.w.max(0.0) * self.h.max(0.0)
    }

    /// The overlap of two frames, or None when they share no area.
    pub fn intersect(&self, other: &Frame) -> Option<Frame> {
        let (x0, y0) = (self.x.max(other.x), self.y.max(other.y));
        let (x1, y1) = ((self.x + self.w).min(other.x + other.w), (self.y + self.h).min(other.y + other.h));
        (x1 > x0 && y1 > y0).then(|| Frame::new(x0, y0, x1 - x0, y1 - y0))
    }
}

/// One webview found in the window's view tree, as the walk saw it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Candidate {
    pub frame: Frame,
    /// isHiddenOrHasHiddenAncestor
    pub hidden: bool,
    /// its own alpha times every ancestor's
    pub alpha: f64,
    pub in_window: bool,
}

/// Why a webview is not part of the picture, or None when it is visible in the window. A webview
/// that is not on screen may never call its snapshot completion, so it is never asked.
pub fn not_visible(c: &Candidate, content: &Frame) -> Option<&'static str> {
    if !c.in_window {
        return Some("detached");
    }
    if c.hidden {
        return Some("hidden");
    }
    if c.alpha.is_nan() || c.alpha <= 0.0 {
        return Some("transparent");
    }
    if c.frame.area() <= 0.0 || c.frame.area().is_nan() {
        return Some("zero size");
    }
    if c.frame.intersect(content).is_none() {
        return Some("offscreen");
    }
    None
}

/// The webviews to snapshot (indices into `found`, in tree order, which is drawing order) and the
/// one taken as the app's main webview: the largest visible one.
pub fn select(found: &[Candidate], content: &Frame) -> (Vec<usize>, Option<usize>) {
    let keep: Vec<usize> = (0..found.len()).filter(|&i| not_visible(&found[i], content).is_none()).collect();
    let visible_area = |i: usize| found[i].frame.intersect(content).map_or(0.0, |f| f.area());
    let main = keep.iter().copied().fold(None, |best: Option<usize>, i| match best {
        Some(b) if visible_area(b) >= visible_area(i) => Some(b),
        _ => Some(i),
    });
    (keep, main)
}

/// Where one webview's snapshot stands.
#[derive(Debug, Clone, PartialEq)]
pub enum LayerState {
    Pending,
    Done,
    Failed(String),
}

pub fn all_answered(states: &[LayerState]) -> bool {
    states.iter().all(|s| *s != LayerState::Pending)
}

/// What to do once every webview answered or the deadline passed.
#[derive(Debug, Clone, PartialEq)]
pub enum Settled {
    /// Draw these layers (in order); report the rest as skipped.
    Composite { draw: Vec<usize>, skipped: Vec<String>, warning: Option<String> },
    Fail(String),
}

/// Composites whatever arrived, as long as the main webview did; `labels` names each layer.
pub fn settle(states: &[LayerState], labels: &[String], main: usize) -> Settled {
    let label = |i: usize| labels.get(i).cloned().unwrap_or_else(|| format!("webview {i}"));
    let why = |s: &LayerState| match s {
        LayerState::Pending => "did not answer in time".to_string(),
        LayerState::Failed(e) => e.clone(),
        LayerState::Done => String::new(),
    };
    match states.get(main) {
        Some(LayerState::Done) => {}
        Some(other) => return Settled::Fail(format!("the app's main webview gave no snapshot: {}", why(other))),
        None => return Settled::Fail("the app's main webview was not found".into()),
    }
    let draw: Vec<usize> = (0..states.len()).filter(|&i| states[i] == LayerState::Done).collect();
    let skipped: Vec<String> = (0..states.len())
        .filter(|&i| states[i] != LayerState::Done)
        .map(|i| format!("{} ({})", label(i), why(&states[i])))
        .collect();
    let warning = (!skipped.is_empty())
        .then(|| format!("{} of {} webviews left out of the picture; see skipped", skipped.len(), states.len()));
    Settled::Composite { draw, skipped, warning }
}

#[cfg(test)]
#[path = "app_snapshot_plan_tests.rs"]
mod tests;

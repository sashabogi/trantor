//! Shapes shared by the commands, the events and the agent socket.

use super::device::{Device, DEFAULT_UA};
use serde::{Deserialize, Serialize};

/// Logical pixels, relative to the main window's content.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    pub const DEFAULT: Rect = Rect { x: 0.0, y: 0.0, w: 900.0, h: 600.0 };

    /// A rect the OS can lay out: finite and at least 1x1.
    pub fn sane(self) -> Rect {
        let fix = |v: f64| if v.is_finite() { v } else { 0.0 };
        Rect { x: fix(self.x), y: fix(self.y), w: fix(self.w).max(1.0), h: fix(self.h).max(1.0) }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Driver {
    pub session: String,
    pub label: String,
    pub action: String,
    pub since: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NavigationFailure {
    pub url: String,
    pub reason: String,
    /// #17675: a page on this Mac whose server is not running, which is not a page error.
    #[serde(default)]
    pub stopped: bool,
}

/// One entry of the page strip.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct PageState {
    pub id: String,
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub driver: Option<Driver>,
    /// Remembered from the last run and not yet loaded: no webview exists until the tab opens or an agent uses it.
    #[serde(default)]
    pub restored: bool,
    #[serde(default)]
    pub error: Option<NavigationFailure>,
    /// #17761: what the page is listening or watching with right now.
    #[serde(default)]
    pub capture: Option<Devices>,
}

#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
pub struct Devices {
    pub microphone: bool,
    pub camera: bool,
}

/// An origin as WebKit gives it: port 0 is the scheme's default.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WebOrigin {
    pub scheme: String,
    pub host: String,
    pub port: u16,
}

/// #17761: a page's request, held by WebKit until the backend is told the answer for `id`.
#[derive(Debug, Clone, PartialEq)]
pub struct CaptureRequest {
    pub id: u64,
    pub devices: Devices,
    /// The page in the tab, and the frame in it that asked (the same for the page itself).
    pub top: WebOrigin,
    pub frame: WebOrigin,
}

/// The top-level url, title, loading, driver and history flags describe the active page.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BrowserState {
    pub project: String,
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub can_back: bool,
    pub can_forward: bool,
    pub popped_out: bool,
    pub driver: Option<Driver>,
    pub held_by_user: bool,
    pub pages: Vec<PageState>,
    pub active_page: String,
    pub zoom: f64,
    pub user_agent: String,
    pub emulation: Option<Device>,
    /// #17761: the active page's open question about the microphone or camera. In the state, not an
    /// event, so a tab or pop-out that mounts late still shows it.
    #[serde(default)]
    pub device_ask: Option<Ask>,
    /// #17761: macOS keeps Trantor from these, so no page can have them.
    #[serde(default)]
    pub device_denied: Option<Devices>,
}

impl Default for BrowserState {
    fn default() -> Self {
        BrowserState {
            project: String::new(),
            url: String::new(),
            title: String::new(),
            loading: false,
            can_back: false,
            can_forward: false,
            popped_out: false,
            driver: None,
            held_by_user: false,
            pages: Vec::new(),
            active_page: String::new(),
            zoom: 1.0,
            user_agent: DEFAULT_UA.to_string(),
            emulation: None,
            device_ask: None,
            device_denied: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistoryEntry {
    pub url: String,
    pub title: String,
    pub at: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Favorite {
    pub url: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Permission {
    pub host: String,
    pub rule: String,
    /// #17761: "microphone" or "camera" for a site's own permission; absent for agents opening a host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    /// The page an embedded site was allowed in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_host: Option<String>,
}

/// Payload of `browser://ask`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Ask {
    pub project: String,
    pub id: String,
    pub session: String,
    pub label: String,
    pub host: String,
    /// "evaluate" when the ask is for running a script; "microphone", "camera" or "camera_microphone"
    /// when the site itself asks (#17761); absent for a plain host ask.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// #17761: the page around an embedded frame that asks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_host: Option<String>,
}

/// One line of the Steps list.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Step {
    pub session: String,
    pub label: String,
    pub action: String,
    pub at: u64,
    pub ok: bool,
}

/// An error with one of the contract's codes (plus `bad_request` and `unsupported`).
#[derive(Debug, Clone, PartialEq)]
pub struct BrowserError {
    pub code: &'static str,
    pub message: String,
}

impl BrowserError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        BrowserError { code, message: message.into() }
    }
}

impl std::fmt::Display for BrowserError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

pub type BrowserResult<T> = Result<T, BrowserError>;

/// What the webview layer reports back to the core.
#[derive(Debug, Clone, PartialEq)]
pub enum BackendEvent {
    /// A navigation in ANY frame (wry asks the hook about embedded frames too): not the page's url.
    Navigated(String),
    LoadStarted(String),
    LoadFinished(String),
    LoadFailed(NavigationFailure),
    Title(String),
    /// The site asked for a new window (window.open, target=_blank, a sign-in popup).
    NewWindow(String),
    /// The page called window.close().
    CloseRequested,
    /// What the webview itself says now, sampled even while the page is hidden. `loading` is a
    /// level, the rest are set only when they changed since the last sample.
    Observed { url: Option<String>, title: Option<String>, loading: bool, can_back: Option<bool>, can_forward: Option<bool> },
    PopoutClosed,
    /// #17675: a person clicked, typed or scrolled in the page.
    PersonUsed,
    /// #17761: WebKit waits for an answer about the microphone or camera.
    CaptureRequested(CaptureRequest),
    /// #17761: what the page holds now, sampled with `Observed`.
    Capturing { level: Devices, on_screen: bool },
    /// #17761: the page did not answer the look this time. Its limits still run.
    Unread,
    /// #17761: macOS itself refused the page.
    CaptureSystemRefused(Devices),
    /// #14598: Cmd+plus (1), Cmd+minus (-1) or Cmd+0 (0) pressed while the page had focus.
    ZoomKey(i8),
    /// #14561: the pop-out window's content size changed (sampled by the poller, since its
    /// resize events stopped arriving); the core rescales a device preset to the new width.
    PopoutResized { w: f64, h: f64 },
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn lock<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

//! The browser's brain: per-project pages and state, take-over gating, host rules, the driver line
//! and the agent ops. It talks to the pages only through `Backend`, so it runs headless in tests.

use super::device::{self, Device};
use super::hosts::{Choice, Decision, FrameStore, HostRules};
use super::scripts;
use super::store::Store;
use super::types::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::{Duration, Instant};

#[path = "capture_rules.rs"]
mod capture_rules;
pub use capture_rules::Question;
use capture_rules::{DeviceGrant, PageCapture};

/// #17761: looked at on the main thread in the same step as what it guards.
pub type Confirm = Box<dyn FnOnce() -> bool + Send>;
/// #17761: what the person pressed in the confirmation.
pub type Answered = Box<dyn FnOnce(Choice) + Send>;
pub type Gate = Arc<dyn Fn() -> BrowserResult<()> + Send + Sync>;

/// Events carry the project and the page they came from ("" for the project's pop-out window).
pub type Sink = Arc<dyn Fn(&str, &str, BackendEvent) + Send + Sync>;

/// How a page is created: the frame is already the letterboxed one, `ua` the full string.
pub struct PageSpec {
    pub rect: Rect,
    pub visible: bool,
    pub ua: String,
    pub popup: bool,
    pub zoom: f64,
}

/// The webview layer. macOS implements it over WKWebView, other targets answer "not supported".
pub trait Backend: Send + Sync {
    fn set_sink(&self, sink: Sink);
    fn claim_workspace(&self, _project: &str) -> BrowserResult<()> { Ok(()) }
    /// True when native pages were closed because no other workspace can host them.
    fn release_workspace(&self, _project: &str) -> BrowserResult<bool> { Ok(false) }
    fn open_page(&self, project: &str, page: &str, url: &str, spec: PageSpec) -> BrowserResult<()>;
    fn set_rect(&self, project: &str, page: &str, rect: Rect) -> BrowserResult<()>;
    fn set_visible(&self, project: &str, page: &str, visible: bool) -> BrowserResult<()>;
    fn navigate(&self, project: &str, page: &str, url: &str) -> BrowserResult<()>;
    /// Runs a script and waits for its JSON result.
    fn eval(&self, project: &str, page: &str, js: &str, timeout: Duration) -> BrowserResult<String>;
    /// Runs a script without waiting (back, forward and reload may unload the page first).
    fn run_script(&self, project: &str, page: &str, js: &str) -> BrowserResult<()>;
    fn history(&self, project: &str, page: &str) -> (bool, bool);
    fn snapshot(&self, project: &str, page: &str, clip: Option<Rect>) -> BrowserResult<Vec<u8>>;
    fn app_snapshot(&self, _window: &str, _project: &str) -> BrowserResult<super::app_snapshot_plan::AppShot> {
        Err(BrowserError::new("unsupported", "app snapshots are only available on macOS"))
    }
    /// #14584: fullscreens, unfullscreens or focuses the app's own window (main or a pop-out).
    fn app_window(&self, _window: &str, _project: &str, _action: &str) -> BrowserResult<Value> {
        Err(BrowserError::new("unsupported", "app window control is only available on macOS"))
    }
    fn app_window_size(&self, _window: &str, _project: &str, _size: Option<(u32, u32)>) -> BrowserResult<Value> {
        Err(BrowserError::new("unsupported", "app window control is only available on macOS"))
    }
    /// #14584: tells the shell to show a screen (and project) through the app event the front
    /// end already uses for navigation.
    /// The gate runs on the main thread right before the event goes out.
    fn app_navigate(&self, _screen: &str, _project: &str, _gate: &Gate) -> BrowserResult<()> {
        Err(BrowserError::new("unsupported", "app navigation is only available on macOS"))
    }
    /// #14584: runs a script in the window's main webview (the shell, or a pop-out's toolbar)
    /// and waits for its JSON result. The gate runs on the main thread right before the script is sent.
    fn app_eval(&self, _window: &str, _project: &str, _js: &str, _timeout: Duration, _gate: &Gate) -> BrowserResult<String> {
        Err(BrowserError::new("unsupported", "app control is only available on macOS"))
    }
    /// Moves every page of the project into its own window.
    fn pop_out(&self, project: &str, frame: Option<Rect>) -> BrowserResult<()>;
    /// Returns the popped-out window's frame so the core can remember it.
    fn put_back(&self, project: &str, rect: Rect) -> BrowserResult<Option<Rect>>;
    /// #14561: the pop-out's toolbar webview grows while a menu or the find bar is open, then shrinks back.
    fn set_bar_height(&self, project: &str, height: f64) -> BrowserResult<()>;
    /// Closes one page; the frame comes back when it was the last page and a pop-out window went with it.
    fn close_page(&self, project: &str, page: &str) -> BrowserResult<Option<Rect>>;
    /// #17761: closes the page only if `still` says so on the main thread, in the same step. False when
    /// it said no. After an error nothing closes later.
    fn close_page_if(&self, project: &str, page: &str, still: Confirm) -> BrowserResult<bool> {
        if still() { self.close_page(project, page).map(|_| true) } else { Ok(false) }
    }
    fn set_zoom(&self, project: &str, page: &str, zoom: f64) -> BrowserResult<()>;
    fn find(&self, project: &str, page: &str, text: &str, backwards: bool) -> BrowserResult<bool>;
    fn find_clear(&self, project: &str, page: &str) -> BrowserResult<()>;
    fn inspect(&self, project: &str, page: &str) -> BrowserResult<()>;
    fn set_user_agent(&self, project: &str, page: &str, ua: &str) -> BrowserResult<()>;
    /// #17761: whether the window with this project's browser can be seen: open, not minimised and not fully covered.
    fn can_ask(&self, _project: &str) -> bool { true }
    /// #17761: asks with a native confirmation on the window that shows the page. Its buttons are the
    /// only way to a yes. It closes when `capture_answer` answers the same id.
    fn ask_device(&self, _project: &str, _question: Question, _answered: Answered) {}
    /// #17761: answers one held request; an id that is already answered or gone is ignored. A yes is
    /// asked for once more on the main thread, right before WebKit hears it.
    fn capture_answer(&self, _id: u64, _yes: Option<Confirm>) {}
    /// #17761: ends the page's capture and makes WebKit ask again before the next one.
    fn capture_stop(&self, _project: &str, _page: &str) -> BrowserResult<()> { Ok(()) }
    /// Removes cookies, storage and cache of the project's data store.
    fn clear_storage(&self, project: &str) -> BrowserResult<()>;
}

/// Where state changes go (Tauri events in the app, a recorder in tests).
pub trait Emitter: Send + Sync {
    fn state(&self, state: &BrowserState);
    fn ask(&self, ask: &Ask);
    /// An agent opened a page: the Browser tab should come forward and report its rect.
    fn reveal(&self, project: &str);
}

/// Settings that persist per project (zoom and user agent; emulation is held for the session).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Prefs {
    pub zoom: f64,
    pub user_agent: String,
    /// #14598: never saved or loaded. A saved Desktop preset letterboxed the pane at 1920x1080 on
    /// every launch; a relaunch fits the pane, like a normal browser.
    #[serde(skip)]
    pub emulation: Option<Device>,
}

impl Default for Prefs {
    fn default() -> Self {
        Prefs { zoom: 1.0, user_agent: device::DEFAULT_UA.to_string(), emulation: None }
    }
}

/// The pages of one project that survive a relaunch (popups are left out).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct SavedPages {
    pub pages: Vec<SavedPage>,
    pub active: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SavedPage {
    pub url: String,
    pub title: String,
    /// A list saved before this was recorded can't say, so its pages count as used.
    #[serde(default = "unknown_use")]
    pub used: bool,
}

fn unknown_use() -> bool { true }

#[derive(Clone)]
struct PageRec {
    /// Its webview exists. Before that a place or a show sent to the backend reaches nothing.
    built: bool,
    st: PageState,
    hidden_since: Option<Instant>,
    /// Listed without a webview, either from disk or after a hidden page was released.
    restored: bool,
    can_back: bool,
    can_forward: bool,
    popup: bool,
    /// #17675: a person opened this page or did something in it, so it is never closed on its own.
    used: bool,
    /// The page that opened this popup; closing the popup activates it again.
    opener: Option<String>,
    shown: bool,
    /// Set when a navigation was issued; a "not loading" sample inside the settle window is stale.
    awaiting: Option<Instant>,
    /// The url whose document reported ready while WebKit still said loading (a page that
    /// streams media never clears isLoading); loading samples for it are ignored.
    settled_url: Option<String>,
    driver_gen: u64,
    applied_rect: Option<Rect>,
    applied_zoom: f64,
    applied_ua: String,
    cap: PageCapture,
}

struct Proj {
    state: BrowserState,
    pages: Vec<PageRec>,
    active: String,
    prefs: Prefs,
    rect: Rect,
    /// #18965: the panel said where `rect` is. Until then it is only a size to build with, never a place to show.
    placed: bool,
    visible: bool,
    visibility_revision: u64,
    steps: Vec<Step>,
    next_page: u32,
    /// The pop-out window's content size while popped out (#14561).
    popout_size: Option<(f64, f64)>,
}

impl Proj {
    fn new(project: &str, prefs: Prefs, saved: SavedPages) -> Self {
        let mut p = Proj {
            state: BrowserState { project: project.to_string(), ..Default::default() },
            pages: Vec::new(),
            active: String::new(),
            prefs,
            rect: Rect::DEFAULT,
            placed: false,
            visible: false,
            visibility_revision: 0,
            steps: Vec::new(),
            next_page: 0,
            popout_size: None,
        };
        for s in saved.pages.iter().filter(|s| savable_url(&s.url)) {
            p.next_page += 1;
            let mut rec = PageRec::blank(&format!("pg{}", p.next_page));
            rec.restored = true;
            rec.st.url = s.url.clone();
            rec.st.title = s.title.clone();
            rec.used = s.used;
            if !s.used { rec.cap.block(); }
            rec.st.restored = true;
            p.pages.push(rec);
        }
        p.active = p.pages.get(saved.active).or(p.pages.first()).map(|r| r.st.id.clone()).unwrap_or_default();
        p.sync();
        p
    }

    /// What survives a relaunch: real, non-popup pages and the active one's place among them.
    fn saved(&self, prior_active: usize) -> SavedPages {
        let keep: Vec<&PageRec> = self.pages.iter().filter(|r| !r.popup && savable_url(&r.st.url)).collect();
        let active = keep.iter().position(|r| r.st.id == self.active).unwrap_or(prior_active.min(keep.len().saturating_sub(1)));
        SavedPages { pages: keep.iter().map(|r| SavedPage { url: r.st.url.clone(), title: r.st.title.clone(), used: r.used }).collect(), active }
    }

    /// Rebuilds the published state: the page list, and the top-level fields from the active page.
    fn sync(&mut self) {
        self.state.pages = self.pages.iter().map(|p| p.st.clone()).collect();
        self.state.active_page = self.active.clone();
        let blank = PageRec::blank("");
        let a = self.pages.iter().find(|p| p.st.id == self.active).unwrap_or(&blank);
        self.state.url = a.st.url.clone();
        self.state.title = a.st.title.clone();
        self.state.loading = a.st.loading;
        self.state.driver = a.st.driver.clone();
        self.state.can_back = a.can_back;
        self.state.can_forward = a.can_forward;
        self.state.zoom = self.prefs.zoom;
        self.state.user_agent = self.prefs.user_agent.clone();
        self.state.emulation = self.prefs.emulation.clone();
        self.state.device_denied = a.cap.system_denied();
    }

    fn page(&self, id: &str) -> Option<&PageRec> {
        self.pages.iter().find(|p| p.st.id == id)
    }

    fn after_close(&self, id: &str) -> Option<String> {
        let at = self.pages.iter().position(|r| r.st.id == id)?;
        let opener = self.pages[at].opener.as_deref().and_then(|o| self.page(o));
        opener.or_else(|| self.pages.get(if at == 0 { 1 } else { at - 1 })).map(|r| r.st.id.clone())
    }

    fn drop_page(&mut self, id: &str) {
        if self.active == id {
            self.active = self.after_close(id).unwrap_or_default();
        }
        self.pages.retain(|r| r.st.id != id);
        if self.pages.is_empty() {
            self.visible = false;
            self.state.popped_out = false;
        }
    }

    /// Used by a person, driven by an agent right now, or tied to a sign-in window.
    fn leave_open(&self, id: &str) -> bool {
        let linked = self.pages.iter().any(|r| r.opener.as_deref() == Some(id));
        self.page(id).is_none_or(|r| r.used || r.popup || linked || r.st.driver.is_some())
    }

    fn page_mut(&mut self, id: &str) -> Option<&mut PageRec> {
        self.pages.iter_mut().find(|p| p.st.id == id)
    }

    /// The frame every page takes and the page zoom that goes with it. A pop-out window fills
    /// itself, so it gets neither the letterbox nor its scale.
    fn geometry(&self) -> (Rect, f64) {
        match (&self.prefs.emulation, self.state.popped_out) {
            (Some(d), false) => {
                let lb = device::letterbox(self.rect, d);
                (lb.frame, self.prefs.zoom * lb.scale)
            }
            // #14561: popped out, the page fills its window, so the preset's width is scaled to the
            // window's width (the pane letterboxes the same preset); until the size is known, 1.
            (Some(d), true) => {
                let scale = self.popout_size.map(|(w, _)| (w / d.w).min(1.0)).unwrap_or(1.0);
                (self.rect, self.prefs.zoom * scale)
            }
            _ => (self.rect, self.prefs.zoom),
        }
    }

    fn effective_ua(&self) -> &'static str {
        let chosen = device::ua_preset(&self.prefs.user_agent).unwrap_or(device::DEFAULT_UA);
        device::ua_preset(device::effective_ua(chosen, self.prefs.emulation.as_ref())).unwrap_or(device::DEFAULT_UA)
    }

    /// Whether the active page has a place on screen: its own window, or a panel that said where it is.
    fn on_screen(&self) -> bool {
        self.state.popped_out || (self.visible && self.placed)
    }

    /// Whether a page should be on screen now.
    fn wants_shown(&self, rec: &PageRec) -> bool {
        rec.st.id == self.active && rec.st.error.is_none() && !rec.restored && !rec.st.url.is_empty() && self.on_screen()
    }
}

impl PageRec {
    fn is_stopped(&self) -> bool {
        self.st.error.as_ref().is_some_and(|e| e.stopped)
    }

    /// Its webview is gone; the page stays listed.
    fn unloaded(&mut self) {
        self.cap.unload();
        self.st.capture = None;
        self.built = false;
        self.restored = true;
        self.st.restored = true;
        self.st.loading = false;
        self.shown = false;
        self.awaiting = None;
        self.settled_url = None;
        self.applied_rect = None;
        self.can_back = false;
        self.can_forward = false;
    }

    /// #17761: the backend would not open it because it cannot refuse the microphone and camera.
    fn unguarded(&mut self, e: &BrowserError) {
        self.unloaded();
        self.st.error = Some(NavigationFailure { url: self.st.url.clone(), reason: e.message.clone(), stopped: false });
    }

    fn blank(id: &str) -> Self {
        PageRec {
            st: PageState { id: id.to_string(), ..Default::default() },
            built: false,
            hidden_since: None,
            restored: false,
            can_back: false,
            can_forward: false,
            popup: false,
            used: false,
            opener: None,
            shown: false,
            awaiting: None,
            settled_url: None,
            driver_gen: 0,
            applied_rect: None,
            applied_zoom: 1.0,
            applied_ua: String::new(),
            cap: PageCapture::default(),
        }
    }
}

const MAX_STEPS: usize = 200;
const MAX_HISTORY: usize = 500;

pub struct BrowserCore {
    backend: Arc<dyn Backend>,
    emitter: Arc<dyn Emitter>,
    hosts: Mutex<HostRules>,
    frames: Mutex<FrameStore>,
    prefs: Mutex<Store<Prefs>>,
    saved: Mutex<Store<SavedPages>>,
    history: Mutex<Store<Vec<HistoryEntry>>>,
    favorites: Mutex<Store<Vec<Favorite>>>,
    grants: Mutex<Store<Vec<DeviceGrant>>>,
    agent_ui: Mutex<Option<Instant>>,
    projects: Mutex<HashMap<String, Proj>>,
    // Serialize native close and recreation of the same label without holding the
    // state lock across AppKit calls. Event callbacks never wait on this lock.
    lifecycle: Mutex<()>,
    changed: Condvar,
    bus_dir: PathBuf,
    linger: Duration,
    load_timeout: Duration,
    eval_timeout: Duration,
    settle: Duration,
    server_alive: fn(&str) -> bool,
    ask_timeout: Duration,
    capture_grace: Duration,
    stop_wait: Duration,
    me: Weak<BrowserCore>,
}

pub struct CoreConfig {
    pub bus_dir: PathBuf,
    /// Where prefs, history and favorites persist; `None` keeps them in memory.
    pub data_dir: Option<PathBuf>,
    pub linger: Duration,
    pub load_timeout: Duration,
    pub eval_timeout: Duration,
    /// After a navigation is issued, a sample saying "not loading" is stale for this long.
    pub settle: Duration,
    /// Whether the server behind a page's address answers; only a page on this Mac can say no.
    pub server_alive: fn(&str) -> bool,
    /// #17761: an unanswered microphone or camera question is a no after this.
    pub ask_timeout: Duration,
    /// #17761: how long a page may keep listening once it is off screen. Long enough to open a menu
    /// over it, short enough that a switched-away project does not keep the microphone.
    pub capture_grace: Duration,
    /// #17761: a page still capturing this long after a stop is closed.
    pub stop_wait: Duration,
}

impl CoreConfig {
    pub fn new(bus_dir: PathBuf) -> Self {
        CoreConfig {
            bus_dir,
            data_dir: None,
            linger: Duration::from_secs(2),
            load_timeout: Duration::from_secs(15),
            eval_timeout: Duration::from_secs(10),
            settle: Duration::from_millis(1500),
            server_alive: |_| true,
            ask_timeout: Duration::from_secs(60),
            capture_grace: Duration::from_secs(5),
            stop_wait: Duration::from_secs(3),
        }
    }
}

fn host_of(url: &str) -> String {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let auth = rest.split(['/', '?', '#']).next().unwrap_or("");
    let auth = auth.rsplit('@').next().unwrap_or("");
    if auth.starts_with('[') {
        return auth.split(']').next().map(|h| format!("{h}]")).unwrap_or_default().to_ascii_lowercase();
    }
    auth.split(':').next().unwrap_or("").to_ascii_lowercase()
}

/// Accepts http(s) only; a bare host gets https (http for localhost).
pub fn normalize_url(raw: &str) -> BrowserResult<String> {
    let t = raw.trim();
    if t.is_empty() {
        return Err(BrowserError::new("bad_request", "url is empty"));
    }
    if let Some((scheme, _)) = t.split_once("://") {
        return match scheme.to_ascii_lowercase().as_str() {
            "http" | "https" => Ok(t.to_string()),
            other => Err(BrowserError::new("bad_request", format!("the browser opens http and https pages, not {other}"))),
        };
    }
    if t.contains(':') && !t.split(':').nth(1).is_some_and(|p| p.chars().next().is_some_and(|c| c.is_ascii_digit())) {
        return Err(BrowserError::new("bad_request", "the browser opens http and https pages only"));
    }
    let scheme = if super::hosts::is_local(&host_of(t)) { "http" } else { "https" };
    Ok(format!("{scheme}://{t}"))
}

/// #14561: the pop-out window's toolbar (page strip 32 + toolbar 40) and how far it may grow.
pub const POPOUT_BAR_H: f64 = 72.0;
pub const POPOUT_BAR_MAX: f64 = 640.0;

fn real_url(u: &str) -> bool {
    !u.is_empty() && u != "about:blank"
}

/// #14555: what may survive a relaunch. Only http(s) pages can be reopened; an about:srcdoc or
/// data: page made by an embedded frame or a script is blank once restored, so it is neither
/// saved nor brought back (an old saved list carrying one is cleaned on the next load).
fn savable_url(u: &str) -> bool {
    let l = u.trim_start().to_ascii_lowercase();
    l.starts_with("http://") || l.starts_with("https://")
}

/// Folds one webview sample into a page. Returns (changed, a load just finished, the url moved
/// without a load running).
fn observe(rec: &mut PageRec, ev: &BackendEvent, settle: Duration, now: Instant) -> (bool, bool, bool) {
    let BackendEvent::Observed { url, title, loading, can_back, can_forward } = ev else { return (false, false, false) };
    if rec.st.error.is_some() { return (false, false, false); }
    let (mut changed, mut finished, mut moved) = (false, false, false);
    if let Some(u) = url.as_ref().filter(|u| real_url(u) && **u != rec.st.url) {
        rec.st.url = u.clone();
        rec.settled_url = None;
        changed = true;
        moved = !rec.st.loading;
    }
    if let Some(t) = title.as_ref().filter(|t| **t != rec.st.title) {
        rec.st.title = t.clone();
        changed = true;
    }
    if let Some(b) = can_back.filter(|b| *b != rec.can_back) {
        rec.can_back = b;
        changed = true;
    }
    if let Some(f) = can_forward.filter(|f| *f != rec.can_forward) {
        rec.can_forward = f;
        changed = true;
    }
    if *loading && rec.settled_url.as_deref() == Some(rec.st.url.as_str()) {
        // the document already said ready; WebKit's flag stays up for streaming pages
    } else if *loading {
        rec.awaiting = None;
        if !rec.st.loading {
            rec.st.loading = true;
            changed = true;
        }
    } else if rec.st.loading && rec.awaiting.is_none_or(|t| now.duration_since(t) >= settle) {
        rec.st.loading = false;
        rec.awaiting = None;
        changed = true;
        finished = true;
    }
    (changed, finished, moved)
}

impl BrowserCore {
    pub fn new(backend: Arc<dyn Backend>, emitter: Arc<dyn Emitter>, hosts: HostRules, frames: FrameStore, cfg: CoreConfig) -> Arc<Self> {
        let (prefs, history, favorites, saved) = match &cfg.data_dir {
            Some(d) => (Store::load(d.join("prefs.json")), Store::load(d.join("history.json")), Store::load(d.join("favorites.json")), Store::load(d.join("pages.json"))),
            None => (Store::in_memory(), Store::in_memory(), Store::in_memory(), Store::in_memory()),
        };
        let grants = cfg.data_dir.as_ref().map_or_else(Store::in_memory, |d| Store::load(d.join("devices.json")));
        let core = Arc::new_cyclic(|me| BrowserCore {
            backend: backend.clone(),
            emitter,
            hosts: Mutex::new(hosts),
            frames: Mutex::new(frames),
            prefs: Mutex::new(prefs),
            saved: Mutex::new(saved),
            history: Mutex::new(history),
            favorites: Mutex::new(favorites),
            projects: Mutex::new(HashMap::new()),
            lifecycle: Mutex::new(()),
            changed: Condvar::new(),
            bus_dir: cfg.bus_dir,
            linger: cfg.linger,
            load_timeout: cfg.load_timeout,
            eval_timeout: cfg.eval_timeout,
            settle: cfg.settle,
            server_alive: cfg.server_alive,
            grants: Mutex::new(grants),
            agent_ui: Mutex::new(None),
            ask_timeout: cfg.ask_timeout,
            capture_grace: cfg.capture_grace,
            stop_wait: cfg.stop_wait,
            me: me.clone(),
        });
        let weak = Arc::downgrade(&core);
        backend.set_sink(Arc::new(move |project, page, ev| {
            if let Some(core) = weak.upgrade() {
                core.apply_page_event(project, page, ev);
            }
        }));
        core
    }

    pub fn bus_dir(&self) -> &PathBuf {
        &self.bus_dir
    }

    /// The project's record, created from its saved prefs on first touch.
    fn entry<'a>(&self, g: &'a mut HashMap<String, Proj>, project: &str) -> &'a mut Proj {
        g.entry(project.to_string()).or_insert_with(|| self.fresh(project))
    }

    /// A project record from its saved prefs and saved pages (the pages come back unloaded).
    fn fresh(&self, project: &str) -> Proj {
        Proj::new(project, lock(&self.prefs).get(project), lock(&self.saved).get(project))
    }

    /// Writes the project's page list when it differs from what is on disk.
    fn persist(&self, project: &str, p: &Proj) {
        let mut s = lock(&self.saved);
        let prior = s.get(project);
        let now = p.saved(prior.active);
        if now == prior {
            return;
        }
        if now.pages.is_empty() {
            s.remove(project);
        } else {
            s.set(project, now);
        }
    }

    /// Applies a change to one project, then wakes waiters and emits the new state.
    fn update<F: FnOnce(&mut Proj)>(&self, project: &str, f: F) -> BrowserState {
        // emitted under the lock so concurrent updates reach listeners in the order they happened
        let state = {
            let mut g = lock(&self.projects);
            let p = self.entry(&mut g, project);
            f(p);
            p.sync();
            self.persist(project, p);
            self.emitter.state(&p.state);
            p.state.clone()
        };
        self.changed.notify_all();
        state
    }

    /// Changes remembered layout without emitting a state event (rects change every frame).
    fn update_quiet<F: FnOnce(&mut Proj)>(&self, project: &str, f: F) {
        let mut g = lock(&self.projects);
        let p = self.entry(&mut g, project);
        f(p);
        p.sync();
    }

    fn peek<T>(&self, project: &str, f: impl FnOnce(&Proj) -> T) -> Option<T> {
        lock(&self.projects).get(project).map(f)
    }

    pub fn state(&self, project: &str) -> BrowserState {
        self.peek(project, |p| p.state.clone()).unwrap_or_else(|| self.fresh(project).state)
    }

    pub fn steps(&self, project: &str) -> Vec<Step> {
        self.peek(project, |p| p.steps.clone()).unwrap_or_default()
    }

    /// The page an op or command means: the one named, else the active one.
    fn resolve_page(&self, project: &str, page: Option<&str>) -> BrowserResult<String> {
        let id = self.find_page(project, page)?;
        self.load_page(project, &id, true)?;
        Ok(id)
    }

    fn find_page(&self, project: &str, page: Option<&str>) -> BrowserResult<String> {
        if !lock(&self.projects).contains_key(project) && !lock(&self.saved).get(project).pages.is_empty() {
            self.update_quiet(project, |_| {});
        }
        self.peek(project, |p| match page {
            Some(id) => p.page(id).map(|r| r.st.id.clone()).ok_or_else(|| BrowserError::new("not_found", format!("no page {id} in this project's browser"))),
            None if p.page(&p.active).is_some() => Ok(p.active.clone()),
            None => Err(BrowserError::new("not_found", "no page is open in this project's browser")),
        })
        .unwrap_or_else(|| Err(BrowserError::new("not_found", "no page is open in this project's browser")))
    }

    fn page_url(&self, project: &str, page: &str) -> String {
        self.peek(project, |p| p.page(page).map(|r| r.st.url.clone())).flatten().unwrap_or_default()
    }

    // ---- page events -------------------------------------------------------------------------

    /// An event for the active page.
    #[cfg(test)]
    pub fn apply_event(&self, project: &str, ev: BackendEvent) {
        let page = self.peek(project, |p| p.active.clone()).unwrap_or_default();
        self.apply_page_event(project, &page, ev);
    }

    pub fn apply_page_event(&self, project: &str, page: &str, ev: BackendEvent) {
        let spawn = |f: Box<dyn FnOnce(Arc<BrowserCore>) + Send>| {
            if let Some(core) = self.me.upgrade() {
                std::thread::spawn(move || f(core));
            }
        };
        if let BackendEvent::PopoutResized { w, h } = ev {
            if self.peek(project, |p| p.state.popped_out && p.popout_size != Some((w, h))).unwrap_or(false) {
                self.update_quiet(project, |p| p.popout_size = Some((w, h)));
                let _ = self.apply_layout(project);
            }
            return;
        }
        if let BackendEvent::PopoutClosed = ev {
            let project = project.to_string();
            spawn(Box::new(move |core| {
                let rect = core.peek(&project, |p| p.rect).unwrap_or(Rect::DEFAULT);
                let _ = core.put_back(&project, rect);
            }));
            return;
        }
        // before the check below: WebKit must get an answer even for a page we no longer know
        match ev {
            BackendEvent::CaptureRequested(request) => return self.capture_requested(project, page, request),
            BackendEvent::Capturing { level, on_screen, at } => return self.capture_level(project, page, level, on_screen, at),
            BackendEvent::Unread => return self.capture_tick(project, page, Instant::now(), false),
            _ => {}
        }
        if self.peek(project, |p| p.page(page).is_none_or(|r| r.restored)).unwrap_or(true) {
            return;
        }
        let (project_s, page_s) = (project.to_string(), page.to_string());
        match ev {
            // #14598: any frame's navigation, an embedded one included, so never the page's
            // address: that comes from the main frame's load events and the poller's WKWebView.URL.
            BackendEvent::Navigated(_) => {}
            BackendEvent::LoadFailed(mut error) => {
                self.update(project, |p| {
                    if let Some(r) = p.page_mut(page) {
                        if error.url.is_empty() { error.url = r.st.url.clone(); }
                        r.st.url = error.url.clone();
                        r.st.error = Some(error);
                        r.st.loading = false;
                        r.awaiting = None;
                    }
                });
            }
            BackendEvent::LoadStarted(url) => {
                // #17761: empty at the provisional start. The old document is still there, so what it uses
                // stays shown, but its question ends: the page is already on its way out.
                if url.is_empty() { self.refuse_ask(project, page); } else { self.capture_new_document(project, page); }
                self.update(project, |p| {
                    if let Some(r) = p.page_mut(page) {
                        if real_url(&url) {
                            r.st.url = url;
                        }
                        r.st.error = None;
                        r.st.loading = true;
                        r.awaiting = None;
                    }
                });
            }
            BackendEvent::LoadFinished(url) => {
                if self.peek(project, |p| p.page(page).is_some_and(|r| r.st.error.is_some())).unwrap_or(false) { return; }
                let st = self.update(project, |p| {
                    if let Some(r) = p.page_mut(page) {
                        if real_url(&url) {
                            r.st.url = url;
                        }
                        r.st.loading = false;
                        r.awaiting = None;
                    }
                });
                if let Some(ps) = st.pages.iter().find(|x| x.id == page) {
                    self.record_visit(project, &ps.url, &ps.title);
                }
                spawn(Box::new(move |core| core.refresh_history(&project_s, &page_s)));
            }
            BackendEvent::Title(title) => {
                let st = self.update(project, |p| {
                    if let Some(r) = p.page_mut(page) {
                        r.st.title = title;
                    }
                });
                if let Some(ps) = st.pages.iter().find(|x| x.id == page) {
                    self.retitle_visit(project, &ps.url, &ps.title);
                }
            }
            BackendEvent::NewWindow(url) => {
                // about:blank popups are real (the site fills them in), anything else must be http(s)
                let url = if url == "about:blank" { Ok(url) } else { normalize_url(&url) };
                if let Ok(url) = url {
                    let opener = page_s.clone();
                    spawn(Box::new(move |core| {
                        let _ = core.create_popup(&project_s, &url, &opener);
                    }));
                }
            }
            BackendEvent::CloseRequested => {
                if self.peek(project, |p| p.page(page).is_some_and(|r| r.popup)).unwrap_or(false) {
                    spawn(Box::new(move |core| {
                        let _ = core.close_page(&project_s, &page_s);
                    }));
                }
            }
            BackendEvent::Observed { .. } => {
                let now = Instant::now();
                let probe = self.peek(project, |p| p.page(page).cloned()).flatten().map(|mut r| observe(&mut r, &ev, self.settle, now));
                if probe.is_some_and(|(changed, ..)| changed) {
                    let mut outcome = (false, false, false);
                    let st = self.update(project, |p| {
                        if let Some(r) = p.page_mut(page) {
                            outcome = observe(r, &ev, self.settle, now);
                        }
                    });
                    let (_, finished, moved) = outcome;
                    if finished || moved {
                        if let Some(ps) = st.pages.iter().find(|x| x.id == page) {
                            self.record_visit(project, &ps.url, &ps.title);
                        }
                    }
                }
                self.capture_tick(project, page, now, true);
                self.release_if_hidden(project, page, now);
            }
            BackendEvent::CaptureSystemRefused(devices) => return self.capture_system_refused(project, page, devices),
            // off the sink's thread like the other commands (it can be the main thread)
            BackendEvent::ZoomKey(step) => spawn(Box::new(move |core| {
                let now = core.peek(&project_s, |p| p.prefs.zoom).unwrap_or(1.0);
                let next = if step == 0 { 1.0 } else { ((now + 0.1 * f64::from(step.signum())) * 10.0).round() / 10.0 };
                let _ = core.zoom(&project_s, Some(next));
            })),
            // Saved at once, so quitting the app keeps it.
            BackendEvent::PersonUsed => {
                self.update_quiet(project, |p| if let Some(r) = p.page_mut(page) { r.cap.person_used(); });
                if self.peek(project, |p| p.page(page).is_some_and(|r| !r.used)).unwrap_or(false) { self.mark_used(project, Some(page)); }
                return;
            }
            BackendEvent::PopoutClosed | BackendEvent::PopoutResized { .. } | BackendEvent::CaptureRequested(_) | BackendEvent::Capturing { .. } | BackendEvent::Unread => {}
        }
        self.apply_visibility(project);
    }

    pub fn refresh_history(&self, project: &str, page: &str) {
        let (back, fwd) = self.backend.history(project, page);
        self.update(project, |p| {
            if let Some(r) = p.page_mut(page) {
                r.can_back = back;
                r.can_forward = fwd;
            }
        });
    }

    // ---- history, favorites, permissions -----------------------------------------------------

    fn record_visit(&self, project: &str, url: &str, title: &str) {
        if !real_url(url) {
            return;
        }
        let mut g = lock(&self.history);
        let mut list = g.get(project);
        if let Some(first) = list.first_mut().filter(|e| e.url == url) {
            first.title = title.to_string();
            first.at = now_ms();
        } else {
            list.insert(0, HistoryEntry { url: url.to_string(), title: title.to_string(), at: now_ms() });
            list.truncate(MAX_HISTORY);
        }
        g.set(project, list);
    }

    /// The title usually lands after the visit was recorded.
    fn retitle_visit(&self, project: &str, url: &str, title: &str) {
        let mut g = lock(&self.history);
        let mut list = g.get(project);
        if let Some(first) = list.first_mut().filter(|e| e.url == url && e.title != title) {
            first.title = title.to_string();
            g.set(project, list);
        }
    }

    pub fn history(&self, project: &str) -> Vec<HistoryEntry> {
        lock(&self.history).get(project)
    }

    pub fn favorites(&self, project: &str) -> Vec<Favorite> {
        lock(&self.favorites).get(project)
    }

    /// Returns whether the url is a favorite afterwards.
    pub fn favorite_toggle(&self, project: &str, url: &str, title: &str) -> bool {
        let mut g = lock(&self.favorites);
        let mut list = g.get(project);
        let was = list.iter().any(|f| f.url == url);
        if was {
            list.retain(|f| f.url != url);
        } else {
            list.push(Favorite { url: url.to_string(), title: title.to_string() });
        }
        g.set(project, list);
        !was
    }

    pub fn permissions(&self, project: &str) -> Vec<Permission> {
        lock(&self.hosts).allowed_for(project).into_iter().map(|host| Permission { host, rule: "site".into(), device: None, page_host: None })
            .chain(self.device_permissions(project)).collect()
    }

    pub fn permission_revoke(&self, project: &str, host: &str) {
        lock(&self.hosts).revoke(project, host);
    }

    // ---- pages -------------------------------------------------------------------------------

    // Observations come from the background WKWebView poller. The active document
    // stays live even while another screen or a menu hides its browser slot.
    fn release_if_hidden(&self, project: &str, page: &str, now: Instant) {
        let Ok(_guard) = self.lifecycle.try_lock() else { return };
        {
            let mut projects = lock(&self.projects);
            let Some(p) = projects.get_mut(project) else { return };
            let active = p.active == page;
            // A sign-in popup and its opener share live window.opener state.
            let linked = p.pages.iter().any(|r| r.opener.as_deref() == Some(page));
            let Some(r) = p.page_mut(page) else { return };
            if r.restored { return; }
            // #17761: a page that holds the microphone is stopped first, then released
            if active || linked || r.popup || r.st.driver.is_some() || r.cap.busy() {
                r.hidden_since = None;
                return;
            }
            let since = *r.hidden_since.get_or_insert(now);
            if now.saturating_duration_since(since) < Duration::from_secs(2) { return; }
            r.restored = true;
        }
        if let Err(error) = self.backend.close_page(project, page) {
            self.update_quiet(project, |p| {
                if let Some(r) = p.page_mut(page) { r.restored = false; }
            });
            let _ = crate::changes::app_log(format!("browser release {project} {page}: {error}"));
            return;
        }
        self.update(project, |p| if let Some(r) = p.page_mut(page) { r.unloaded(); });
    }

    pub fn mark_used(&self, project: &str, page: Option<&str>) {
        let person = self.agent_ui_left().is_zero();
        self.update_quiet(project, |p| {
            let id = page.map_or_else(|| p.active.clone(), str::to_string);
            if let Some(r) = p.page_mut(&id) {
                r.used = true;
                if person { r.cap.person_used(); }
            }
        });
        if let Some(p) = lock(&self.projects).get(project) { self.persist(project, p); }
    }

    /// #17675: the server behind these addresses stopped. Closes its pages nobody used and answers
    /// whether any was kept. "Used" comes only from real input (PersonUsed): WebKit runs app scripts
    /// as a user gesture, so asking the page always says yes.
    pub fn server_stopped(&self, project: &str, urls: &[String]) -> BrowserResult<bool> {
        let urls: Vec<&String> = urls.iter().filter(|u| crate::preview_probe::local_url(u)).collect();
        let _ = self.find_page(project, None);
        let mut pages = self.peek(project, |p| p.pages.iter()
            .filter(|r| urls.iter().any(|url| crate::preview_probe::served_by(&r.st.url, url)))
            .map(|r| (r.st.id == p.active, r.st.id.clone())).collect::<Vec<_>>()).unwrap_or_default();
        // The shown page goes last, so closing it never brings a sibling of the same server forward.
        pages.sort();
        let mut kept = false;
        for (_, id) in pages {
            if self.peek(project, |p| p.leave_open(&id)).unwrap_or(true) { kept = true; } else { self.close_page(project, &id)?; }
        }
        Ok(kept)
    }

    /// #17675: coming back to a project must not load a page whose server is gone. An unused one is
    /// dropped, a used one says its server was stopped.
    fn settle_stopped_pages(&self, project: &str) {
        let unloaded = self.peek(project, |p| p.pages.iter().filter(|r| r.restored && crate::preview_probe::local_url(&r.st.url))
            .map(|r| (r.st.id.clone(), r.st.url.clone())).collect::<Vec<_>>()).unwrap_or_default();
        let mut asked: HashMap<Option<String>, bool> = HashMap::new();
        let judged: Vec<(String, String, bool)> = unloaded.into_iter().map(|(id, url)| {
            let alive = *asked.entry(crate::preview_probe::server_key(&url)).or_insert_with(|| (self.server_alive)(&url));
            (id, url, alive)
        }).collect();
        if judged.iter().all(|(_, _, alive)| *alive) && self.peek(project, |p| p.pages.iter().all(|r| !r.is_stopped())).unwrap_or(true) { return; }
        self.update(project, |p| {
            for (id, url, alive) in judged {
                let leave = p.leave_open(&id);
                if !alive && !leave { p.drop_page(&id); continue; }
                let Some(r) = p.page_mut(&id) else { continue };
                if alive {
                    if r.is_stopped() { r.st.error = None; }
                } else {
                    let reason = format!("The server at {} was stopped.", url.split("://").last().and_then(|u| u.split('/').next()).unwrap_or_default());
                    r.st.error = Some(NavigationFailure { url, reason, stopped: true });
                }
            }
        });
    }

    fn ensure_live(&self, project: &str, reveal: bool) -> BrowserResult<()> {
        self.settle_stopped_pages(project);
        if self.peek(project, |p| p.page(&p.active).is_some_and(|r| r.restored && r.is_stopped())).unwrap_or(false) { return Ok(()); }
        if let Some(id) = self.peek(project, |p| p.active.clone()).filter(|id| !id.is_empty()) {
            self.load_page(project, &id, reveal)?;
        }
        Ok(())
    }

    /// Load only the requested page. A restored sibling consumes no WKWebView.
    fn load_page(&self, project: &str, page: &str, reveal: bool) -> BrowserResult<()> {
        let _guard = lock(&self.lifecycle);
        let (url, spec, needs_reveal) = {
            let mut g = lock(&self.projects);
            let Some(p) = g.get_mut(project) else { return Ok(()) };
            let (rect, zoom) = p.geometry();
            let ua = p.effective_ua();
            let popped = p.state.popped_out;
            let (visible, on_screen) = (p.visible || popped, p.on_screen());
            let active = p.active == page;
            let Some(r) = p.page_mut(page) else { return Ok(()) };
            if !r.restored {
                r.hidden_since = None;
                return Ok(());
            }
            r.restored = false;
            r.st.restored = false;
            if r.is_stopped() { r.st.error = None; }
            r.st.loading = !r.st.url.is_empty();
            r.awaiting = r.st.loading.then(Instant::now);
            r.applied_zoom = zoom;
            r.applied_ua = ua.to_string();
            r.applied_rect = (!popped).then_some(rect);
            r.shown = active && on_screen && r.st.error.is_none() && !r.st.url.is_empty();
            let spec = PageSpec { rect, visible: r.shown, ua: device::ua_string(ua).to_string(), popup: false, zoom };
            let url = if r.st.url.is_empty() { "about:blank".to_string() } else { r.st.url.clone() };
            (url, spec, reveal && !visible)
        };
        self.update(project, |_| {});
        if let Err(e) = self.backend.open_page(project, page, &url, spec) {
            self.update(project, |p| {
                if let Some(r) = p.page_mut(page) {
                    r.restored = true;
                    r.st.restored = true;
                    r.st.loading = false;
                    r.shown = false;
                    if e.code == "unguarded" { r.unguarded(&e); }
                }
            });
            return Err(e);
        }
        self.update_quiet(project, |p| {
            if let Some(r) = p.page_mut(page) { r.hidden_since = None; }
        });
        self.place_built(project, page);
        if needs_reveal { self.emitter.reveal(project); }
        self.apply_visibility(project);
        self.changed.notify_all();
        Ok(())
    }

    /// #18965: the state that announces a page goes out before its webview exists, so the panel can say
    /// where it is while the webview is still being built. That place is applied here, before any show.
    fn place_built(&self, project: &str, page: &str) {
        self.update_quiet(project, |p| if let Some(r) = p.page_mut(page) { r.built = true; });
        if let Err(e) = self.apply_layout(project) {
            let _ = crate::changes::app_log(format!("browser place {project} {page}: {}", e.message));
        }
    }

    /// Opens a server Trantor found, and only into an empty browser: a page that exists is never
    /// replaced or covered. Answers whether it opened.
    pub fn open_if_empty(&self, project: &str, url: &str) -> BrowserResult<bool> {
        static OPENING: Mutex<()> = Mutex::new(());
        let _one = lock(&OPENING);
        if !self.state(project).pages.is_empty() { return Ok(false); }
        self.create_page(project, Some(url), false, true).map(|_| true)
    }

    /// Makes a page and activates it. `user` is true for the operator's own actions, false for agents
    /// and sites (the tab is brought forward when it is not on screen). Neither shows it: only the panel
    /// knows whether it is there and where, and asks for it with `open` or `set_visible`.
    pub fn create_page(&self, project: &str, url: Option<&str>, popup: bool, user: bool) -> BrowserResult<String> {
        self.make_page(project, url, popup, user, None)
    }

    /// A page the site opened with window.open: shown and active, linked to its opener page.
    pub fn create_popup(&self, project: &str, url: &str, opener: &str) -> BrowserResult<String> {
        self.make_page(project, Some(url), true, false, Some(opener.to_string()))
    }

    fn make_page(&self, project: &str, url: Option<&str>, popup: bool, user: bool, opener: Option<String>) -> BrowserResult<String> {
        let url = url.map(|u| if popup && u == "about:blank" { Ok(u.to_string()) } else { normalize_url(u) }).transpose()?;
        let _guard = lock(&self.lifecycle);
        let (id, spec, needs_reveal) = {
            let mut g = lock(&self.projects);
            let p = self.entry(&mut g, project);
            p.next_page += 1;
            let id = format!("pg{}", p.next_page);
            let (rect, zoom) = p.geometry();
            let ua = p.effective_ua();
            let mut rec = PageRec::blank(&id);
            rec.popup = popup;
            match opener.as_deref().and_then(|o| p.page(o)) {
                Some(o) => rec.cap.inherit(&o.cap, o.st.driver.is_some()),
                None if !user => rec.cap.block(),
                None => {}
            }
            rec.opener = opener;
            rec.st.url = url.clone().unwrap_or_default();
            rec.st.loading = url.is_some();
            rec.awaiting = url.is_some().then(Instant::now);
            rec.applied_zoom = zoom;
            rec.applied_ua = ua.to_string();
            if !p.state.popped_out {
                rec.applied_rect = Some(rect);
            }
            let needs_reveal = !user && url.is_some() && !p.visible && !p.state.popped_out;
            let visible = url.is_some() && p.on_screen();
            rec.shown = visible;
            p.pages.push(rec);
            p.active = id.clone();
            p.sync();
            (id.clone(), PageSpec { rect, visible, ua: device::ua_string(ua).to_string(), popup, zoom }, needs_reveal)
        };
        self.update(project, |_| {});
        if let Err(e) = self.backend.open_page(project, &id, url.as_deref().unwrap_or("about:blank"), spec) {
            self.update(project, |p| {
                if let Some(r) = p.page_mut(&id).filter(|_| e.code == "unguarded") { return r.unguarded(&e); }
                p.pages.retain(|r| r.st.id != id);
                if p.active == id {
                    p.active = p.pages.last().map(|r| r.st.id.clone()).unwrap_or_default();
                }
            });
            return Err(e);
        }
        self.place_built(project, &id);
        if needs_reveal {
            self.emitter.reveal(project);
        }
        self.apply_visibility(project);
        self.changed.notify_all();
        Ok(id)
    }

    pub fn close_page(&self, project: &str, page: &str) -> BrowserResult<()> {
        self.find_page(project, Some(page))?;
        self.refuse_ask(project, page);
        // Keep the pop-out alive when closing its only loaded tab. The backend
        // tears down the window as soon as the last native child goes away.
        if let Some(next) = self.peek(project, |p| {
            (p.active == page && (p.visible || p.state.popped_out)).then(|| p.after_close(page)).flatten()
        }).flatten() {
            self.load_page(project, &next, false)?;
        }
        let _guard = lock(&self.lifecycle);
        let unloaded = self.peek(project, |p| p.page(page).is_some_and(|r| r.restored)).unwrap_or(false);
        let frame = if unloaded { None } else { self.backend.close_page(project, page)? };
        if let Some(frame) = frame {
            lock(&self.frames).set(project, frame);
        }
        let mut last = false;
        self.update(project, |p| {
            p.drop_page(page);
            last = p.pages.is_empty();
        });
        if last {
            lock(&self.hosts).end_visit(project);
        }
        self.apply_visibility(project);
        Ok(())
    }

    pub fn select_page(&self, project: &str, page: &str) -> BrowserResult<()> {
        self.resolve_page(project, Some(page))?;
        self.update(project, |p| p.active = page.to_string());
        self.apply_visibility(project);
        Ok(())
    }

    /// Shows the active page (once it has a url) and hides the rest, calling the backend only for changes.
    fn apply_visibility(&self, project: &str) {
        self.sync_visibility(project, false);
    }

    fn sync_visibility(&self, project: &str, force_hide: bool) {
        // #17761: a question about a page nobody sees is closed with it
        let unseen: Vec<String> = self.peek(project, |p| p.pages.iter().filter(|r| r.cap.pending() && !p.wants_shown(r)).map(|r| r.st.id.clone()).collect()).unwrap_or_default();
        for page in unseen { self.refuse_ask(project, &page); }
        let plan: Vec<(String, bool)> = {
            let mut g = lock(&self.projects);
            let Some(p) = g.get_mut(project) else { return };
            // An AppKit show queued before a load failure can land after its hide.
            // On explicit close, hide every live embedded view even if the cache says hidden.
            let hide_all = force_hide && !p.visible && !p.state.popped_out;
            let wants: Vec<bool> = p.pages.iter().map(|r| p.wants_shown(r)).collect();
            p.pages
                .iter_mut()
                .zip(wants)
                // one still being built gets its show or hide right after
                .filter(|(r, w)| r.built && (r.shown != *w || (hide_all && !r.restored)))
                .map(|(r, w)| {
                    r.shown = w;
                    (r.st.id.clone(), w)
                })
                .collect()
        };
        // #14549: a page that never appears was invisible in the logs. Only real show/hide changes are
        // written, so this stays quiet while nothing changes.
        if !plan.is_empty() {
            let why = self.peek(project, |p| format!("active={} visible={} popped={} pages={:?}", p.active, p.visible, p.state.popped_out,
                p.pages.iter().map(|r| (r.st.id.clone(), r.restored, r.st.url.is_empty())).collect::<Vec<_>>()));
            let _ = crate::changes::app_log(format!("browser vis {project}: {plan:?} {}", why.unwrap_or_default()));
        }
        for (id, want) in plan {
            if let Err(e) = self.backend.set_visible(project, &id, want) {
                let _ = crate::changes::app_log(format!("browser vis {project}: native show={want} for {id} failed: {}", e.message));
                // #14549: not shown until the backend says so. The tab's show can land while a restored
                // page's webview is still being built; recording it as shown anyway left the page
                // hidden for good. Undo it so the next pass (ensure_live ends with one) retries.
                self.update_quiet(project, |p| {
                    if let Some(r) = p.page_mut(&id) {
                        r.shown = !want;
                    }
                });
            }
        }
    }

    /// Places every page for the current rect, emulation and zoom, touching only what changed.
    fn apply_layout(&self, project: &str) -> BrowserResult<()> {
        let plan: Vec<(String, Option<Rect>, Option<f64>)> = {
            let mut g = lock(&self.projects);
            let Some(p) = g.get_mut(project) else { return Ok(()) };
            let (frame, zoom) = p.geometry();
            let popped = p.state.popped_out;
            p.pages
                .iter_mut()
                .filter(|r| r.built && !r.restored)
                .filter_map(|r| {
                    let rect = (!popped && r.applied_rect != Some(frame)).then(|| {
                        r.applied_rect = Some(frame);
                        frame
                    });
                    let z = ((r.applied_zoom - zoom).abs() > 1e-9).then(|| {
                        r.applied_zoom = zoom;
                        zoom
                    });
                    (rect.is_some() || z.is_some()).then(|| (r.st.id.clone(), rect, z))
                })
                .collect()
        };
        let mut result = Ok(());
        for (id, rect, zoom) in plan {
            if let Some(r) = rect {
                if let Err(e) = self.backend.set_rect(project, &id, r) {
                    // not applied, so the same place is sent again next time
                    self.update_quiet(project, |p| if let Some(page) = p.page_mut(&id) { page.applied_rect = None; });
                    result = Err(e);
                }
            }
            if let Some(z) = zoom {
                self.backend.set_zoom(project, &id, z)?;
            }
        }
        result
    }

    /// Switches pages whose user agent is no longer the one in force, then reloads them.
    fn apply_user_agent(&self, project: &str) -> BrowserResult<()> {
        let (ua, ids): (&'static str, Vec<String>) = {
            let mut g = lock(&self.projects);
            let Some(p) = g.get_mut(project) else { return Ok(()) };
            let ua = p.effective_ua();
            let ids = p.pages.iter_mut().filter(|r| !r.restored && r.applied_ua != ua).map(|r| {
                r.applied_ua = ua.to_string();
                r.st.id.clone()
            });
            (ua, ids.collect())
        };
        for id in ids {
            self.backend.set_user_agent(project, &id, device::ua_string(ua))?;
            if real_url(&self.page_url(project, &id)) {
                self.reload(project, Some(&id))?;
            }
        }
        Ok(())
    }

    fn set_prefs(&self, project: &str, f: impl FnOnce(&mut Prefs)) {
        self.update(project, |p| f(&mut p.prefs));
        if let Some(pr) = self.peek(project, |p| p.prefs.clone()) {
            lock(&self.prefs).set(project, pr);
        }
    }

    // ---- commands ----------------------------------------------------------------------------

    pub fn open(&self, project: &str, url: Option<String>, rect: Rect) -> BrowserResult<BrowserState> {
        let rect = rect.sane();
        let url = url.as_deref().map(normalize_url).transpose()?;
        let mut revision = 0;
        self.update_quiet(project, |p| {
            p.rect = rect;
            p.placed = true;
            revision = p.visibility_revision;
        });
        self.ensure_live(project, false)?;
        let has_pages = self.peek(project, |p| !p.pages.is_empty()).unwrap_or(false);
        if has_pages {
            // a blank page stays hidden so the tab's "Nothing open" shows through
            let show = url.is_some() || !self.state(project).url.is_empty();
            // Restoring WKWebViews may outlive the slot that requested them.
            self.update(project, |p| {
                if p.visibility_revision == revision { p.visible = show; }
            });
            self.apply_layout(project)?;
            if let Some(url) = url {
                self.navigate(project, &url, None)?;
            }
            self.apply_visibility(project);
        } else if let Some(url) = url {
            self.update_quiet(project, |p| p.visible = true);
            self.create_page(project, Some(&url), false, true)?;
        } else {
            self.update(project, |p| p.visible = false);
        }
        Ok(self.state(project))
    }

    pub fn claim_workspace(&self, project: &str) -> BrowserResult<()> {
        self.set_visible(project, false)?;
        self.backend.claim_workspace(project)?;
        self.update_quiet(project, |p| {
            // that place was in the other window
            p.placed = false;
            for page in &mut p.pages { page.applied_rect = None; }
        });
        Ok(())
    }

    pub fn release_workspace(&self, project: &str) -> BrowserResult<()> {
        self.set_visible(project, false)?;
        self.update_quiet(project, |p| p.placed = false);
        if self.backend.release_workspace(project)? {
            self.update(project, |p| {
                for page in &mut p.pages {
                    page.cap.unload();
                    page.st.capture = None;
                    page.built = false;
                    page.restored = true;
                    page.st.restored = true;
                    page.shown = false;
                    page.applied_rect = None;
                }
            });
        }
        Ok(())
    }

    pub fn set_rect(&self, project: &str, rect: Rect) -> BrowserResult<()> {
        let rect = rect.sane();
        self.update_quiet(project, |p| {
            p.rect = rect;
            p.placed = true;
        });
        self.apply_layout(project)?;
        // the first place is what a page made before it was waiting for
        self.apply_visibility(project);
        Ok(())
    }

    pub fn set_visible(&self, project: &str, visible: bool) -> BrowserResult<()> {
        self.set_slot_visibility(project, visible)?;
        // A first show before browser_open has no slot bounds yet. Only
        // resume pages that were loaded here and subsequently hidden.
        if visible && self.peek(project, |p| p.page(&p.active).is_some_and(|r| r.hidden_since.is_some())).unwrap_or(false) {
            self.ensure_live(project, false)?;
        }
        Ok(())
    }

    fn set_slot_visibility(&self, project: &str, visible: bool) -> BrowserResult<()> {
        if self.peek(project, |p| p.visible != visible).unwrap_or(true) {
            let _ = crate::changes::app_log(format!("browser vis {project}: tab asks visible={visible}"));
        }
        self.update_quiet(project, |p| {
            p.visibility_revision += 1;
            p.visible = visible;
        });
        self.sync_visibility(project, !visible);
        Ok(())
    }

    /// Navigates a page; with nothing open it opens the first page instead.
    pub fn navigate(&self, project: &str, url: &str, page: Option<&str>) -> BrowserResult<()> {
        let url = normalize_url(url)?;
        if page.is_none() && self.peek(project, |p| p.pages.is_empty()).unwrap_or(true) {
            self.create_page(project, Some(&url), false, true)?;
            return Ok(());
        }
        let id = self.resolve_page(project, page)?;
        self.update(project, |p| {
            if let Some(r) = p.page_mut(&id) {
                r.st.loading = true;
                r.st.error = None;
                r.st.url = url.clone();
                r.awaiting = Some(Instant::now());
            }
        });
        self.apply_visibility(project);
        self.backend.navigate(project, &id, &url)
    }

    pub fn back(&self, project: &str, page: Option<&str>) -> BrowserResult<()> {
        let id = self.resolve_page(project, page)?;
        self.backend.run_script(project, &id, "history.back()")
    }

    pub fn forward(&self, project: &str, page: Option<&str>) -> BrowserResult<()> {
        let id = self.resolve_page(project, page)?;
        self.backend.run_script(project, &id, "history.forward()")
    }

    pub fn reload(&self, project: &str, page: Option<&str>) -> BrowserResult<()> {
        let id = self.resolve_page(project, page)?;
        if let Some(error) = self.peek(project, |p| p.page(&id).and_then(|r| r.st.error.clone())).flatten() {
            return self.navigate(project, &error.url, Some(&id));
        }
        self.backend.run_script(project, &id, "location.reload()")
    }

    pub fn pop_out(&self, project: &str) -> BrowserResult<()> {
        self.resolve_page(project, None)?;
        let frame = lock(&self.frames).get(project);
        self.refuse_all_asks(project);
        self.backend.pop_out(project, frame)?;
        self.update(project, |p| {
            p.state.popped_out = true;
            p.popout_size = None;
            // the window drives page bounds from now on
            p.pages.iter_mut().for_each(|r| {
                r.applied_rect = None;
                r.shown = false;
            });
        });
        self.apply_visibility(project);
        self.apply_layout(project)
    }

    /// #14561: the pop-out's Put back button: every page returns to the Browser tab at its last rect.
    pub fn put_back_to_pane(&self, project: &str) -> BrowserResult<()> {
        let rect = self.peek(project, |p| p.rect).unwrap_or(Rect::DEFAULT);
        self.put_back(project, rect)
    }

    /// #14561: the pop-out toolbar's height, clamped to [POPOUT_BAR_H, POPOUT_BAR_MAX]; a no-op
    /// unless the project is popped out.
    pub fn set_bar_height(&self, project: &str, height: f64) -> BrowserResult<()> {
        if !self.peek(project, |p| p.state.popped_out).unwrap_or(false) {
            return Ok(());
        }
        let h = if height.is_finite() { height.clamp(POPOUT_BAR_H, POPOUT_BAR_MAX) } else { POPOUT_BAR_H };
        self.backend.set_bar_height(project, h)
    }

    pub fn put_back(&self, project: &str, rect: Rect) -> BrowserResult<()> {
        let rect = rect.sane();
        if !self.peek(project, |p| p.state.popped_out).unwrap_or(false) {
            return Ok(());
        }
        self.refuse_all_asks(project);
        let frame = self.backend.put_back(project, rect)?;
        if let Some(frame) = frame {
            lock(&self.frames).set(project, frame);
        }
        self.update(project, |p| {
            p.rect = rect;
            p.visible = true;
            p.state.popped_out = false;
            p.popout_size = None;
            p.pages.iter_mut().for_each(|r| {
                r.applied_rect = None;
                r.shown = false;
            });
        });
        self.apply_layout(project)?;
        self.apply_visibility(project);
        Ok(())
    }

    pub fn take_over(&self, project: &str) {
        self.update(project, |p| {
            p.state.held_by_user = true;
            p.pages.iter_mut().for_each(|r| r.st.driver = None);
        });
    }

    pub fn give_back(&self, project: &str) {
        self.update(project, |p| p.state.held_by_user = false);
    }

    pub fn answer(&self, id: &str, choice: &str) -> Result<(), String> {
        let choice = Choice::parse(choice).ok_or_else(|| format!("choice must be once, site or deny, not {choice}"))?;
        lock(&self.hosts).answer(id, choice)?;
        self.changed.notify_all();
        Ok(())
    }

    #[cfg(test)]
    pub fn allowed_hosts(&self, project: &str) -> Vec<String> {
        lock(&self.hosts).allowed_for(project)
    }

    // ---- B5 ----------------------------------------------------------------------------------

    /// `None` resets to 1.0; anything else is clamped to 0.3..=3.0.
    pub fn zoom(&self, project: &str, level: Option<f64>) -> BrowserResult<()> {
        let z = level.filter(|v| v.is_finite()).unwrap_or(1.0).clamp(0.3, 3.0);
        self.set_prefs(project, |pr| pr.zoom = z);
        self.apply_layout(project)
    }

    pub fn find(&self, project: &str, text: &str, backwards: bool, page: Option<&str>) -> BrowserResult<bool> {
        let id = self.resolve_page(project, page)?;
        if text.is_empty() {
            self.backend.find_clear(project, &id)?;
            return Ok(false);
        }
        self.backend.find(project, &id, text, backwards)
    }

    pub fn find_clear(&self, project: &str, page: Option<&str>) -> BrowserResult<()> {
        let id = self.resolve_page(project, page)?;
        self.backend.find_clear(project, &id)
    }

    pub fn inspect(&self, project: &str, page: Option<&str>) -> BrowserResult<()> {
        let id = self.resolve_page(project, page)?;
        self.backend.inspect(project, &id)
    }

    /// `None` goes back to the default Safari string. Pages reload on a change.
    pub fn set_user_agent(&self, project: &str, preset: Option<&str>) -> BrowserResult<()> {
        let name = match preset {
            None => device::DEFAULT_UA,
            Some(n) => device::ua_preset(n).ok_or_else(|| BrowserError::new("bad_request", format!("no user agent preset {n}")))?,
        };
        self.set_prefs(project, |pr| pr.user_agent = name.to_string());
        self.apply_user_agent(project)
    }

    /// Letterboxes the page at the device's size; a mobile device also switches the user agent
    /// until emulation ends.
    pub fn emulate(&self, project: &str, device: Option<Device>) -> BrowserResult<()> {
        if let Some(d) = &device {
            d.validate()?;
        }
        self.set_prefs(project, |pr| pr.emulation = device);
        self.apply_user_agent(project)?;
        self.apply_layout(project)
    }

    pub fn clear_storage(&self, project: &str) -> BrowserResult<()> {
        self.backend.clear_storage(project)?;
        let ids: Vec<String> = self.peek(project, |p| p.pages.iter().filter(|r| !r.restored && real_url(&r.st.url)).map(|r| r.st.id.clone()).collect()).unwrap_or_default();
        for id in ids {
            self.reload(project, Some(&id))?;
        }
        Ok(())
    }

    // ---- agent socket ------------------------------------------------------------------------

    /// One socket line in, one response line out.
    pub fn handle_line(self: &Arc<Self>, line: &str) -> String {
        let resp = match serde_json::from_str::<Value>(line) {
            Ok(v) if v.is_object() => self.handle_request(&v),
            Ok(_) => error_response(&Value::Null, &BrowserError::new("bad_request", "a request is a JSON object")),
            Err(e) => error_response(&Value::Null, &BrowserError::new("bad_request", format!("not JSON: {e}"))),
        };
        resp.to_string()
    }

    pub fn handle_request(self: &Arc<Self>, req: &Value) -> Value {
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        match self.run_op(req) {
            Ok(Value::Object(mut m)) => {
                m.insert("id".into(), id);
                m.insert("ok".into(), Value::Bool(true));
                Value::Object(m)
            }
            Ok(other) => json!({ "id": id, "ok": true, "result": other }),
            Err(e) => error_response(&id, &e),
        }
    }

    fn run_op(self: &Arc<Self>, req: &Value) -> BrowserResult<Value> {
        let s = |k: &str| req.get(k).and_then(Value::as_str).map(str::to_string);
        // The app verbs drive the app's own chrome and UI, not a project's browser, so they run
        // before the project requirement and its browser-control gates.
        if let Some(op) = s("op").as_deref() {
            match op {
                "app_screenshot" => return super::app_screenshot::capture(self.backend.as_ref(), &self.bus_dir, req),
                "app_navigate" | "app_click" | "app_type" | "app_key" | "app_window" => {
                    self.gate_app_input()?;
                    let me = self.clone();
                    let gate: Gate = Arc::new(move || me.gate_app_input());
                    return super::app_screenshot::control(self.backend.as_ref(), op, req, self.eval_timeout, &gate);
                }
                "app_read" => {
                    return super::app_screenshot::control(self.backend.as_ref(), op, req, self.eval_timeout, &(Arc::new(|| Ok(())) as Gate))
                }
                _ => {}
            }
        }
        let project = s("project").filter(|p| !p.is_empty()).ok_or_else(|| BrowserError::new("bad_request", "project is required"))?;
        let op = s("op").ok_or_else(|| BrowserError::new("bad_request", "op is required"))?;
        let session = s("session").unwrap_or_else(|| "unknown".into());
        let label = s("label").unwrap_or_else(|| session.clone());

        if op == "state" {
            return to_value(&self.state(&project));
        }
        if self.state(&project).held_by_user {
            return Err(BrowserError::new("held_by_user", "the operator has taken over the browser; wait for it to be given back"));
        }
        if op != "pages" { self.capture_gate(&project)?; }
        let who = (session.as_str(), label.as_str());
        let page_arg = s("page");
        let page_arg = page_arg.as_deref();
        // #17761: resolve_page below loads an unloaded page, which is already the agent's doing
        if !matches!(op.as_str(), "pages" | "new_page" | "close_page" | "resize") {
            if let Some(id) = self.find_page(&project, page_arg).ok().filter(|id| self.peek(&project, |p| p.page(id).is_some_and(|r| r.restored)).unwrap_or(false)) {
                self.agent_takes(&project, |p| p == id)?;
            }
        }
        match op.as_str() {
            "pages" => {
                let st = self.state(&project);
                Ok(json!({ "pages": st.pages, "active_page": st.active_page }))
            }
            "new_page" => {
                let url = s("url").map(|u| normalize_url(&u)).transpose()?;
                let host = url.as_deref().map(host_of);
                if let Some(h) = &host {
                    self.gate(&project, who, h)?;
                }
                let id = self.create_page(&project, url.as_deref(), false, false)?;
                let action = host.map(|h| format!("opening {h}")).unwrap_or_else(|| "opening a new page".into());
                self.with_driver(&project, &id, who, action, |me| {
                    // a page that never finishes (streaming) is still a page: report it, not a timeout
                    let loading = url.is_some() && !me.wait_loaded(&project, &id, me.load_timeout);
                    let mut r = me.page_result(&project, &id);
                    r["loading"] = json!(loading);
                    Ok(r)
                })
            }
            "close_page" => {
                let id = s("page").ok_or_else(|| BrowserError::new("bad_request", "page is required"))?;
                if let Some(next) = self.peek(&project, |p| p.after_close(&id)).flatten() { self.agent_takes(&project, |p| p == next)?; }
                self.close_page(&project, &id)?;
                Ok(json!({}))
            }
            "select_page" => {
                let id = s("page").ok_or_else(|| BrowserError::new("bad_request", "page is required"))?;
                self.agent_takes(&project, |p| p == id)?;
                self.select_page(&project, &id)?;
                Ok(json!({}))
            }
            "resize" => self.op_resize(&project, req),
            "open" => {
                let url = normalize_url(&s("url").ok_or_else(|| BrowserError::new("bad_request", "url is required"))?)?;
                let host = host_of(&url);
                self.gate(&project, who, &host)?;
                let id = match self.resolve_page(&project, page_arg) {
                    Ok(id) => id,
                    Err(e) if page_arg.is_some() => return Err(e),
                    Err(_) => self.create_page(&project, Some(&url), false, false)?,
                };
                self.with_driver(&project, &id, who, format!("opening {host}"), |me| me.op_open(&project, &id, &url))
            }
            "read" => {
                let id = self.resolve_page(&project, page_arg)?;
                self.gate_current(&project, &id, who)?;
                let max = req.get("max_chars").and_then(Value::as_u64).unwrap_or(20000) as usize;
                self.with_driver(&project, &id, who, "reading the page".into(), |me| me.op_read(&project, &id, max))
            }
            "click" => {
                let id = self.resolve_page(&project, page_arg)?;
                self.gate_current(&project, &id, who)?;
                let target = target_of(req)?;
                let desc = describe(&target);
                self.with_driver(&project, &id, who, format!("clicking {desc}"), |me| {
                    let r = me.run_script(&project, &id, &scripts::click(&target))?;
                    me.name_step(&project, &id, "clicking", &r);
                    Ok(json!({}))
                })
            }
            "type" => {
                let id = self.resolve_page(&project, page_arg)?;
                self.gate_current(&project, &id, who)?;
                let mut target = target_of(req)?;
                let text = s("text").ok_or_else(|| BrowserError::new("bad_request", "text is required"))?;
                target["text"] = Value::String(text);
                target["submit"] = Value::Bool(req.get("submit").and_then(Value::as_bool).unwrap_or(false));
                let desc = describe(&target);
                self.with_driver(&project, &id, who, format!("typing into {desc}"), |me| {
                    let r = me.run_script(&project, &id, &scripts::type_text(&target))?;
                    me.name_step(&project, &id, "typing into", &r);
                    Ok(json!({}))
                })
            }
            "scroll" => {
                let id = self.resolve_page(&project, page_arg)?;
                self.gate_current(&project, &id, who)?;
                let dy = req.get("dy").and_then(Value::as_f64).ok_or_else(|| BrowserError::new("bad_request", "dy is required"))?;
                self.with_driver(&project, &id, who, "scrolling".into(), |me| {
                    me.run_script(&project, &id, &scripts::scroll(dy))?;
                    Ok(json!({}))
                })
            }
            "screenshot" => {
                let id = self.resolve_page(&project, page_arg)?;
                self.gate_current(&project, &id, who)?;
                let element = s("element");
                self.with_driver(&project, &id, who, "taking a screenshot".into(), |me| me.op_screenshot(&project, &id, element))
            }
            "back" | "forward" | "reload" => {
                let id = self.resolve_page(&project, page_arg)?;
                self.gate_current(&project, &id, who)?;
                let action = match op.as_str() {
                    "back" => "going back",
                    "forward" => "going forward",
                    _ => "reloading",
                };
                self.with_driver(&project, &id, who, action.into(), |me| {
                    match op.as_str() {
                        "back" => me.back(&project, Some(&id))?,
                        "forward" => me.forward(&project, Some(&id))?,
                        _ => me.reload(&project, Some(&id))?,
                    }
                    Ok(json!({}))
                })
            }
            "evaluate" => {
                let script = s("script").ok_or_else(|| BrowserError::new("bad_request", "script is required"))?;
                let id = self.resolve_page(&project, page_arg)?;
                self.gate_current(&project, &id, who)?;
                self.gate_eval(&project, &id, who)?;
                self.with_driver(&project, &id, who, "running a script".into(), |me| me.op_evaluate(&project, &id, &script))
            }
            other => Err(BrowserError::new("bad_request", format!("unknown op {other}"))),
        }
    }

    /// `device` is a preset name, a full Device object, or absent with `w` and `h` for a custom
    /// size. Nothing at all ends emulation.
    fn op_resize(&self, project: &str, req: &Value) -> BrowserResult<Value> {
        let device = match req.get("device") {
            Some(Value::String(name)) => Some(device::preset(name).ok_or_else(|| BrowserError::new("bad_request", format!("no device preset {name}")))?),
            Some(v) if v.is_object() => Some(serde_json::from_value::<Device>(v.clone()).map_err(|e| BrowserError::new("bad_request", format!("bad device: {e}")))?),
            _ => match (req.get("w").and_then(Value::as_f64), req.get("h").and_then(Value::as_f64)) {
                (Some(w), Some(h)) => Some(device::custom(w, h)),
                (None, None) => None,
                _ => return Err(BrowserError::new("bad_request", "give both w and h")),
            },
        };
        if let Some(d) = &device { d.validate()?; }
        // #17761: another size can mean another user agent, which reloads every page
        self.agent_takes(project, |_| true)?;
        self.emulate(project, device)?;
        Ok(json!({ "emulation": self.state(project).emulation }))
    }

    fn page_result(&self, project: &str, page: &str) -> Value {
        let url_title = self.peek(project, |p| p.page(page).map(|r| (r.st.url.clone(), r.st.title.clone()))).flatten().unwrap_or_default();
        json!({ "page": page, "url": url_title.0, "title": url_title.1 })
    }

    fn op_open(&self, project: &str, page: &str, url: &str) -> BrowserResult<Value> {
        // a page made for this op is already loading this url; an existing one navigates
        if self.page_url(project, page) != url || !self.peek(project, |p| p.page(page).is_some_and(|r| r.st.loading)).unwrap_or(false) {
            self.navigate(project, url, Some(page))?;
        }
        let loading = !self.wait_loaded(project, page, self.load_timeout);
        let st = self.page_result(project, page);
        Ok(json!({ "url": st["url"], "title": st["title"], "page": page, "loading": loading }))
    }

    fn op_read(&self, project: &str, page: &str, max: usize) -> BrowserResult<Value> {
        self.wait_loaded(project, page, Duration::from_secs(5));
        let v = self.run_script(project, page, &scripts::read(max))?;
        Ok(json!({
            "url": v["url"], "title": v["title"], "text": v["text"], "outline": v["outline"],
        }))
    }

    /// Operator-only picker. Page is explicit so a tab switch cannot capture another page.
    pub fn design_mode(&self, project: &str, page: &str, action: &str) -> BrowserResult<Value> {
        // Only open may restore the operator's page: it supplies the browser slot's bounds.
        // A persisted Design Mode can ask to start before that slot has mounted.
        let page = self.find_page(project, Some(page))?;
        if self.peek(project, |p| p.page(&page).is_some_and(|r| r.restored)).unwrap_or(false) {
            return Err(BrowserError::new("not_ready", "open the browser slot before using Design Mode"));
        }
        match action {
            "start" => self.run_script(project, &page, include_str!("design_mode.js")),
            "stop" => self.run_script(project, &page, "(function(){window.__trantorDesignMode?.stop();return JSON.stringify({ok:true});})()"),
            "capture" => {
                let mut value = self.run_script(project, &page, "(function(){return JSON.stringify({ok:true,capture:window.__trantorDesignMode?.capture||null});})()")?;
                if value["capture"].is_null() { return Ok(Value::Null); }
                let capture = &mut value["capture"];
                let rect: Rect = serde_json::from_value(capture["rect"].clone())
                    .map_err(|_| BrowserError::new("not_found", "invalid element bounds"))?;
                if ![rect.x, rect.y, rect.w, rect.h].iter().all(|v| v.is_finite()) || rect.w <= 0.0 || rect.h <= 0.0 {
                    return Err(BrowserError::new("not_found", "element has no visible bounds"));
                }
                let zoom = self.peek(project, |p| p.page(&page).map(|r| r.applied_zoom)).flatten().unwrap_or(1.0);
                let clip = Rect { x: rect.x * zoom, y: rect.y * zoom, w: rect.w * zoom, h: rect.h * zoom };
                let png = self.backend.snapshot(project, &page, Some(clip))?;
                let path = self.save_screenshot(project, png)?;
                capture["path"] = path;
                self.design_mode(project, &page, "stop")?;
                Ok(capture.take())
            }
            _ => Err(BrowserError::new("not_found", "unknown design mode action")),
        }
    }

    fn save_screenshot(&self, project: &str, png: Vec<u8>) -> BrowserResult<Value> {
        let dir = self.bus_dir.join("browser-shots");
        std::fs::create_dir_all(&dir).map_err(|e| BrowserError::new("timeout", format!("cannot write screenshots: {e}")))?;
        let safe: String = project.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).collect();
        let path = dir.join(format!("{}-{safe}.png", now_ms()));
        std::fs::write(&path, png).map_err(|e| BrowserError::new("timeout", format!("cannot write screenshot: {e}")))?;
        Ok(json!(path.to_string_lossy()))
    }

    fn op_screenshot(&self, project: &str, page: &str, element: Option<String>) -> BrowserResult<Value> {
        self.wait_loaded(project, page, Duration::from_secs(5));
        let clip = match element {
            Some(r) => {
                let v = self.run_script(project, page, &scripts::element_rect(&json!({ "ref": r })))?;
                serde_json::from_value::<Rect>(v["rect"].clone()).ok().map(Rect::sane)
            }
            None => None,
        };
        let png = self.backend.snapshot(project, page, clip)?;
        Ok(json!({ "path": self.save_screenshot(project, png)? }))
    }

    /// Runs the script as an expression first (it works under a strict CSP), then through eval for
    /// statements. The result is JSON.
    fn op_evaluate(&self, project: &str, page: &str, src: &str) -> BrowserResult<Value> {
        let expr = src.trim().trim_end_matches(';');
        let raw = self.backend.eval(project, page, &scripts::evaluate_expr(expr), self.eval_timeout)?;
        let v = match scripts::parse_result(&raw) {
            Some(v) => v,
            None => {
                let raw = self.backend.eval(project, page, &scripts::evaluate_eval(src), self.eval_timeout)?;
                scripts::parse_result(&raw).ok_or_else(|| BrowserError::new("timeout", "the page returned no result"))?
            }
        };
        if v["ok"].as_bool() == Some(false) {
            return Err(BrowserError::new("bad_request", v["message"].as_str().unwrap_or("the script failed").to_string()));
        }
        Ok(json!({ "value": v["value"] }))
    }

    /// Runs a page script and maps its `{ok:false,error}` answers to errors.
    fn run_script(&self, project: &str, page: &str, js: &str) -> BrowserResult<Value> {
        let raw = self.backend.eval(project, page, js, self.eval_timeout)?;
        let v = scripts::parse_result(&raw).ok_or_else(|| BrowserError::new("timeout", "the page returned no result"))?;
        if v["ok"].as_bool() == Some(false) {
            let code = if v["error"].as_str() == Some("not_found") { "not_found" } else { "timeout" };
            return Err(BrowserError::new(code, v["message"].as_str().unwrap_or("the page refused").to_string()));
        }
        Ok(v)
    }

    fn wait_loaded(&self, project: &str, page: &str, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut g = lock(&self.projects);
        loop {
            if !g.get(project).and_then(|p| p.page(page)).is_some_and(|r| r.st.loading) {
                return true;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                drop(g);
                return self.settle_if_ready(project, page);
            }
            g = self.changed.wait_timeout(g, left).unwrap_or_else(|e| e.into_inner()).0;
        }
    }

    /// The wait ran out: ask the document itself. Ready (interactive or complete) settles the
    /// page even if WebKit still reports loading.
    fn settle_if_ready(&self, project: &str, page: &str) -> bool {
        let ready = self
            .run_script(project, page, &scripts::evaluate_expr("document.readyState"))
            .ok()
            .and_then(|v| v["value"].as_str().map(str::to_string))
            .is_some_and(|r| r == "complete" || r == "interactive");
        if ready {
            self.update(project, |p| {
                if let Some(r) = p.page_mut(page) {
                    r.st.loading = false;
                    r.awaiting = None;
                    r.settled_url = Some(r.st.url.clone());
                }
            });
        }
        ready
    }

    // ---- hosts -------------------------------------------------------------------------------

    fn gate_current(&self, project: &str, page: &str, who: (&str, &str)) -> BrowserResult<()> {
        let host = host_of(&self.page_url(project, page));
        self.gate(project, who, &host)
    }

    fn gate(&self, project: &str, (session, label): (&str, &str), host: &str) -> BrowserResult<()> {
        let decision = lock(&self.hosts).check(project, host, session, label, || format!("{:016x}", rand::random::<u64>()));
        self.decide(decision, host)
    }

    /// Scripts ask on their own, once per host, even where the host is already allowed.
    fn gate_eval(&self, project: &str, page: &str, (session, label): (&str, &str)) -> BrowserResult<()> {
        let host = host_of(&self.page_url(project, page));
        let decision = lock(&self.hosts).check_eval(project, &host, session, label, || format!("{:016x}", rand::random::<u64>()));
        self.decide(decision, &host)
    }

    fn decide(&self, decision: Decision, host: &str) -> BrowserResult<()> {
        match decision {
            Decision::Allow => Ok(()),
            Decision::Denied => Err(BrowserError::new("denied", format!("the operator did not allow {host}"))),
            Decision::Waiting => Err(BrowserError::new("waiting_for_approval", format!("waiting for the operator to answer for {host}"))),
            Decision::Ask(ask) => {
                self.emitter.ask(&ask);
                Err(BrowserError::new("waiting_for_approval", format!("asked the operator about {host}")))
            }
        }
    }

    // ---- driver line -------------------------------------------------------------------------

    /// Shows the agent as the page's driver while `f` runs and for the linger after, and logs the step.
    fn with_driver<T>(self: &Arc<Self>, project: &str, page: &str, (session, label): (&str, &str), action: String, f: impl FnOnce(&Arc<Self>) -> BrowserResult<T>) -> BrowserResult<T> {
        // #17761: it may have started listening since the op was let in
        self.agent_takes(project, |p| p == page)?;
        let mut token = None;
        self.update_quiet(project, |p| token = p.page_mut(page).map(|r| { r.driver_gen += 1; r.driver_gen }));
        let Some(token) = token else { return f(self) };
        self.update(project, |p| {
            if let Some(r) = p.page_mut(page) {
                r.st.driver = Some(Driver { session: session.into(), label: label.into(), action: action.clone(), since: now_ms() });
            }
        });
        let result = f(self);
        let action = self.peek(project, |p| p.page(page).and_then(|r| r.st.driver.as_ref().map(|d| d.action.clone()))).flatten().unwrap_or(action);
        self.update(project, |p| {
            p.steps.push(Step { session: session.into(), label: label.into(), action, at: now_ms(), ok: result.is_ok() });
            let extra = p.steps.len().saturating_sub(MAX_STEPS);
            p.steps.drain(..extra);
        });
        let (me, project, page) = (self.clone(), project.to_string(), page.to_string());
        std::thread::spawn(move || {
            std::thread::sleep(me.linger);
            let still_ours = me.peek(&project, |p| p.page(&page).is_some_and(|r| r.driver_gen == token)).unwrap_or(false);
            if still_ours {
                me.update(&project, |p| {
                    if let Some(r) = p.page_mut(&page) {
                        r.st.driver = None;
                    }
                });
            }
        });
        result
    }

    /// Rewrites the driver's action with the element's name once the page has said what it is.
    fn name_step(&self, project: &str, page: &str, verb: &str, result: &Value) {
        let Some(name) = result["name"].as_str().filter(|n| !n.is_empty()) else { return };
        self.update(project, |p| {
            if let Some(d) = p.page_mut(page).and_then(|r| r.st.driver.as_mut()) {
                d.action = format!("{verb} \"{name}\"");
            }
        });
    }
}

fn to_value<T: serde::Serialize>(v: &T) -> BrowserResult<Value> {
    serde_json::to_value(v).map_err(|e| BrowserError::new("timeout", e.to_string()))
}

fn error_response(id: &Value, e: &BrowserError) -> Value {
    json!({ "id": id, "ok": false, "error": e.code, "message": e.message })
}

/// `ref`, `selector`, or a point given as top-level `x`/`y` or as `point: {x, y}`.
fn target_of(req: &Value) -> BrowserResult<Value> {
    let mut t = Map::new();
    if let Some(r) = req.get("ref").and_then(Value::as_str) {
        t.insert("ref".into(), r.into());
    } else if let Some(sel) = req.get("selector").and_then(Value::as_str) {
        t.insert("selector".into(), sel.into());
    } else {
        let src = req.get("point").filter(|p| p.is_object()).unwrap_or(req);
        match (src.get("x").and_then(Value::as_f64), src.get("y").and_then(Value::as_f64)) {
            (Some(x), Some(y)) => {
                t.insert("x".into(), x.into());
                t.insert("y".into(), y.into());
            }
            _ => return Err(BrowserError::new("bad_request", "give a ref, a selector or x and y")),
        }
    }
    Ok(Value::Object(t))
}

fn describe(target: &Value) -> String {
    if let Some(r) = target["ref"].as_str() {
        r.to_string()
    } else if let Some(s) = target["selector"].as_str() {
        s.to_string()
    } else {
        format!("({}, {})", target["x"], target["y"])
    }
}

#[cfg(test)]
#[path = "core_tests.rs"]
mod tests;

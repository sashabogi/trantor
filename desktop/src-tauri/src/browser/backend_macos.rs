//! The macOS webview backend: WKWebView children of the main window (one per page), or the same
//! webviews moved into their own `browser-<project>` window when popped out.

#[path = "page_visibility.rs"]
mod page_visibility;
use page_visibility::PageVisibility;
use super::capture_macos::{Consent, START_HOST};
use super::hosts::Choice;
use super::core::{Answered, Backend, Confirm, Gate, PageSpec, Question, Sink};
use super::types::*;
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::NSObjectProtocol;
use objc2::MainThreadMarker;
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::{NSDate, NSDictionary, NSError, NSString, NSUserDefaults, NSUUID};
use objc2_web_kit::{WKFindConfiguration, WKFindResult, WKSnapshotConfiguration, WKWebView, WKWebsiteDataStore};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::webview::{NewWindowFeatures, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::window::WindowBuilder;
use tauri::{AppHandle, Emitter as _, LogicalPosition, LogicalSize, Manager, Webview, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Window, WindowEvent, Wry};

/// A popup page that calls window.close() navigates here; the navigation hook swallows it and
/// reports `CloseRequested` (no page-to-Rust channel is exposed to remote sites).
const CLOSE_HOST: &str = "trantor-close.invalid";
/// #14598: Cmd+plus/minus/0 pressed inside a page go to WebKit, not to the app's chords. The hook
/// reports them as a window.open to this host (a user gesture, so never blocked, and unlike a
/// navigation it fires no beforeunload); `open_popup` swallows it and reports `ZoomKey`.
const ZOOM_HOST: &str = "trantor-zoom.invalid";
const ZOOM_HOOK: &str = "(function(){try{if(window.top!==window)return;var o=window.open;document.addEventListener('keydown',function(e){if(!e.metaKey||e.ctrlKey||e.altKey)return;var k=e.key,s=(k==='='||k==='+')?'in':k==='-'?'out':k==='0'?'reset':k.toLowerCase()==='l'?'address':null;if(!s)return;e.preventDefault();e.stopPropagation();try{o.call(window,'https://trantor-zoom.invalid/'+s,'_blank')}catch(x){}},true);}catch(e){}})();";
const CLOSE_HOOK: &str = "(function(){try{window.close=function(){try{location.href='https://trantor-close.invalid/'}catch(e){}};}catch(e){}})();";

const INSPECTOR_STARTS_ATTACHED: &str = "__WebInspectorPageGroupLevel1__.WebKit2InspectorStartsAttached";

#[derive(Clone)]
struct PageWv {
    route: Route,
    visibility: Arc<Mutex<PageVisibility>>,
    id: String,
    webview: Webview<Wry>,
    /// A popup WebKit created from its opener's configuration: it lives as a plain NSView inside
    /// our window (not a tauri child webview), so `set_bounds` does nothing and `place` is used.
    adopted: bool,
}

impl PageWv {
    fn close(&self) -> BrowserResult<()> {
        // A late callback from the old document must not update its replacement.
        lock(&self.route.slot).closed = true;
        let _ = self.webview.with_webview(|pw| {
            // SAFETY: Tauri supplies the live WKWebView on its main thread.
            let web: &WKWebView = unsafe { &*pw.inner().cast() };
            super::backend_failure_macos::remove(web);
            unsafe { web.stopLoading() };
        });
        if let Err(error) = self.webview.close() {
            lock(&self.route.slot).closed = false;
            return Err(tauri_err(error));
        }
        Ok(())
    }

    fn popped_out(&self) -> bool {
        self.webview.window().label() == format!("browser-{}", slug(&self.route.project))
    }

    /// The new window puts the page on top, also a hidden one.
    fn reparent(&self, window: &Window<Wry>) -> BrowserResult<()> {
        self.webview.reparent(window).map_err(tauri_err)?;
        let popped_out = self.popped_out();
        self.webview.with_webview(move |pw| {
            // SAFETY: Tauri supplies the live WKWebView on the AppKit main thread.
            let web: &WKWebView = unsafe { &*pw.inner().cast() };
            page_visibility::restack(web, popped_out);
        }).map_err(tauri_err)
    }

    fn set_visible(&self, visible: bool) -> BrowserResult<()> {
        let (visibility, popped_out) = (self.visibility.clone(), self.popped_out());
        self.webview.with_webview(move |pw| {
            // SAFETY: Tauri supplies the live WKWebView on the AppKit main thread.
            let web: &WKWebView = unsafe { &*pw.inner().cast() };
            lock(&visibility).apply(web, visible, popped_out);
        }).map_err(tauri_err)
    }
}

/// Where a webview's events go. A popup is built inside WebKit's callback, before the core has
/// given it a page id, so its events wait in `backlog` until the id arrives (window.close() can
/// fire before that).
struct Slot {
    closed: bool,
    id: Option<String>,
    backlog: Vec<BackendEvent>,
}

#[derive(Clone)]
pub(super) struct Route {
    project: String,
    slot: Arc<Mutex<Slot>>,
    sink: Arc<Mutex<Option<Sink>>>,
}

impl Route {
    fn new(project: &str, id: Option<&str>, sink: Arc<Mutex<Option<Sink>>>) -> Self {
        Route { project: project.to_string(), slot: Arc::new(Mutex::new(Slot { closed: false, id: id.map(str::to_string), backlog: Vec::new() })), sink }
    }

    pub(super) fn send(&self, ev: BackendEvent) {
        let id = {
            let mut s = lock(&self.slot);
            if s.closed { return; }
            match &s.id {
                Some(id) => id.clone(),
                None => {
                    s.backlog.push(ev);
                    return;
                }
            }
        };
        // #14564: never call the sink while holding its lock (the sink can wait on the main thread)
        let current_sink = lock(&self.sink).clone();
        if let Some(sink) = current_sink {
            sink(&self.project, &id, ev);
        }
    }

    /// The core named the page: deliver what happened meanwhile.
    fn assign(&self, id: &str) {
        let backlog = {
            let mut s = lock(&self.slot);
            s.id = Some(id.to_string());
            std::mem::take(&mut s.backlog)
        };
        // #14564: never call the sink while holding its lock (the sink can wait on the main thread)
        let current_sink = lock(&self.sink).clone();
        if let Some(sink) = current_sink {
            for ev in backlog {
                sink(&self.project, id, ev);
            }
        }
    }
}

/// A popup the site opened, built hidden in WebKit's callback and waiting for the core's page.
struct PendingPopup {
    created: Instant,
    url: String,
    window: WebviewWindow<Wry>,
    route: Route,
}

impl PendingPopup {
    fn discard(self) {
        lock(&self.route.slot).closed = true;
        let _ = self.window.with_webview(|pw| {
            // SAFETY: AppKit owns this still-live popup on the main thread.
            super::backend_failure_macos::remove(unsafe { &*pw.inner().cast() });
        });
        let _ = self.window.destroy();
    }
}

#[derive(Clone)]
struct Shared {
    app: AppHandle<Wry>,
    sink: Arc<Mutex<Option<Sink>>>,
    pending: Arc<Mutex<HashMap<String, VecDeque<PendingPopup>>>>,
    /// The user agent string each project's pages currently use (popups inherit it).
    uas: Arc<Mutex<HashMap<String, String>>>,
}

static POPUP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Applies the handlers every page needs. A macro because tauri's `WebviewBuilder` and
/// `WebviewWindowBuilder` have the same methods with different closure argument types.
macro_rules! wire {
    ($b:expr, $shared:expr, $route:expr) => {{
        let (r1, r2, r3, r4) = ($route.clone(), $route.clone(), $route.clone(), $route.clone());
        let shared = $shared.clone();
        $b.on_page_load(move |_, payload| {
            let url = payload.url().to_string();
            match payload.event() {
                PageLoadEvent::Started => r1.send(BackendEvent::LoadStarted(url)),
                PageLoadEvent::Finished => r1.send(BackendEvent::LoadFinished(url)),
            }
        })
        .on_document_title_changed(move |_, title| r2.send(BackendEvent::Title(title)))
        .on_navigation(move |url| {
            if url.host_str() == Some(CLOSE_HOST) {
                r3.send(BackendEvent::CloseRequested);
                return false;
            }
            let ok = matches!(url.scheme(), "http" | "https" | "about") && url.host_str() != Some(START_HOST);
            if ok {
                r3.send(BackendEvent::Navigated(url.to_string()));
            }
            ok
        })
        .on_new_window(move |url, features| open_popup(&shared, &r4, url, features))
    }};
}

/// window.open / target=_blank. The popup is created from the opener's own WKWebViewConfiguration
/// (tauri's `NewWindowResponse::Create` + `WebviewWindowBuilder::window_features`), which is what
/// makes WebKit link it to its opener: `window.opener`, `postMessage` and `window.close()` work.
/// The webview starts in a hidden window; `open_page` moves it into the page strip.
fn open_popup(shared: &Shared, opener: &Route, url: tauri::Url, features: NewWindowFeatures) -> NewWindowResponse<Wry> {
    if lock(&opener.slot).closed { return NewWindowResponse::Deny; }
    if url.host_str() == Some(ZOOM_HOST) && url.path() == "/address" {
        let label = crate::project_window::owner(&shared.app, &opener.project)
            .map(|w| w.label().to_string()).unwrap_or_else(|| "main".into());
        if let Some(view) = shared.app.get_webview(&label) { let _ = view.set_focus(); }
        let _ = shared.app.emit_to(&label, "browser://focus-address", json!({ "project": opener.project }));
        return NewWindowResponse::Deny;
    }
    if let Some(step) = zoom_step(&url) {
        opener.send(BackendEvent::ZoomKey(step));
        return NewWindowResponse::Deny;
    }
    if !(matches!(url.scheme(), "http" | "https") || url.as_str() == "about:blank") {
        return NewWindowResponse::Deny;
    }
    let project = opener.project.clone();
    let route = Route::new(&project, None, shared.sink.clone());
    let ua = lock(&shared.uas).get(&project).cloned().unwrap_or_else(|| super::device::DEFAULT_UA.to_string());
    let label = format!("bv-{}-pop{}", slug(&project), POPUP_SEQ.fetch_add(1, Ordering::SeqCst));
    // The configuration is shared with the opener, so no data store here: same cookies already.
    let Ok(blank) = tauri::Url::parse("about:blank") else { return NewWindowResponse::Deny };
    let builder = WebviewWindowBuilder::new(&shared.app, &label, WebviewUrl::External(blank))
        .window_features(features)
        .visible(false)
        .focused(false)
        .user_agent(&ua)
        .initialization_script(CLOSE_HOOK)
        .initialization_script(ZOOM_HOOK)
        .initialization_script_for_all_frames(super::capture_macos::REFUSAL_HOOK);
    let builder = wire!(builder, shared, route);
    let Ok(window) = builder.build() else { return NewWindowResponse::Deny };
    let failure_route = route.clone();
    // WebKit asks for popups on the main thread, where with_webview runs at once
    let (tx, rx) = channel();
    let _ = window.with_webview(move |pw| {
        // SAFETY: Tauri supplies the live WKWebView on its main thread.
        let _ = tx.send(super::backend_failure_macos::install(unsafe { &*pw.inner().cast() }, failure_route));
    });
    if rx.try_recv() != Ok(true) {
        let _ = window.destroy();
        return NewWindowResponse::Deny;
    }
    let mut q = lock(&shared.pending);
    let queue = q.entry(project).or_default();
    let oldest = if queue.len() >= 4 { queue.pop_front() } else { None };
    queue.push_back(PendingPopup { created: Instant::now(), url: url.to_string(), window: window.clone(), route });
    drop(q);
    if let Some(old) = oldest { old.discard(); }
    opener.send(BackendEvent::NewWindow(url.to_string()));
    NewWindowResponse::Create { window }
}

/// The page key hook's report: in 1, out -1, reset 0; None for any other url.
fn zoom_step(url: &tauri::Url) -> Option<i8> {
    if url.host_str() != Some(ZOOM_HOST) {
        return None;
    }
    match url.path() {
        "/in" => Some(1),
        "/out" => Some(-1),
        "/reset" => Some(0),
        _ => None,
    }
}

#[derive(Default)]
struct ProjectPages {
    pages: Vec<PageWv>,
    popout: Option<Window<Wry>>,
    /// #14561: the pop-out window's toolbar webview (page strip and toolbar, the app's own UI).
    bar: Option<Webview<Wry>>,
}

type Projects = Arc<Mutex<HashMap<String, ProjectPages>>>;

pub struct MacBackend {
    app: AppHandle<Wry>,
    sink: Arc<Mutex<Option<Sink>>>,
    pending: Arc<Mutex<HashMap<String, VecDeque<PendingPopup>>>>,
    uas: Arc<Mutex<HashMap<String, String>>>,
    projects: Projects,
    polling: AtomicBool,
    saved_frames: Mutex<HashMap<String, (LogicalSize<f64>, LogicalPosition<f64>)>>,
}

impl MacBackend {
    pub fn new(app: AppHandle<Wry>) -> Self {
        MacBackend { app, saved_frames: Default::default(), sink: Arc::new(Mutex::new(None)), pending: Default::default(), uas: Default::default(), projects: Arc::new(Mutex::new(HashMap::new())), polling: AtomicBool::new(false) }
    }

    /// Runs on the main thread, at once when already there. None when it did not answer in time.
    fn on_main<T: Send + 'static>(&self, f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
        if MainThreadMarker::new().is_some() { return Some(f()); }
        let (tx, rx) = channel();
        self.app.run_on_main_thread(move || { let _ = tx.send(f()); }).ok()?;
        rx.recv_timeout(Duration::from_secs(2)).ok()
    }

    /// Drops a closed page, and the pop-out window with the last one; its frame comes back.
    fn forget(&self, project: &str, child: &PageWv) -> Option<Rect> {
        let last = {
            let mut g = lock(&self.projects);
            let pp = g.get_mut(project)?;
            pp.pages.retain(|p| !Arc::ptr_eq(&p.route.slot, &child.route.slot));
            if pp.pages.is_empty() { g.remove(project) } else { None }
        }?;
        if let Some(bar) = last.bar { let _ = bar.close(); }
        let frame = last.popout.as_ref().and_then(frame_of);
        if let Some(win) = last.popout { let _ = win.destroy(); }
        frame
    }

    /// The window that shows the project's pages.
    fn shown_in(&self, project: &str) -> Option<Window<Wry>> {
        let popout = lock(&self.projects).get(project).and_then(|pp| pp.popout.clone());
        popout.or_else(|| crate::project_window::owner(&self.app, project))
    }

    fn webview(&self, project: &str, page: &str) -> BrowserResult<Webview<Wry>> {
        Ok(self.page(project, page)?.webview)
    }

    fn page(&self, project: &str, page: &str) -> BrowserResult<PageWv> {
        lock(&self.projects)
            .get(project)
            .and_then(|pp| pp.pages.iter().find(|p| p.id == page))
            .cloned()
            .ok_or_else(|| BrowserError::new("not_found", format!("no page {page} in this project's browser")))
    }

    /// Samples every page's own state a few times a second. A page that finishes loading while
    /// hidden may never report it through the navigation delegate, and a single-page app changes
    /// its url without any navigation event, so the webview itself is the source of truth.
    fn start_poller(&self) {
        if self.polling.swap(true, Ordering::SeqCst) {
            return;
        }
        let (projects, sink) = (self.projects.clone(), self.sink.clone());
        let pending = self.pending.clone();
        std::thread::spawn(move || {
            #[derive(Default, PartialEq, Clone)]
            struct Last {
                url: Option<String>,
                title: String,
                back: bool,
                fwd: bool,
            }
            let mut last: HashMap<(String, String), Last> = HashMap::new();
            let mut popout_sizes: HashMap<String, (f64, f64)> = HashMap::new();
            loop {
                std::thread::sleep(Duration::from_millis(300));
                // A refused popup may never be adopted. Destroy its hidden
                // window off the queue lock, even if no more popups arrive.
                let mut expired = Vec::new();
                lock(&pending).retain(|_, queue| {
                    while queue.front().is_some_and(|p| p.created.elapsed() >= Duration::from_secs(10)) {
                        if let Some(popup) = queue.pop_front() { expired.push(popup); }
                    }
                    !queue.is_empty()
                });
                for popup in expired { popup.discard(); }
                // #14561: the pop-out window's size, read from the window itself each tick
                let popouts: Vec<(String, Window<Wry>)> =
                    lock(&projects).iter().filter_map(|(proj, pp)| pp.popout.clone().map(|w| (proj.clone(), w))).collect();
                popout_sizes.retain(|k, _| popouts.iter().any(|(p, _)| p == k));
                // #14564: copy the sink out first. `if let Some(x) = lock(..).clone()` keeps the guard
                // alive for the whole block, and content_size() waits on the main thread, which in turn
                // waited on this lock to report a navigation: a deadlock that froze the app on resize.
                let current_sink = lock(&sink).clone();
                if let Some(sink) = current_sink {
                    for (proj, win) in &popouts {
                        let Some(size) = content_size(win) else { continue };
                        if popout_sizes.get(proj) != Some(&size) {
                            popout_sizes.insert(proj.clone(), size);
                            sink(proj, "", BackendEvent::PopoutResized { w: size.0, h: size.1 });
                        }
                    }
                }
                let list: Vec<PageWv> = lock(&projects).values().flat_map(|pp| pp.pages.iter().cloned()).collect();
                last.retain(|k, _| list.iter().any(|p| p.route.project == k.0 && p.id == k.1));
                for page in list {
                    // #17761: a page that cannot be read still runs out of time
                    let Some((url, title, loading, back, fwd, level, on_screen, at)) = sample(&page.webview) else {
                        page.route.send(BackendEvent::Unread);
                        continue;
                    };
                    let prev = last.entry((page.route.project.clone(), page.id.clone())).or_default();
                    let now = Last { url: url.clone(), title: title.clone(), back, fwd };
                    let ev = BackendEvent::Observed {
                        url: (prev.url != now.url).then_some(url).flatten(),
                        title: (prev.title != now.title).then_some(title),
                        loading,
                        can_back: (prev.back != back).then_some(back),
                        can_forward: (prev.fwd != fwd).then_some(fwd),
                    };
                    *prev = now;
                    page.route.send(BackendEvent::Capturing { level, on_screen, at });
                    page.route.send(ev);
                }
            }
        });
    }
}

/// (url, title, isLoading, canGoBack, canGoForward, capture, window up, when) read on the main thread.
#[allow(clippy::type_complexity)]
fn sample(wv: &Webview<Wry>) -> Option<(Option<String>, String, bool, bool, bool, Devices, bool, Instant)> {
    let (tx, rx) = channel();
    wv.with_webview(move |pw| {
        // SAFETY: on macOS `inner()` is the WKWebView this webview wraps, valid on this thread.
        let web: &WKWebView = unsafe { &*pw.inner().cast() };
        let url = unsafe { web.URL() }.and_then(|u| u.absoluteString()).map(|s| s.to_string());
        let title = unsafe { web.title() }.map(|s| s.to_string()).unwrap_or_default();
        let (microphone, camera) = super::capture_macos::levels(web);
        let _ = tx.send(unsafe { (url, title, web.isLoading(), web.canGoBack(), web.canGoForward(), Devices { microphone, camera }, web.window().is_some_and(|w| super::capture_macos::up(&w)) && !web.isHiddenOrHasHiddenAncestor(), Instant::now()) });
    })
    .ok()?;
    rx.recv_timeout(Duration::from_millis(500)).ok()
}

pub(crate) fn slug(project: &str) -> String {
    project.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect()
}

/// One persistent WKWebsiteDataStore per project, so cookies and sign-ins survive restarts.
/// Tauri 2.11 offers `data_store_identifier` on macOS 14+ (a 16 byte id); `data_directory` is
/// not available on WKWebView. Older macOS falls back to the shared default store, which still
/// persists but is not isolated per project.
fn store_id(project: &str) -> [u8; 16] {
    let digest = Sha256::digest(format!("trantor-browser:{project}").as_bytes());
    let mut id = [0u8; 16];
    id.copy_from_slice(&digest[..16]);
    id
}

fn unguarded() -> BrowserError {
    let _ = crate::changes::app_log("browser capture: the guard is not in place, no page opened".into());
    BrowserError::new("unguarded", "Trantor could not make sure that this page has to ask for your microphone and camera, so it did not open it. Restart Trantor to try again.")
}

fn tauri_err(e: tauri::Error) -> BrowserError {
    BrowserError::new("timeout", e.to_string())
}

/// What `title_inset` reads from a window, taken only while the window is still open (#14597).
struct TitleGeometry {
    /// false once the window was closed (it no longer has a window device)
    open: bool,
    content_h: Option<f64>,
    layout_h: f64,
    /// #14588: an Overlay title bar (transparent) gets no WebKit content inset, so the DOM is not shifted
    transparent_title: bool,
}

/// A gone or closed window, or one whose web content draws under a transparent title bar, has no
/// title bar to clear: WebKit insets the DOM only below an opaque one.
fn inset_of(g: Option<TitleGeometry>) -> f64 {
    match g {
        Some(g) if g.open && !g.transparent_title => (g.content_h.unwrap_or(0.0) - g.layout_h).max(0.0),
        _ => 0.0,
    }
}

/// Holds a window's NSWindow for one main-thread read, or None once the window was destroyed:
/// it is looked up by label at read time, so a closure queued before a close cannot reach a
/// freed window (#14597).
pub(super) fn live_ns_window(app: &AppHandle<Wry>, label: &str) -> Option<Retained<objc2_app_kit::NSWindow>> {
    MainThreadMarker::new()?;
    let ptr = app.get_window(label)?.ns_window().ok()?;
    // SAFETY: on the main thread, and the window is still registered, so tao still owns its
    // NSWindow; the retain keeps it alive for as long as the caller holds it.
    unsafe { Retained::retain(ptr.cast::<objc2_app_kit::NSWindow>()) }
}

/// A window's content view height. The view is borrowed, not retained: a retain/release pair here
/// was what freed a stale TaoView in the 2.1.42 crash (#14597).
pub(super) fn content_height(ns: &objc2_app_kit::NSWindow) -> Option<f64> {
    let view: *const objc2_app_kit::NSView = unsafe { objc2::msg_send![ns, contentView] };
    // SAFETY: main thread; the window, which owns its content view, is retained by the caller.
    unsafe { view.as_ref() }.map(|v| v.frame().size.height)
}

/// How far a window's content area runs up under its title bar (contentView minus the layout rect).
/// The app's own DOM starts below it, so a page placed from DOM coordinates must shift down by it.
fn title_inset(win: &Window) -> f64 {
    fn read(app: &AppHandle<Wry>, label: &str) -> Option<TitleGeometry> {
        let ns = live_ns_window(app, label)?;
        Some(TitleGeometry {
            open: ns.windowNumber() > 0,
            content_h: content_height(&ns),
            layout_h: ns.contentLayoutRect().size.height,
            transparent_title: ns.titlebarAppearsTransparent(),
        })
    }
    let (app, label) = (win.app_handle().clone(), win.label().to_string());
    // already on the main thread (a window event): read directly, waiting on it would deadlock
    if MainThreadMarker::new().is_some() {
        return inset_of(read(&app, &label));
    }
    let (tx, rx) = channel();
    let main = app.clone();
    let sent = main.run_on_main_thread(move || {
        let _ = tx.send(inset_of(read(&app, &label)));
    });
    if sent.is_err() {
        return 0.0;
    }
    rx.recv_timeout(Duration::from_secs(2)).unwrap_or(0.0)
}

fn below_title(r: Rect, inset: f64) -> Rect {
    Rect { x: r.x, y: r.y + inset, w: r.w, h: r.h }
}

fn bounds(r: Rect) -> tauri::Rect {
    tauri::Rect { position: LogicalPosition::new(r.x, r.y).into(), size: LogicalSize::new(r.w, r.h).into() }
}

/// Puts a page at `r` (logical, from the window's top-left). A popup adopted from WebKit is a plain
/// NSView whose parent is not flipped, so tauri's `set_bounds` (child webviews only) cannot move it.
fn place(wv: &Webview<Wry>, adopted: bool, r: Rect) {
    if !adopted {
        let _ = wv.set_bounds(bounds(r));
        return;
    }
    let _ = wv.with_webview(move |pw| {
        // SAFETY: as in `sample`; these closures run on the main thread.
        let web: &WKWebView = unsafe { &*pw.inner().cast() };
        if let Some(parent) = unsafe { web.superview() } {
            let ph = parent.frame().size.height;
            web.setFrame(CGRect::new(CGPoint::new(r.x, ph - r.y - r.h), CGSize::new(r.w, r.h)));
        }
    });
}

/// #14561: in a pop-out window the page takes the window's content area (below the title bar)
/// and stretches with it, so every resize, by hand or by code, keeps it full size without
/// waiting for a resize event (they stopped arriving after the first). `stretch: false` puts the
/// page back to hand placement before it returns to the main window.
fn fit_to_window(wv: &Webview<Wry>, stretch: bool) {
    let _ = wv.with_webview(move |pw| {
        // SAFETY: as in `sample`; these closures run on the main thread.
        let web: &WKWebView = unsafe { &*pw.inner().cast() };
        if !stretch {
            page_visibility::pin_to_pane(web);
            return;
        }
        if let Some(win) = web.window() {
            // the top POPOUT_BAR_H points belong to the toolbar webview
            let r = win.contentLayoutRect();
            let h = (r.size.height - super::core::POPOUT_BAR_H).max(1.0);
            web.setFrame(CGRect::new(r.origin, CGSize::new(r.size.width, h)));
            web.setAutoresizingMask(
                objc2_app_kit::NSAutoresizingMaskOptions::ViewWidthSizable | objc2_app_kit::NSAutoresizingMaskOptions::ViewHeightSizable,
            );
        }
    });
}

/// #14561: the toolbar webview sits on the top `h` points of the window's content area, pinned to
/// the top and as wide as the window; growing it (a menu is open) overlays the page below.
fn fit_bar(bar: &Webview<Wry>, h: f64) {
    let _ = bar.with_webview(move |pw| {
        // SAFETY: as in `sample`; these closures run on the main thread.
        let web: &WKWebView = unsafe { &*pw.inner().cast() };
        if let Some(win) = web.window() {
            let r = win.contentLayoutRect();
            let h = h.min(r.size.height);
            web.setFrame(CGRect::new(CGPoint::new(r.origin.x, r.origin.y + r.size.height - h), CGSize::new(r.size.width, h)));
            web.setAutoresizingMask(
                objc2_app_kit::NSAutoresizingMaskOptions::ViewWidthSizable | objc2_app_kit::NSAutoresizingMaskOptions::ViewMinYMargin,
            );
        }
    });
}

/// The query value naming the project for the toolbar page (project ids are canonical already).
fn bar_url(project: &str) -> String {
    let q: String = project.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' { c.to_string() } else { format!("%{:02X}", c as u32 & 0xFF) }).collect();
    format!("index.html?browser-bar={q}")
}

/// The pop-out window's content size below the title bar, in points (#14561).
fn content_size(win: &Window<Wry>) -> Option<(f64, f64)> {
    let scale = win.scale_factor().ok()?;
    let s = win.inner_size().ok()?.to_logical::<f64>(scale);
    Some((s.width, s.height))
}

fn frame_of(win: &Window<Wry>) -> Option<Rect> {
    let scale = win.scale_factor().ok()?;
    let pos = win.outer_position().ok()?.to_logical::<f64>(scale);
    let size = win.inner_size().ok()?.to_logical::<f64>(scale);
    Some(Rect { x: pos.x, y: pos.y, w: size.width, h: size.height })
}

/// The page bounds that fill a pop-out window below its title bar.
fn fill(win: &Window<Wry>, inset: f64) -> Rect {
    let scale = win.scale_factor().unwrap_or(1.0);
    let s = win.inner_size().map(|s| s.to_logical::<f64>(scale)).unwrap_or(LogicalSize::new(1100.0, 760.0));
    Rect { x: 0.0, y: inset, w: s.width, h: (s.height - inset).max(1.0) }
}

impl Backend for MacBackend {
    fn claim_workspace(&self, project: &str) -> BrowserResult<()> {
        let pages = {
            let projects = lock(&self.projects);
            let Some(pp) = projects.get(project) else { return Ok(()) };
            if pp.popout.is_some() { return Ok(()) }
            pp.pages.clone()
        };
        let owner = crate::project_window::owner(&self.app, project).ok_or_else(|| BrowserError::new("not_found", "the workspace window is not open"))?;
        for page in pages {
            page.set_visible(false)?;
            page.reparent(&owner)?;
        }
        Ok(())
    }

    fn release_workspace(&self, project: &str) -> BrowserResult<bool> {
        let pages = {
            let projects = lock(&self.projects);
            let Some(pp) = projects.get(project) else { return Ok(false) };
            if pp.popout.is_some() { return Ok(false) }
            pp.pages.clone()
        };
        if pages.is_empty() { return Ok(false) }
        let Some(main) = self.app.get_window("main") else {
            for page in pages { self.close_page(project, &page.id)?; }
            return Ok(true);
        };
        for page in pages {
            page.set_visible(false)?;
            page.reparent(&main)?;
        }
        Ok(false)
    }

    fn set_sink(&self, sink: Sink) {
        *lock(&self.sink) = Some(sink);
    }

    fn open_page(&self, project: &str, page: &str, url: &str, spec: PageSpec) -> BrowserResult<()> {
        let popout = lock(&self.projects).get(project).and_then(|pp| pp.popout.clone());
        let window = match &popout {
            Some(w) => w.clone(),
            None => crate::project_window::owner(&self.app, project).ok_or_else(|| BrowserError::new("not_found", "the workspace window is not open"))?,
        };
        let inset = title_inset(&window);
        let r = if popout.is_some() { fill(&window, inset) } else { below_title(spec.rect.sane(), inset) };
        lock(&self.uas).insert(project.to_string(), spec.ua.clone());
        let shared = Shared { app: self.app.clone(), sink: self.sink.clone(), pending: self.pending.clone(), uas: self.uas.clone() };
        // A popup WebKit already created (window.open): adopt it instead of building a new webview.
        let adopt = if spec.popup {
            let mut q = lock(&self.pending);
            let queue = q.entry(project.to_string()).or_default();
            let at = queue.iter().position(|p| p.url == url).or(if queue.is_empty() { None } else { Some(0) });
            at.and_then(|i| queue.remove(i))
        } else {
            None
        };
        let (webview, adopted, route) = if let Some(p) = adopt {
            let webview = p.window.as_ref().clone();
            webview.reparent(&window).map_err(tauri_err)?;
            let _ = p.window.destroy();
            // as a window's content view it resizes with its parent: ours is placed by hand
            let _ = webview.with_webview(|pw| {
                // SAFETY: as in `sample`; these closures run on the main thread.
                let web: &WKWebView = unsafe { &*pw.inner().cast() };
                page_visibility::pin_to_pane(web);
            });
            place(&webview, true, r);
            p.route.assign(page);
            (webview, true, p.route)
        } else {
            let parsed = tauri::Url::parse(url).map_err(|e| BrowserError::new("bad_request", e.to_string()))?;
            let route = Route::new(project, Some(page), self.sink.clone());
            let start = tauri::Url::parse(&format!("https://{START_HOST}/")).map_err(|e| BrowserError::new("bad_request", e.to_string()))?;
            let mut builder = WebviewBuilder::new(format!("bv-{}-{}", slug(project), page), WebviewUrl::External(start))
                .user_agent(&spec.ua)
                .data_store_identifier(store_id(project))
                .initialization_script(ZOOM_HOOK)
                .initialization_script_for_all_frames(super::capture_macos::REFUSAL_HOOK);
            if spec.popup {
                builder = builder.initialization_script(CLOSE_HOOK);
            }
            let builder = wire!(builder, shared, route);
            // #18965: a new child is on screen at once, so one that is to stay hidden is made beside the window
            let left = if spec.visible { r.x } else { -r.w };
            let webview = window.add_child(builder, LogicalPosition::new(left, r.y), LogicalSize::new(r.w, r.h)).map_err(tauri_err)?;
            let failure_route = route.clone();
            let (tx, rx) = channel();
            // #17761: this webview's own delegate is checked before its first real load
            let _ = webview.with_webview(move |pw| {
                // SAFETY: Tauri supplies the live WKWebView on its main thread.
                let _ = tx.send(super::backend_failure_macos::install(unsafe { &*pw.inner().cast() }, failure_route));
            });
            let opened = if rx.recv_timeout(Duration::from_secs(5)) == Ok(true) { webview.navigate(parsed).map_err(tauri_err) } else { Err(unguarded()) };
            if let Err(e) = opened {
                let _ = webview.close();
                return Err(e);
            }
            (webview, false, route)
        };
        let child = PageWv { route, id: page.to_string(), webview, adopted, visibility: Default::default() };
        if let Err(error) = child.set_visible(spec.visible) {
            let _ = child.close();
            return Err(error);
        }
        if !spec.visible {
            place(&child.webview, child.adopted, r);
        }
        let webview = &child.webview;
        if (spec.zoom - 1.0).abs() > 1e-9 {
            let _ = webview.set_zoom(spec.zoom);
        }
        // NSViews no longer clip by default (macOS 14): a loaded page drew past its top edge over
        // the address bar. Clip the page to its own frame. Also let Web Inspector attach (13.3+).
        let _ = webview.with_webview(|pw| {
            // SAFETY: as in `sample`; these closures run on the main thread.
            let web: &WKWebView = unsafe { &*pw.inner().cast() };
            web.setClipsToBounds(true);
            // #14598: trackpad pinch zooms the page, as in Safari
            unsafe { web.setAllowsMagnification(true) };
            if let Some(parent) = unsafe { web.superview() } {
                parent.setClipsToBounds(true);
            }
            if web.respondsToSelector(objc2::sel!(setInspectable:)) {
                unsafe { web.setInspectable(true) };
            }
        });
        lock(&self.projects).entry(project.to_string()).or_default().pages.push(child);
        self.start_poller();
        Ok(())
    }

    fn set_rect(&self, project: &str, page: &str, rect: Rect) -> BrowserResult<()> {
        let child = self.page(project, page)?;
        let main = crate::project_window::owner(&self.app, project).ok_or_else(|| BrowserError::new("not_found", "the workspace window is not open"))?;
        if child.webview.window().label() != main.label() {
            child.reparent(&main)?;
        }
        place(&child.webview, child.adopted, below_title(rect, title_inset(&main)));
        Ok(())
    }

    fn set_visible(&self, project: &str, page: &str, visible: bool) -> BrowserResult<()> {
        self.page(project, page)?.set_visible(visible)
    }

    fn navigate(&self, project: &str, page: &str, url: &str) -> BrowserResult<()> {
        let parsed = tauri::Url::parse(url).map_err(|e| BrowserError::new("bad_request", e.to_string()))?;
        self.webview(project, page)?.navigate(parsed).map_err(tauri_err)
    }

    fn eval(&self, project: &str, page: &str, js: &str, timeout: Duration) -> BrowserResult<String> {
        let (tx, rx) = channel();
        self.webview(project, page)?
            .eval_with_callback(js, move |s| {
                let _ = tx.send(s);
            })
            .map_err(tauri_err)?;
        rx.recv_timeout(timeout).map_err(|_| BrowserError::new("timeout", "the page did not answer in time"))
    }

    fn run_script(&self, project: &str, page: &str, js: &str) -> BrowserResult<()> {
        self.webview(project, page)?.eval(js).map_err(tauri_err)
    }

    fn history(&self, project: &str, page: &str) -> (bool, bool) {
        sample(&match self.webview(project, page) {
            Ok(wv) => wv,
            Err(_) => return (false, false),
        })
        .map(|s| (s.3, s.4))
        .unwrap_or((false, false))
    }

    fn app_snapshot(&self, window: &str, project: &str) -> BrowserResult<super::app_snapshot_plan::AppShot> {
        let win = if window == "main" {
            crate::project_window::owner(&self.app, project)
        } else {
            lock(&self.projects).get(project).and_then(|p| p.popout.clone())
        }.ok_or_else(|| BrowserError::new("window_not_open", format!("{window} window is not open for project {project}")))?;
        super::app_snapshot_macos::snapshot(&self.app, win)
    }

    fn app_window(&self, window: &str, project: &str, action: &str) -> BrowserResult<Value> {
        let win = if window == "main" {
            crate::project_window::owner(&self.app, project)
        } else {
            lock(&self.projects).get(project).and_then(|p| p.popout.clone())
        }.ok_or_else(|| BrowserError::new("window_not_open", format!("{window} window is not open for project {project}")))?;
        if action == "focus" {
            win.set_focus().map_err(tauri_err)?;
            return Ok(json!({ "window": window, "action": action }));
        }
        // #14565: the projects lock is not held across the main-thread call; the toggle runs on main.
        let (tx, rx) = channel();
        let want = action == "fullscreen";
        self.app.run_on_main_thread(move || {
            let out = (|| -> Result<bool, String> {
                let ptr = win.ns_window().map_err(|e| e.to_string())?;
                // SAFETY: ns_window is this window's live NSWindow, read on the main thread.
                let ns: &objc2_app_kit::NSWindow = unsafe { &*ptr.cast() };
                let full = ns.styleMask().contains(objc2_app_kit::NSWindowStyleMask::FullScreen);
                if full != want {
                    // SAFETY: as above; toggleFullScreen only needs a valid receiver on main.
                    ns.toggleFullScreen(None);
                }
                Ok(want)
            })();
            let _ = tx.send(out);
        }).map_err(|e| BrowserError::new("window_failed", e.to_string()))?;
        let full = rx.recv_timeout(Duration::from_secs(5))
            .map_err(|_| BrowserError::new("timeout", "the window did not answer in time"))?
            .map_err(|e| BrowserError::new("window_failed", e))?;
        Ok(json!({ "window": window, "action": action, "fullscreen": full }))
    }

    fn app_window_size(&self, window: &str, project: &str, size: Option<(u32, u32)>) -> BrowserResult<Value> {
        let win = if window == "main" {
            crate::project_window::owner(&self.app, project)
        } else {
            lock(&self.projects).get(project).and_then(|p| p.popout.clone())
        }.ok_or_else(|| BrowserError::new("window_not_open", format!("{window} window is not open for project {project}")))?;
        let mut frames = lock(&self.saved_frames);
        let label = win.label().to_string();
        let scale = win.scale_factor().map_err(tauri_err)?;
        let target = if let Some((width, height)) = size {
            if !frames.contains_key(&label) {
                frames.insert(label.clone(), (
                    win.inner_size().map_err(tauri_err)?.to_logical::<f64>(scale),
                    win.outer_position().map_err(tauri_err)?.to_logical::<f64>(scale),
                ));
            }
            LogicalSize::new(width as f64, height as f64)
        } else {
            frames.get(&label).ok_or_else(|| BrowserError::new("no_saved_frame", "this window has no saved frame to restore"))?.0
        };
        win.set_size(target).map_err(tauri_err)?;
        if size.is_none() {
            let position = frames.get(&label).unwrap().1;
            win.set_position(position).map_err(tauri_err)?;
            frames.remove(&label);
        }
        Ok(json!({ "window": window, "action": "size", "width": target.width, "height": target.height }))
    }

    fn app_navigate(&self, screen: &str, project: &str, gate: &Gate) -> BrowserResult<()> {
        let label = crate::project_window::owner(&self.app, project).map(|w| w.label().to_string()).unwrap_or_else(|| "main".into());
        let (app, gate, body) = (self.app.clone(), gate.clone(), json!({ "screen": screen, "project": project }));
        // the front end's ShellV2 listens for this event and navigates as if the operator clicked
        self.on_main(move || {
            gate()?;
            app.emit_to(label, "app://navigate", body).map_err(|e| BrowserError::new("window_failed", e.to_string()))
        }).unwrap_or_else(|| Err(BrowserError::new("timeout", "the app window did not answer in time")))
    }

    fn app_eval(&self, window: &str, project: &str, js: &str, timeout: Duration, gate: &Gate) -> BrowserResult<String> {
        // #14565: the projects lock is released before the eval, which waits on the main thread.
        let wv = if window == "main" {
            crate::project_window::owner(&self.app, project).and_then(|w| self.app.get_webview(w.label())).ok_or_else(|| BrowserError::new("not_found", "the main window is not open"))?
        } else {
            let bar = lock(&self.projects).get(project).and_then(|pp| pp.bar.clone());
            bar.or_else(|| self.app.get_webview(&format!("bvbar-{}", slug(project))))
                .ok_or_else(|| BrowserError::new("window_not_open", format!("popout window is not open for project {project}")))?
        };
        let (tx, rx) = channel();
        let (js, gate) = (js.to_string(), gate.clone());
        // #17761: gate and script in one main thread step; a question can only be drawn after both
        self.app.run_on_main_thread(move || {
            let failed = tx.clone();
            let sent = gate().and_then(|()| wv.eval_with_callback(js, move |s| { let _ = tx.send(Ok(s)); }).map_err(tauri_err));
            if let Err(e) = sent { let _ = failed.send(Err(e)); }
        }).map_err(tauri_err)?;
        rx.recv_timeout(timeout).map_err(|_| BrowserError::new("timeout", "the app window did not answer in time"))?
    }

    fn snapshot(&self, project: &str, page: &str, clip: Option<Rect>) -> BrowserResult<Vec<u8>> {
        let (tx, rx) = channel();
        self.webview(project, page)?
            .with_webview(move |pw| {
                // SAFETY: as in `sample`; these closures run on the main thread.
                let web: &WKWebView = unsafe { &*pw.inner().cast() };
                let Some(mtm) = MainThreadMarker::new() else {
                    let _ = tx.send(Err("snapshot must start on the main thread".to_string()));
                    return;
                };
                let cfg = unsafe { WKSnapshotConfiguration::new(mtm) };
                if let Some(r) = clip {
                    unsafe { cfg.setRect(CGRect::new(CGPoint::new(r.x, r.y), CGSize::new(r.w, r.h))) };
                }
                let tx2 = tx.clone();
                let block = RcBlock::new(move |img: *mut NSImage, err: *mut NSError| {
                    let out = if img.is_null() {
                        let why = unsafe { err.as_ref() }.map(|e| e.localizedDescription().to_string()).unwrap_or_default();
                        Err(format!("the page gave no snapshot {why}").trim().to_string())
                    } else {
                        png_of(unsafe { &*img }).ok_or_else(|| "could not encode the snapshot".to_string())
                    };
                    let _ = tx2.send(out);
                });
                unsafe { web.takeSnapshotWithConfiguration_completionHandler(Some(&cfg), &block) };
            })
            .map_err(tauri_err)?;
        rx.recv_timeout(Duration::from_secs(10))
            .map_err(|_| BrowserError::new("timeout", "the snapshot did not finish in time"))?
            .map_err(|m| BrowserError::new("timeout", m))
    }

    fn pop_out(&self, project: &str, frame: Option<Rect>) -> BrowserResult<()> {
        // The lock is not held across window calls: those wait on the main thread.
        let (pages, existing) = {
            let g = lock(&self.projects);
            let pp = g.get(project).ok_or_else(|| BrowserError::new("not_found", "no page is open in this project's browser"))?;
            (pp.pages.clone(), pp.popout.clone())
        };
        if let Some(win) = existing {
            let _ = win.show();
            let _ = win.set_focus();
            return Ok(());
        }
        let label = format!("browser-{}", slug(project));
        let f = frame.map(Rect::sane).unwrap_or(Rect { x: 0.0, y: 0.0, w: 1100.0, h: 760.0 });
        let mut wb = WindowBuilder::new(&self.app, &label).title(format!("Browser - {project}")).inner_size(f.w, f.h);
        wb = if frame.is_some() { wb.position(f.x, f.y) } else { wb.center() };
        let win = wb.build().map_err(tauri_err)?;
        for page in &pages {
            page.reparent(&win)?;
            fit_to_window(&page.webview, true);
        }
        // #14561: the window's own page strip and toolbar, built from the app's UI
        let bar = win
            .add_child(
                WebviewBuilder::new(format!("bvbar-{}", slug(project)), WebviewUrl::App(bar_url(project).into())),
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(f.w, super::core::POPOUT_BAR_H),
            )
            .map_err(tauri_err)?;
        fit_bar(&bar, super::core::POPOUT_BAR_H);
        let sink = lock(&self.sink).clone();
        let p = project.to_string();
        win.on_window_event(move |ev| {
            if let WindowEvent::CloseRequested { api, .. } = ev {
                api.prevent_close();
                if let Some(s) = &sink {
                    s(&p, "", BackendEvent::PopoutClosed);
                }
            }
        });
        let _ = win.set_focus();
        let mut g = lock(&self.projects);
        let pp = g.entry(project.to_string()).or_default();
        pp.popout = Some(win);
        pp.bar = Some(bar);
        Ok(())
    }

    fn put_back(&self, project: &str, rect: Rect) -> BrowserResult<Option<Rect>> {
        let main = crate::project_window::owner(&self.app, project).ok_or_else(|| BrowserError::new("not_found", "the workspace window is not open"))?;
        let (pages, win) = {
            let mut g = lock(&self.projects);
            let pp = g.get_mut(project).ok_or_else(|| BrowserError::new("not_found", "no page is open in this project's browser"))?;
            let bar = pp.bar.take();
            (pp.pages.clone(), pp.popout.take().map(|w| (w, bar)))
        };
        let Some((win, bar)) = win else { return Ok(None) };
        if let Some(bar) = bar {
            let _ = bar.close();
        }
        let frame = frame_of(&win);
        let inset = title_inset(&main);
        for page in &pages {
            page.reparent(&main)?;
            fit_to_window(&page.webview, false);
            place(&page.webview, page.adopted, below_title(rect.sane(), inset));
        }
        let _ = win.destroy();
        Ok(frame)
    }

    fn set_bar_height(&self, project: &str, height: f64) -> BrowserResult<()> {
        let bar = lock(&self.projects).get(project).and_then(|pp| pp.bar.clone());
        if let Some(bar) = bar {
            fit_bar(&bar, height);
        }
        Ok(())
    }

    fn close_page(&self, project: &str, page: &str) -> BrowserResult<Option<Rect>> {
        let Ok(child) = self.page(project, page) else { return Ok(None) };
        child.close()?;
        Ok(self.forget(project, &child))
    }

    fn close_page_if(&self, project: &str, page: &str, still: Confirm) -> BrowserResult<bool> {
        let child = self.page(project, page)?;
        let late = || BrowserError::new("timeout", "the page did not close in time");
        // taken back when the main thread is too slow, so it cannot close anything afterwards
        let ticket = Arc::new(Mutex::new(Some(still)));
        let (tx, rx) = channel();
        let (mine, closing) = (ticket.clone(), child.clone());
        self.app.run_on_main_thread(move || {
            let Some(still) = lock(&mine).take() else { return };
            let _ = tx.send(if still() { closing.close().map(|()| true) } else { Ok(false) });
        }).map_err(tauri_err)?;
        let closed = match rx.recv_timeout(Duration::from_secs(2)) {
            Ok(done) => done,
            Err(_) if lock(&ticket).take().is_some() => Err(late()),
            // it had just started
            Err(_) => rx.recv().unwrap_or_else(|_| Err(late())),
        }?;
        if closed { self.forget(project, &child); }
        Ok(closed)
    }
    fn set_zoom(&self, project: &str, page: &str, zoom: f64) -> BrowserResult<()> {
        self.webview(project, page)?.set_zoom(zoom).map_err(tauri_err)
    }

    fn find(&self, project: &str, page: &str, text: &str, backwards: bool) -> BrowserResult<bool> {
        let (tx, rx) = channel();
        let text = text.to_string();
        self.webview(project, page)?
            .with_webview(move |pw| {
                // SAFETY: as in `sample`; these closures run on the main thread.
                let web: &WKWebView = unsafe { &*pw.inner().cast() };
                let Some(mtm) = MainThreadMarker::new() else { return };
                let cfg = unsafe { WKFindConfiguration::new(mtm) };
                unsafe {
                    cfg.setBackwards(backwards);
                    cfg.setWraps(true);
                }
                let tx2 = tx.clone();
                let block = RcBlock::new(move |res: NonNull<WKFindResult>| {
                    let _ = tx2.send(unsafe { res.as_ref().matchFound() });
                });
                unsafe { web.findString_withConfiguration_completionHandler(&NSString::from_str(&text), Some(&cfg), &block) };
            })
            .map_err(tauri_err)?;
        rx.recv_timeout(Duration::from_secs(5)).map_err(|_| BrowserError::new("timeout", "find did not finish in time"))
    }

    fn find_clear(&self, project: &str, page: &str) -> BrowserResult<()> {
        // WKWebView has no public "end find" call; clearing the selection removes the highlight.
        self.run_script(project, page, "try{window.getSelection().removeAllRanges();}catch(e){}")
    }

    fn inspect(&self, project: &str, page: &str) -> BrowserResult<()> {
        let webview = self.webview(project, page)?;
        webview.with_webview(|_| {
            // Docked, WebKit resizes the page to the whole window and covers the app (#17624).
            // It reads this preference when the Inspector opens; its own window leaves the page alone.
            NSUserDefaults::standardUserDefaults().setBool_forKey(false, &NSString::from_str(INSPECTOR_STARTS_ATTACHED));
        }).map_err(tauri_err)?;
        webview.open_devtools();
        Ok(())
    }

    fn set_user_agent(&self, project: &str, page: &str, ua: &str) -> BrowserResult<()> {
        lock(&self.uas).insert(project.to_string(), ua.to_string());
        let ua = ua.to_string();
        self.webview(project, page)?
            .with_webview(move |pw| {
                // SAFETY: as in `sample`; these closures run on the main thread.
                let web: &WKWebView = unsafe { &*pw.inner().cast() };
                unsafe { web.setCustomUserAgent(Some(&NSString::from_str(&ua))) };
            })
            .map_err(tauri_err)
    }

    fn can_ask(&self, project: &str) -> bool {
        let Some(window) = self.shown_in(project) else { return false };
        // SAFETY: ns_window is this window's live NSWindow, read on the main thread.
        self.on_main(move || window.ns_window().is_ok_and(|w| super::capture_macos::in_sight(unsafe { &*w.cast() }))).unwrap_or(false)
    }

    fn ask_device(&self, project: &str, q: Question, answered: Answered) {
        let Some(window) = self.shown_in(project) else { return answered(Choice::Deny) };
        // if the main thread never gets here the question runs out by itself
        let _ = self.on_main(move || {
            let Ok(ns) = window.ns_window() else { return answered(Choice::Deny) };
            // SAFETY: as in `can_ask`.
            let ns: &objc2_app_kit::NSWindow = unsafe { &*ns.cast() };
            super::capture_macos::ask(ns, q.id, &q.title(), &q.detail(), q.wait, move |consent| answered(match consent {
                Consent::No => Choice::Deny,
                Consent::Once => Choice::Once,
                Consent::Site => Choice::Site,
            }));
        });
    }

    fn capture_answer(&self, id: u64, yes: Option<Confirm>) {
        let _ = self.app.run_on_main_thread(move || super::capture_macos::answer(id, yes));
    }

    fn capture_stop(&self, project: &str, page: &str) -> BrowserResult<()> {
        self.webview(project, page)?.with_webview(|pw| {
            // SAFETY: as in `sample`; these closures run on the main thread.
            super::capture_macos::stop(unsafe { &*pw.inner().cast() });
        }).map_err(tauri_err)
    }

    fn clear_storage(&self, project: &str) -> BrowserResult<()> {
        let (tx, rx) = channel();
        let id = store_id(project);
        let run = move || {
            let Some(mtm) = MainThreadMarker::new() else { return };
            let store = unsafe { WKWebsiteDataStore::dataStoreForIdentifier(&NSUUID::from_bytes(id), mtm) };
            let types = unsafe { WKWebsiteDataStore::allWebsiteDataTypes(mtm) };
            let done = RcBlock::new(move || {
                let _ = tx.send(());
            });
            unsafe { store.removeDataOfTypes_modifiedSince_completionHandler(&types, &NSDate::distantPast(), &done) };
        };
        self.app.run_on_main_thread(run).map_err(|e| BrowserError::new("timeout", e.to_string()))?;
        rx.recv_timeout(Duration::from_secs(30)).map_err(|_| BrowserError::new("timeout", "clearing site data did not finish in time"))
    }
}

/// NSImage -> TIFF -> bitmap rep -> PNG bytes.
pub(super) fn png_of(img: &NSImage) -> Option<Vec<u8>> {
    let tiff = img.TIFFRepresentation()?;
    let rep = NSBitmapImageRep::imageRepWithData(&tiff)?;
    let props = NSDictionary::new();
    let png: Retained<_> = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &props) }?;
    Some(png.to_vec())
}

/// Debug builds only: where AppKit really placed a webview, in window coordinates (origin bottom-left).
#[cfg(debug_assertions)]
pub fn frame_in_window(wv: &Webview) -> String {
    let (tx, rx) = channel();
    let _ = wv.with_webview(move |pw| {
        // SAFETY: as in `sample`; these closures run on the main thread.
        let web: &WKWebView = unsafe { &*pw.inner().cast() };
        let f = web.convertRect_toView(web.bounds(), None);
        let content_h = web.window().and_then(|w| content_height(&w)).unwrap_or(-1.0);
        let layout_h = web.window().map(|w| w.contentLayoutRect().size.height).unwrap_or(-1.0);
        let inset_top = web.safeAreaInsets().top;
        let view: &objc2_app_kit::NSView = web;
        let stack = match unsafe { view.superview() } {
            Some(parent) => {
                let subs = parent.subviews();
                let at = subs.iter().position(|v| std::ptr::eq(&*v as *const objc2_app_kit::NSView, view as *const objc2_app_kit::NSView));
                format!("index={:?} of {} (last is on top) parent_hidden={}", at, subs.len(), parent.isHidden())
            }
            None => "no superview".into(),
        };
        let _ = tx.send(format!("x={} y={} w={} h={} content_h={} layout_h={} safe_top={} hidden={} alpha={} {stack}", f.origin.x, f.origin.y, f.size.width, f.size.height, content_h, layout_h, inset_top, view.isHidden(), view.alphaValue()));
    });
    rx.recv_timeout(Duration::from_secs(2)).unwrap_or_else(|_| "no frame".into())
}

#[cfg(test)]
mod title_inset_tests {
    use super::*;

    #[test]
    fn a_window_that_is_gone_has_no_inset() {
        assert_eq!(inset_of(None), 0.0);
    }

    #[test]
    fn a_closed_window_has_no_inset() {
        assert_eq!(inset_of(Some(TitleGeometry { open: false, content_h: Some(820.0), layout_h: 792.0, transparent_title: false })), 0.0);
    }

    #[test]
    fn an_open_window_insets_by_its_title_bar() {
        assert_eq!(inset_of(Some(TitleGeometry { open: true, content_h: Some(820.0), layout_h: 792.0, transparent_title: false })), 28.0);
    }

    #[test]
    fn a_missing_content_view_or_a_taller_layout_rect_never_goes_negative() {
        assert_eq!(inset_of(Some(TitleGeometry { open: true, content_h: None, layout_h: 792.0, transparent_title: false })), 0.0);
        assert_eq!(inset_of(Some(TitleGeometry { open: true, content_h: Some(700.0), layout_h: 792.0, transparent_title: false })), 0.0);
    }

    #[test]
    fn an_overlay_title_bar_has_no_inset_because_the_dom_starts_at_the_top() {
        assert_eq!(inset_of(Some(TitleGeometry { open: true, content_h: Some(820.0), layout_h: 792.0, transparent_title: true })), 0.0);
    }
}

#[cfg(test)]
mod zoom_hook_tests {
    use super::*;

    fn step(u: &str) -> Option<i8> {
        zoom_step(&tauri::Url::parse(u).expect("url"))
    }

    /// #14598: the key hook's three reports, and nothing else is mistaken for one.
    #[test]
    fn the_page_key_hook_reports_in_out_and_reset() {
        assert_eq!((step("https://trantor-zoom.invalid/in"), step("https://trantor-zoom.invalid/out"), step("https://trantor-zoom.invalid/reset")), (Some(1), Some(-1), Some(0)));
        assert_eq!(step("https://trantor-zoom.invalid/other"), None);
        assert_eq!(step("https://example.com/in"), None);
        assert!(ZOOM_HOOK.contains(ZOOM_HOST) && ZOOM_HOOK.contains("window.top!==window"));
    }
}

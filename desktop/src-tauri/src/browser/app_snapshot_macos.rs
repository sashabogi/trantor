use super::app_snapshot_plan::{self as plan, AppShot, Candidate, Frame, LayerState, Settled, LAYER_DEADLINE};
use super::types::{BrowserError, BrowserResult};
use block2::RcBlock;
use objc2::{msg_send, AnyThread, ClassType, MainThreadMarker};
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_app_kit::NSImage;
use objc2_core_foundation::{CGPoint, CGRect};
use objc2_foundation::NSError;
use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::time::Duration;
use tauri::{AppHandle, Window, Wry};

/// After the layer deadline, how long the main thread gets to composite what arrived.
const COMPOSITE_GRACE: Duration = Duration::from_secs(5);

type Outcome = Result<AppShot, String>;

struct Found {
    web: Retained<WKWebView>,
    rect: CGRect,
    candidate: Candidate,
}

struct Layer {
    web: Retained<WKWebView>,
    rect: CGRect,
    label: String,
    state: LayerState,
    image: Option<Retained<NSImage>>,
}

// Only called on the main thread; retaining each webview keeps it alive during asynchronous snapshots.
unsafe fn walk(view: &AnyObject, root: &AnyObject, alpha: f64, output: &mut Vec<Found>) {
    let own: f64 = unsafe { msg_send![view, alphaValue] };
    let alpha = alpha * own;
    let is_web: bool = unsafe { msg_send![view, isKindOfClass: WKWebView::class()] };
    if is_web {
        let hidden: bool = unsafe { msg_send![view, isHiddenOrHasHiddenAncestor] };
        let window: *mut AnyObject = unsafe { msg_send![view, window] };
        let bounds: CGRect = unsafe { msg_send![view, bounds] };
        let rect: CGRect = unsafe { msg_send![view, convertRect: bounds, toView: root] };
        let web = unsafe { Retained::retain((view as *const AnyObject).cast_mut().cast::<WKWebView>()) };
        if let Some(web) = web {
            let frame = Frame::new(rect.origin.x, rect.origin.y, rect.size.width, rect.size.height);
            output.push(Found { web, rect, candidate: Candidate { frame, hidden, alpha, in_window: !window.is_null() } });
        }
        return;
    }
    let children: *mut AnyObject = unsafe { msg_send![view, subviews] };
    let count: usize = unsafe { msg_send![children, count] };
    for i in 0..count {
        let child: *mut AnyObject = unsafe { msg_send![children, objectAtIndex: i] };
        if let Some(child) = unsafe { child.as_ref() } {
            unsafe { walk(child, root, alpha, output) };
        }
    }
}

fn label_of(web: &WKWebView, rect: &CGRect) -> String {
    let url = unsafe { web.URL() }.and_then(|u| u.absoluteString()).map(|s| s.to_string()).unwrap_or_else(|| "about:blank".into());
    format!("{url} at {:.0},{:.0} {:.0}x{:.0}", rect.origin.x, rect.origin.y, rect.size.width, rect.size.height)
}

/// One capture's state, owned by the main thread. Each capture has its own id, channel and
/// layers, so a capture that timed out cannot touch a later one.
struct Capture {
    layers: Vec<Layer>,
    main: usize,
    bounds: CGRect,
    flipped: bool,
    finished: bool,
    tx: Sender<Outcome>,
}

thread_local! {
    // main thread only: the captures still waiting on webviews, so the deadline can finish them
    static PENDING: RefCell<HashMap<u64, Rc<RefCell<Capture>>>> = RefCell::new(HashMap::new());
}

fn forget(id: u64) -> Option<Rc<RefCell<Capture>>> {
    PENDING.with(|m| m.try_borrow_mut().ok().and_then(|mut m| m.remove(&id)))
}

impl Capture {
    fn record(&mut self, index: usize, image: *mut NSImage, error: *mut NSError) {
        if self.finished { return; }
        let Some(layer) = self.layers.get_mut(index) else { return };
        match unsafe { Retained::retain(image) } {
            Some(image) => {
                layer.image = Some(image);
                layer.state = LayerState::Done;
            }
            None => {
                let why = unsafe { error.as_ref() }.map(|e| e.localizedDescription().to_string()).unwrap_or_else(|| "no image returned".into());
                layer.state = LayerState::Failed(why);
            }
        }
        let states: Vec<LayerState> = self.layers.iter().map(|l| l.state.clone()).collect();
        if plan::all_answered(&states) { self.finish(); }
    }

    /// Composites what arrived (all of it, or whatever beat the deadline) and answers once.
    fn finish(&mut self) {
        if self.finished { return; }
        self.finished = true;
        let states: Vec<LayerState> = self.layers.iter().map(|l| l.state.clone()).collect();
        let labels: Vec<String> = self.layers.iter().map(|l| l.label.clone()).collect();
        let outcome = match plan::settle(&states, &labels, self.main) {
            Settled::Fail(why) => Err(why),
            Settled::Composite { draw, skipped, warning } => self.composite(&draw).map(|png| AppShot { png, skipped, warning }),
        };
        let _ = self.tx.send(outcome);
    }

    fn composite(&self, draw: &[usize]) -> Result<Vec<u8>, String> {
        MainThreadMarker::new().ok_or("snapshot completion was not on the main thread")?;
        let canvas = NSImage::initWithSize(NSImage::alloc(), self.bounds.size);
        unsafe { let _: () = msg_send![&*canvas, lockFocus]; }
        for layer in draw.iter().filter_map(|&i| self.layers.get(i)) {
            let Some(image) = layer.image.as_ref() else { continue };
            let mut rect = layer.rect;
            rect.origin.x -= self.bounds.origin.x;
            rect.origin.y -= self.bounds.origin.y;
            if self.flipped { rect.origin.y = self.bounds.size.height - rect.origin.y - rect.size.height; }
            let source = CGRect::new(CGPoint::new(0.0, 0.0), image.size());
            unsafe {
                let _: () = msg_send![&**image, drawInRect: rect, fromRect: source, operation: 2usize, fraction: 1.0f64];
            }
        }
        unsafe { let _: () = msg_send![&*canvas, unlockFocus]; }
        super::backend_macos::png_of(&canvas).ok_or_else(|| "could not encode app snapshot".into())
    }
}

/// Runs on the main thread: finds the visible webviews and asks each for a snapshot.
fn start(handle: &AppHandle<Wry>, label: &str, id: u64, tx: Sender<Outcome>) -> Result<(), String> {
    let mtm = MainThreadMarker::new().ok_or("snapshot must start on the main thread")?;
    // #14597: looked up again on the main thread and held for the whole walk, so a window
    // closed after this was queued is reported, not read after it was freed
    let native = super::backend_macos::live_ns_window(handle, label).ok_or("window is not open")?;
    let root: *mut AnyObject = unsafe { msg_send![&*native, contentView] };
    let root = unsafe { root.as_ref() }.ok_or("window has no content view")?;
    let bounds: CGRect = unsafe { msg_send![root, bounds] };
    let flipped: bool = unsafe { msg_send![root, isFlipped] };
    let mut found = Vec::new();
    unsafe { walk(root, root, 1.0, &mut found) };
    let content = Frame::new(bounds.origin.x, bounds.origin.y, bounds.size.width, bounds.size.height);
    let candidates: Vec<Candidate> = found.iter().map(|f| f.candidate).collect();
    let (keep, main) = plan::select(&candidates, &content);
    let main_found = main.ok_or("window has no visible webviews")?;
    let mut main = 0;
    let mut layers = Vec::with_capacity(keep.len());
    for (i, f) in found.into_iter().enumerate() {
        if !keep.contains(&i) { continue; }
        if i == main_found { main = layers.len(); }
        let label = label_of(&f.web, &f.rect);
        layers.push(Layer { web: f.web, rect: f.rect, label, state: LayerState::Pending, image: None });
    }
    let webs: Vec<Retained<WKWebView>> = layers.iter().map(|l| l.web.clone()).collect();
    let capture = Rc::new(RefCell::new(Capture { layers, main, bounds, flipped, finished: false, tx }));
    PENDING.with(|m| m.try_borrow_mut().map(|mut m| { m.insert(id, capture.clone()); }))
        .map_err(|_| "snapshot registry busy".to_string())?;
    // #14604: the default (afterScreenUpdates = YES) waits for the next paint, which an occluded or
    // background window never makes, so every capture after the first timed out; take what is on screen.
    let config = unsafe { WKSnapshotConfiguration::new(mtm) };
    unsafe { config.setAfterScreenUpdates(false) };
    for (index, web) in webs.iter().enumerate() {
        let state = capture.clone();
        // WebKit calls this from native code: a panic here would abort the app (build doctrine 8).
        let completion = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let done = match state.try_borrow_mut() {
                    Ok(mut capture) => { capture.record(index, image, error); capture.finished }
                    Err(_) => { eprintln!("app snapshot: completion re-entered, ignored"); false }
                };
                if done { forget(id); }
            }));
            if outcome.is_err() { eprintln!("app snapshot: completion panicked"); }
        });
        unsafe { web.takeSnapshotWithConfiguration_completionHandler(Some(&config), &completion) };
    }
    Ok(())
}

/// Runs on the main thread once the layer deadline passed: composites whatever arrived.
fn expire(id: u64) {
    let Some(capture) = forget(id) else { return };
    match capture.try_borrow_mut() {
        Ok(mut capture) => capture.finish(),
        Err(_) => eprintln!("app snapshot: capture busy at its deadline"),
    };
}

pub fn snapshot(app: &AppHandle<Wry>, window: Window<Wry>) -> BrowserResult<AppShot> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = channel();
    let (handle, label) = (app.clone(), window.label().to_string());
    let failed = |e: tauri::Error| BrowserError::new("snapshot_failed", e.to_string());
    app.run_on_main_thread(move || {
        if let Err(e) = start(&handle, &label, id, tx.clone()) {
            forget(id);
            let _ = tx.send(Err(e));
        }
    }).map_err(failed)?;
    // no lock is held here: the main thread owns the capture, this thread only waits on the channel
    let outcome = match rx.recv_timeout(LAYER_DEADLINE) {
        Ok(outcome) => outcome,
        Err(RecvTimeoutError::Disconnected) => Err("app snapshot was dropped".into()),
        Err(RecvTimeoutError::Timeout) => {
            app.run_on_main_thread(move || expire(id)).map_err(failed)?;
            rx.recv_timeout(COMPOSITE_GRACE)
                .map_err(|_| BrowserError::new("timeout", "app snapshot did not finish in time: the main thread did not answer"))?
        }
    };
    outcome.map_err(|e| BrowserError::new("snapshot_failed", e))
}

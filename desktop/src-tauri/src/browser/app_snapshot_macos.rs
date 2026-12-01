use super::types::{BrowserError, BrowserResult};
use block2::RcBlock;
use objc2::{msg_send, AnyThread, ClassType, MainThreadMarker};
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_app_kit::NSImage;
use objc2_core_foundation::{CGPoint, CGRect};
use objc2_foundation::NSError;
use objc2_web_kit::WKWebView;
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::mpsc::{channel, Sender};
use std::time::Duration;
use tauri::{AppHandle, Window, Wry};

struct Layer {
    web: Retained<WKWebView>,
    rect: CGRect,
    image: Option<Retained<NSImage>>,
}

// Only called on the main thread; retaining each webview keeps it alive during asynchronous snapshots.
unsafe fn layers(view: &AnyObject, root: &AnyObject, output: &mut Vec<Layer>) {
    let hidden: bool = unsafe { msg_send![view, isHiddenOrHasHiddenAncestor] };
    if hidden { return; }
    let is_web: bool = unsafe { msg_send![view, isKindOfClass: WKWebView::class()] };
    if is_web {
        let bounds: CGRect = unsafe { msg_send![view, bounds] };
        let rect: CGRect = unsafe { msg_send![view, convertRect: bounds, toView: root] };
        if rect.size.width > 0.0 && rect.size.height > 0.0 {
            let web = unsafe { Retained::retain((view as *const AnyObject).cast_mut().cast::<WKWebView>()) };
            if let Some(web) = web { output.push(Layer { web, rect, image: None }); }
        }
        return;
    }
    let children: *mut AnyObject = unsafe { msg_send![view, subviews] };
    let count: usize = unsafe { msg_send![children, count] };
    for i in 0..count {
        let child: *mut AnyObject = unsafe { msg_send![children, objectAtIndex: i] };
        unsafe { layers(&*child, root, output) };
    }
}

struct Capture {
    layers: Vec<Layer>,
    bounds: CGRect,
    flipped: bool,
    remaining: usize,
    finished: bool,
    tx: Sender<Result<Vec<u8>, String>>,
}

impl Capture {
    fn complete(&mut self, index: usize, image: *mut NSImage, error: *mut NSError) {
        if self.finished { return; }
        let Some(image) = (unsafe { Retained::retain(image) }) else {
            self.finished = true;
            let why = unsafe { error.as_ref() }.map(|e| e.localizedDescription().to_string()).unwrap_or_else(|| "no image returned".into());
            let _ = self.tx.send(Err(format!("webview snapshot failed: {why}")));
            return;
        };
        self.layers[index].image = Some(image);
        self.remaining -= 1;
        if self.remaining != 0 { return; }
        self.finished = true;
        let Some(_mtm) = MainThreadMarker::new() else {
            let _ = self.tx.send(Err("snapshot completion was not on the main thread".into()));
            return;
        };
        let canvas = NSImage::initWithSize(NSImage::alloc(), self.bounds.size);
        unsafe { let _: () = msg_send![&*canvas, lockFocus]; }
        for layer in &self.layers {
            let mut rect = layer.rect;
            rect.origin.x -= self.bounds.origin.x;
            rect.origin.y -= self.bounds.origin.y;
            if self.flipped { rect.origin.y = self.bounds.size.height - rect.origin.y - rect.size.height; }
            let Some(image) = layer.image.as_ref() else {
                unsafe { let _: () = msg_send![&*canvas, unlockFocus]; }
                let _ = self.tx.send(Err("a webview snapshot was missing".into()));
                return;
            };
            let source = CGRect::new(CGPoint::new(0.0, 0.0), image.size());
            unsafe {
                let _: () = msg_send![&**image, drawInRect: rect, fromRect: source, operation: 2usize, fraction: 1.0f64];
            }
        }
        unsafe { let _: () = msg_send![&*canvas, unlockFocus]; }
        let png = super::backend_macos::png_of(&canvas).ok_or_else(|| "could not encode app snapshot".into());
        let _ = self.tx.send(png);
    }
}

pub fn snapshot(app: &AppHandle<Wry>, window: Window<Wry>) -> BrowserResult<Vec<u8>> {
    let (tx, rx) = channel();
    let (handle, label) = (app.clone(), window.label().to_string());
    app.run_on_main_thread(move || {
        let start = || -> Result<(), String> {
            // #14597: looked up again on the main thread and held for the whole walk, so a window
            // closed after this was queued is reported, not read after it was freed
            let native = super::backend_macos::live_ns_window(&handle, &label).ok_or("window is not open")?;
            let root: *mut AnyObject = unsafe { msg_send![&*native, contentView] };
            let root = unsafe { root.as_ref() }.ok_or("window has no content view")?;
            let bounds: CGRect = unsafe { msg_send![root, bounds] };
            let flipped: bool = unsafe { msg_send![root, isFlipped] };
            let mut found = Vec::new();
            unsafe { layers(root, root, &mut found) };
            if found.is_empty() { return Err("window has no visible webviews".into()); }
            let remaining = found.len();
            let capture = Rc::new(RefCell::new(Capture { layers: found, bounds, flipped, remaining, finished: false, tx: tx.clone() }));
            for index in 0..remaining {
                let web = capture.borrow().layers[index].web.clone();
                let state = capture.clone();
                // WebKit calls this from native code: a panic here would abort the app (build doctrine 8).
                let completion = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
                    let state = state.clone();
                    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match state.try_borrow_mut() {
                        Ok(mut capture) => capture.complete(index, image, error),
                        Err(_) => eprintln!("app snapshot: completion re-entered, ignored"),
                    }));
                    if outcome.is_err() { eprintln!("app snapshot: completion panicked"); }
                });
                unsafe { web.takeSnapshotWithConfiguration_completionHandler(None, &completion) };
            }
            Ok(())
        };
        if let Err(e) = start() { let _ = tx.send(Err(e)); }
    }).map_err(|e| BrowserError::new("snapshot_failed", e.to_string()))?;
    rx.recv_timeout(Duration::from_secs(15))
        .map_err(|_| BrowserError::new("timeout", "app snapshot did not finish in time"))?
        .map_err(|e| BrowserError::new("snapshot_failed", e))
}

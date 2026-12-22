//! Add the optional WebKit failure callbacks missing from pinned wry 0.55.1.
//! Existing delegate methods (policy, downloads, commit and finish) are never replaced.
use super::backend_macos::Route;
use super::capture_macos::{Origin, Signal};
use super::types::{lock, BackendEvent, CaptureRequest, Devices, NavigationFailure, WebOrigin};
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::MainThreadMarker;
use objc2_app_kit::{NSEvent, NSEventMask, NSEventType, NSView};
use objc2_foundation::{NSError, NSString};
use objc2_web_kit::WKWebView;
use std::collections::HashMap;
use std::ptr::NonNull;
use std::sync::{Mutex, OnceLock};

struct Watching {
    route: Route,
    navigation: usize,
}
static WATCHING: OnceLock<Mutex<HashMap<usize, Watching>>> = OnceLock::new();
fn watching() -> &'static Mutex<HashMap<usize, Watching>> { WATCHING.get_or_init(Default::default) }

// SAFETY: these signatures and encodings match WKNavigationDelegate's optional methods.
// WebKit invokes them on the main thread with live Objective-C objects; navigation may be nil.
unsafe extern "C-unwind" fn started(_: &AnyObject, _: Sel, web: &WKWebView, navigation: *mut AnyObject) {
    let route = {
        let mut entries = lock(watching());
        let Some(entry) = entries.get_mut(&(web as *const WKWebView as usize)) else { return };
        entry.navigation = navigation as usize;
        entry.route.clone()
    };
    // At provisional start WKWebView.URL may still name the previous page.
    route.send(BackendEvent::LoadStarted(String::new()));
}

unsafe extern "C-unwind" fn failed(_: &AnyObject, _: Sel, web: &WKWebView, navigation: *mut AnyObject, error: &NSError) {
    if error.domain().to_string() == "NSURLErrorDomain" && error.code() == -999 { return; }
    let route = {
        let entries = lock(watching());
        let Some(entry) = entries.get(&(web as *const WKWebView as usize)) else { return };
        if entry.navigation != 0 && entry.navigation != navigation as usize { return; }
        entry.route.clone()
    };
    let info = error.userInfo();
    let url = info.objectForKey(&NSString::from_str("NSErrorFailingURLStringKey"))
        .and_then(|value| value.downcast_ref::<NSString>().map(ToString::to_string));
    // The failing URL is carried by NSError, not the last successful WKWebView.URL.
    let url = url.unwrap_or_default();
    if url.contains(super::capture_macos::START_HOST) { return; }
    // -1004 is NSURLErrorCannotConnectToHost: on this Mac that means no server holds the port.
    let stopped = error.domain().to_string() == "NSURLErrorDomain" && error.code() == -1004 && crate::preview_probe::local_url(&url);
    let host = tauri::Url::parse(&url).ok().and_then(|u| u.host_str().map(|h| u.port().map_or(h.to_string(), |p| format!("{h}:{p}"))));
    let reason = match host.filter(|_| stopped) {
        Some(host) => format!("No server is running at {host}."),
        None => error.localizedDescription().to_string(),
    };
    route.send(BackendEvent::LoadFailed(NavigationFailure { url, reason, stopped }));
}

/// False when the page's microphone and camera requests would not come to us (#17761).
pub(super) fn install(web: &WKWebView, route: Route) -> bool {
    // SAFETY: with_webview runs on the main thread. Adding optional methods preserves wry's
    // existing delegate and its retained lifetime. class_addMethod never overwrites a method.
    unsafe {
        let Some(delegate) = web.navigationDelegate() else { return false };
        let object: &AnyObject = (*delegate).as_ref();
        let class = object.class() as *const AnyClass as *mut AnyClass;
        let start: unsafe extern "C-unwind" fn(&AnyObject, Sel, &WKWebView, *mut AnyObject) = started;
        let failure: unsafe extern "C-unwind" fn(&AnyObject, Sel, &WKWebView, *mut AnyObject, &NSError) = failed;
        let start_imp: Imp = std::mem::transmute(start);
        let failure_imp: Imp = std::mem::transmute(failure);
        objc2::ffi::class_addMethod(class, objc2::sel!(webView:didStartProvisionalNavigation:), start_imp, c"v@:@@".as_ptr());
        objc2::ffi::class_addMethod(class, objc2::sel!(webView:didFailProvisionalNavigation:withError:), failure_imp, c"v@:@@@".as_ptr());
        objc2::ffi::class_addMethod(class, objc2::sel!(webView:didFailNavigation:withError:), failure_imp, c"v@:@@@".as_ptr());
        let asks = route.clone();
        if !super::capture_macos::watch(web, move |signal| asks.send(capture_event(signal))) { return false; }
        lock(watching()).insert(web as *const WKWebView as usize, Watching { route, navigation: 0 });
        // WebKit caches optional delegate capabilities when the delegate is assigned.
        web.setNavigationDelegate(None);
        web.setNavigationDelegate(Some(&delegate));
    }
    true
}

/// #17675: reports a person's clicks, keys and scrolling in a page as they happen. AppKit only shows
/// these for real input, so an agent's scripted click never counts.
pub(super) fn watch_people() {
    let seen = block2::RcBlock::new(|event: NonNull<NSEvent>| -> *mut NSEvent {
        // SAFETY: AppKit passes a live event on the main thread for the length of this call.
        if let Some(route) = page_under(unsafe { event.as_ref() }) { route.send(BackendEvent::PersonUsed); }
        event.as_ptr()
    });
    let mask = NSEventMask::LeftMouseDown | NSEventMask::RightMouseDown | NSEventMask::KeyDown | NSEventMask::ScrollWheel;
    // SAFETY: the block returns the event it was given. The monitor lives as long as the app.
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &seen) };
    std::mem::forget(monitor);
}

/// The page an event is for: the focused view for a key, else the view under the pointer.
fn page_under(event: &NSEvent) -> Option<Route> {
    let window = event.window(MainThreadMarker::new()?)?;
    let mut view = if event.r#type() == NSEventType::KeyDown {
        window.firstResponder()?.downcast::<NSView>().ok()?
    } else {
        let content = window.contentView()?;
        // SAFETY: hitTest wants a point in the superview's coordinates.
        let frame = unsafe { content.superview() }?;
        content.hitTest(frame.convertPoint_fromView(event.locationInWindow(), None))?
    };
    loop {
        if let Some(entry) = lock(watching()).get(&(Retained::as_ptr(&view) as usize)) { return Some(entry.route.clone()); }
        // SAFETY: walking up a live view tree on the main thread.
        view = unsafe { view.superview() }?;
    }
}

fn capture_event(signal: Signal) -> BackendEvent {
    let origin = |o: Origin| WebOrigin { scheme: o.scheme, host: o.host, port: o.port };
    match signal {
        Signal::Requested { id, microphone, camera, top, frame } =>
            BackendEvent::CaptureRequested(CaptureRequest { id, devices: Devices { microphone, camera }, top: origin(top), frame: origin(frame) }),
        Signal::SystemRefused { microphone, camera } => BackendEvent::CaptureSystemRefused(Devices { microphone, camera }),
    }
}

pub(super) fn remove(web: &WKWebView) {
    super::capture_macos::unwatch(web);
    lock(watching()).remove(&(web as *const WKWebView as usize));
}

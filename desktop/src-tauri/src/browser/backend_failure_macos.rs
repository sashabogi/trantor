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
use std::time::Instant;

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
/// these for real input, so an agent's scripted click never counts, and events another process made up
/// are left out (#17761). Presses in the app's own UI are kept per window for `last_press`.
pub(super) fn watch_people() {
    let seen = block2::RcBlock::new(|event: NonNull<NSEvent>| -> *mut NSEvent {
        // SAFETY: AppKit passes a live event on the main thread for the length of this call.
        let input = unsafe { event.as_ref() };
        if from_hardware(input) {
            match under(input) {
                Some(Under::Page(route)) => route.send(BackendEvent::PersonUsed),
                Some(Under::Ui(window)) if presses(input) => { lock(ui_presses()).insert(window, happened(input)); }
                _ => {}
            }
        }
        event.as_ptr()
    });
    let mask = NSEventMask::LeftMouseDown | NSEventMask::RightMouseDown | NSEventMask::KeyDown | NSEventMask::ScrollWheel;
    // SAFETY: the block returns the event it was given. The monitor lives as long as the app.
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &seen) };
    std::mem::forget(monitor);
}

fn ui_presses() -> &'static Mutex<HashMap<usize, Instant>> {
    static PRESSES: OnceLock<Mutex<HashMap<usize, Instant>>> = OnceLock::new();
    PRESSES.get_or_init(Default::default)
}

/// When a person last pressed something in the app's own UI in this NSWindow.
pub(super) fn last_press(window: usize) -> Option<Instant> { lock(ui_presses()).get(&window).copied() }

#[link(name = "CoreGraphics", kind = "framework")]
extern "C-unwind" {
    fn CGEventGetIntegerValueField(event: *const CGEventRef, field: u32) -> i64;
}
#[repr(C)]
struct CGEventRef { _opaque: [u8; 0] }
// SAFETY: CGEventRef is a pointer to this opaque struct.
unsafe impl objc2::RefEncode for CGEventRef {
    const ENCODING_REF: objc2::Encoding = objc2::Encoding::Pointer(&objc2::Encoding::Struct("__CGEvent", &[]));
}

/// kCGEventSourceUnixProcessID (41) is 0 for the keyboard and mouse, else the process that posted it.
fn from_hardware(event: &NSEvent) -> bool {
    // SAFETY: a live event on the main thread; the CGEvent belongs to it.
    unsafe {
        let raw: *const CGEventRef = objc2::msg_send![event, CGEvent];
        !raw.is_null() && CGEventGetIntegerValueField(raw, 41) == 0
    }
}

/// What can press a button: the mouse, Return, Enter or Space, not a key held down.
fn presses(event: &NSEvent) -> bool {
    match event.r#type() {
        NSEventType::LeftMouseDown => true,
        NSEventType::KeyDown => !event.isARepeat() && matches!(event.keyCode(), 36 | 49 | 76),
        _ => false,
    }
}

/// The moment of the press itself: it may have waited in the queue while a question was drawn.
fn happened(event: &NSEvent) -> Instant {
    let age = objc2_foundation::NSProcessInfo::processInfo().systemUptime() - event.timestamp();
    Instant::now().checked_sub(std::time::Duration::from_secs_f64(age.clamp(0.0, 3600.0))).unwrap_or_else(Instant::now)
}

enum Under { Page(Route), Ui(usize) }

/// What an event is for: the focused view for a key, else the view under the pointer.
fn under(event: &NSEvent) -> Option<Under> {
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
        if let Some(entry) = lock(watching()).get(&(Retained::as_ptr(&view) as usize)) { return Some(Under::Page(entry.route.clone())); }
        if view.downcast_ref::<WKWebView>().is_some() { return Some(Under::Ui(Retained::as_ptr(&window) as usize)); }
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

#[cfg(test)]
mod press_tests {
    use super::*;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C-unwind" {
        fn CGEventCreateKeyboardEvent(source: *const std::ffi::c_void, key: u16, down: bool) -> *mut CGEventRef;
        fn CGEventSetIntegerValueField(event: *mut CGEventRef, field: u32, value: i64);
        fn CFRelease(object: *const CGEventRef);
    }

    fn key(code: u16, sender: i64, repeat: i64) -> Retained<NSEvent> {
        // SAFETY: a fresh event that is never posted; NSEvent keeps its own reference.
        unsafe {
            let raw = CGEventCreateKeyboardEvent(std::ptr::null(), code, true);
            CGEventSetIntegerValueField(raw, 41, sender);
            CGEventSetIntegerValueField(raw, 8, repeat);
            let event: Option<Retained<NSEvent>> = objc2::msg_send![objc2::class!(NSEvent), eventWithCGEvent: raw.cast_const()];
            CFRelease(raw);
            event.expect("event")
        }
    }

    /// #17761: a click tool run by an agent posts events too, and they carry its process.
    #[test]
    fn only_the_keyboard_and_mouse_count_as_a_person() {
        assert!(from_hardware(&key(36, 0, 0)));
        assert!(!from_hardware(&key(36, 4242, 0)));
        assert!(presses(&key(36, 0, 0)) && presses(&key(49, 0, 0)));
        assert!(!presses(&key(0, 0, 0)) && !presses(&key(36, 0, 1)), "typing and a key held down press nothing");
    }
}

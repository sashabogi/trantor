//! #17761: who may use the microphone and camera. Pinned wry 0.55.1 answers Grant to every page, so
//! its delegate method is replaced: a page Trantor watches is put to the core, any other webview
//! (the app's own UI, the pop-out toolbar) is refused. Everything here runs on the main thread.
use block2::{Block, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, NSObject, NSObjectProtocol, ProtocolObject, Sel};
use objc2::{define_class, msg_send, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{NSAlert, NSApplication, NSButton, NSModalResponse, NSModalResponseAbort, NSWindow, NSWindowOcclusionState};
use objc2_foundation::NSString;
use objc2_web_kit::{
    WKFrameInfo, WKMediaCaptureState, WKMediaCaptureType, WKPermissionDecision, WKScriptMessage, WKScriptMessageHandler, WKSecurityOrigin,
    WKUserContentController, WKWebView,
};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::time::Duration;

/// An origin as WebKit gives it: port 0 is the scheme's default.
#[derive(Debug, Clone, PartialEq)]
pub struct Origin {
    pub scheme: String,
    pub host: String,
    pub port: u16,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Signal {
    /// WebKit waits until `answer` is called with this id.
    Requested { id: u64, microphone: bool, camera: bool, top: Origin, frame: Origin },
    /// macOS keeps Trantor from the device, so WebKit refused without asking us.
    SystemRefused { microphone: bool, camera: bool },
}

type Listener = Rc<dyn Fn(Signal)>;
type Reply = RcBlock<dyn Fn(WKPermissionDecision)>;

thread_local! {
    static PAGES: RefCell<HashMap<usize, Listener>> = RefCell::default();
    static HELD: RefCell<HashMap<u64, (usize, Reply)>> = RefCell::default();
    static SHEETS: RefCell<HashMap<u64, Retained<NSAlert>>> = RefCell::default();
    static NEXT: Cell<u64> = const { Cell::new(1) };
}

/// A page is built on this address, which every navigation check refuses: nothing loads, and nothing
/// lands in its history, until its own delegate was checked.
pub const START_HOST: &str = "trantor-start.invalid";

const CHANNEL: &str = "trantorCapture";

/// WebKit never calls the delegate when macOS denied the app, so the page's own refusal is the only
/// sign. A page can fake the message, but it only counts while macOS really denies Trantor.
pub const REFUSAL_HOOK: &str = "(function(){try{var m=window.MediaDevices&&MediaDevices.prototype,g=m&&m.getUserMedia;if(!g)return;m.getUserMedia=function(c){var p=g.apply(this,arguments);p.catch(function(e){if(e&&e.name==='NotAllowedError'){try{window.webkit.messageHandlers.trantorCapture.postMessage((c&&c.audio?'a':'')+(c&&c.video?'v':''))}catch(x){}}});return p};}catch(e){}})();";

fn key(web: &WKWebView) -> usize {
    web as *const WKWebView as usize
}

fn origin(o: &WKSecurityOrigin) -> Origin {
    // SAFETY: plain property reads on the main thread.
    let (scheme, host, port) = unsafe { (o.protocol(), o.host(), o.port()) };
    Origin { scheme: scheme.to_string(), host: host.to_string(), port: u16::try_from(port).unwrap_or(0) }
}

// SAFETY: the signature matches WKUIDelegate's method. WebKit calls it on the main thread with live
// objects; `top` is the page's own origin and the frame carries the asking frame's.
unsafe extern "C-unwind" fn requested(
    _: &AnyObject, _: Sel, web: &WKWebView, top: &WKSecurityOrigin, frame: &WKFrameInfo, kind: WKMediaCaptureType, reply: &Block<dyn Fn(WKPermissionDecision)>,
) {
    let Some(listener) = PAGES.with_borrow(|p| p.get(&key(web)).cloned()) else {
        reply.call((WKPermissionDecision::Deny,));
        return;
    };
    let both = kind == WKMediaCaptureType::CameraAndMicrophone;
    let (microphone, camera) = (both || kind == WKMediaCaptureType::Microphone, both || kind == WKMediaCaptureType::Camera);
    let id = NEXT.replace(NEXT.get() + 1);
    HELD.with_borrow_mut(|h| h.insert(id, (key(web), reply.copy())));
    listener(Signal::Requested { id, microphone, camera, top: origin(top), frame: origin(&frame.securityOrigin()) });
}

fn ours() -> Imp {
    let ours: unsafe extern "C-unwind" fn(&AnyObject, Sel, &WKWebView, &WKSecurityOrigin, &WKFrameInfo, WKMediaCaptureType, &Block<dyn Fn(WKPermissionDecision)>) = requested;
    // SAFETY: Imp is the untyped form of a method's function pointer.
    unsafe { std::mem::transmute(ours) }
}

fn decides() -> Sel {
    objc2::sel!(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:)
}

/// Whether this webview's delegate really answers with our method. Read back from the runtime, so a
/// replacement that did not take, or another delegate, is noticed.
pub fn verified(web: &WKWebView) -> bool {
    // SAFETY: a main thread property read.
    let Some(delegate) = (unsafe { web.UIDelegate() }) else { return false };
    let object: &AnyObject = (*delegate).as_ref();
    object.class().instance_method(decides()).is_some_and(|m| m.implementation() as usize == ours() as usize)
}

/// Takes the decision away from wry for this webview's delegate class. False when that did not work,
/// and then the page may not load.
pub fn guard(web: &WKWebView) -> bool {
    // SAFETY: main thread; the replacement has the same signature and encoding as wry's method.
    unsafe {
        let Some(delegate) = web.UIDelegate() else { return false };
        let object: &AnyObject = (*delegate).as_ref();
        let class = object.class() as *const AnyClass as *mut AnyClass;
        objc2::ffi::class_replaceMethod(class, decides(), ours(), c"v@:@@@q@?".as_ptr());
    }
    verified(web)
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    struct RefusalHandler;

    unsafe impl NSObjectProtocol for RefusalHandler {}

    unsafe impl WKScriptMessageHandler for RefusalHandler {
        #[unsafe(method(userContentController:didReceiveScriptMessage:))]
        fn received(&self, _: &WKUserContentController, message: &WKScriptMessage) {
            // SAFETY: main thread, live message.
            let (web, body) = unsafe { (message.webView(), message.body()) };
            let (Some(web), Some(wanted)) = (web, body.downcast_ref::<NSString>().map(ToString::to_string)) else { return };
            let microphone = wanted.contains('a') && system_denied("soun");
            let camera = wanted.contains('v') && system_denied("vide");
            if !microphone && !camera { return; }
            if let Some(listener) = PAGES.with_borrow(|p| p.get(&key(&web)).cloned()) {
                listener(Signal::SystemRefused { microphone, camera });
            }
        }
    }
);

/// Reads macOS's answer for the app and never asks for one. Restricted (1) and denied (2) are both no.
fn system_denied(media: &str) -> bool {
    // WebKit loads AVFoundation before any page can be refused.
    let Some(device) = AnyClass::get(c"AVCaptureDevice") else { return false };
    let media = NSString::from_str(media);
    // SAFETY: a class method taking an AVMediaType string and returning an NSInteger.
    let status: isize = unsafe { msg_send![device, authorizationStatusForMediaType: &*media] };
    status == 1 || status == 2
}

/// False when the page is not guarded; it must not stay open then.
pub fn watch(web: &WKWebView, listener: impl Fn(Signal) + 'static) -> bool {
    if !guard(web) { return false; }
    PAGES.with_borrow_mut(|p| p.insert(key(web), Rc::new(listener)));
    let Some(mtm) = MainThreadMarker::new() else { return false };
    // SAFETY: main thread. A popup shares its opener's controller, and adding a name twice throws.
    unsafe {
        let controller = web.configuration().userContentController();
        let handler: Retained<RefusalHandler> = msg_send![RefusalHandler::alloc(mtm), init];
        let name = NSString::from_str(CHANNEL);
        controller.removeScriptMessageHandlerForName(&name);
        controller.addScriptMessageHandler_name(ProtocolObject::from_ref(&*handler), &name);
    }
    true
}

/// The page is going away: whatever it still waits for is refused.
pub fn unwatch(web: &WKWebView) {
    PAGES.with_borrow_mut(|p| p.remove(&key(web)));
    let left: Vec<u64> = HELD.with_borrow(|h| h.iter().filter(|(_, (w, _))| *w == key(web)).map(|(id, _)| *id).collect());
    for id in left { answer(id, None); }
}

/// WebKit throws if a request is dropped unanswered, so each id is answered once and then forgotten.
/// A yes is asked for again here, on the main thread, with nothing left between it and WebKit. Its
/// confirmation closes too, if it is still open.
pub fn answer(id: u64, yes: Option<Box<dyn FnOnce() -> bool + Send>>) {
    if let Some(alert) = SHEETS.with_borrow_mut(|s| s.remove(&id)) {
        let sheet = alert.window();
        match sheet.sheetParent() {
            Some(parent) => parent.endSheet_returnCode(&sheet, NSModalResponseAbort),
            None => sheet.orderOut(None),
        }
    }
    let Some((_, reply)) = HELD.with_borrow_mut(|h| h.remove(&id)) else { return };
    let allow = yes.is_some_and(|still| still());
    reply.call((if allow { WKPermissionDecision::Grant } else { WKPermissionDecision::Deny },));
}

/// Ends capture. Muting afterwards matters: WebKit remembers a grant for the document and would start
/// the next capture without asking, but it asks again for a muted page. Granting unmutes.
pub fn stop(web: &WKWebView) {
    // SAFETY: main thread, no completion needed.
    unsafe {
        for state in [WKMediaCaptureState::None, WKMediaCaptureState::Muted] {
            web.setMicrophoneCaptureState_completionHandler(state, None);
            web.setCameraCaptureState_completionHandler(state, None);
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Consent { No, Once, Site }

/// The one place a person can say yes: a sheet on the window that shows the page. Return and Escape
/// mean no. The Allow buttons have no key and stay off for `wait`. Not blocking.
pub fn ask(window: &NSWindow, id: u64, title: &str, detail: &str, wait: Duration, answered: impl FnOnce(Consent) + 'static) {
    let Some(mtm) = MainThreadMarker::new().filter(|_| window.attachedSheet().is_none()) else { return answered(Consent::No) };
    let text = NSString::from_str;
    // SAFETY: ordinary AppKit calls on the main thread; the target of the Escape button is in the same
    // sheet, and the blocks only hold this sheet's own objects.
    unsafe {
        let alert = NSAlert::new(mtm);
        alert.setMessageText(&text(title));
        alert.setInformativeText(&text(detail));
        let no = alert.addButtonWithTitle(&text("Don't Allow"));
        no.setKeyEquivalent(&text("\r"));
        let allow = ["Allow Once", "Allow This Site"].map(|t| alert.addButtonWithTitle(&text(t)));
        for button in &allow {
            button.setKeyEquivalent(&text(""));
            button.setEnabled(false);
        }
        // a button has one key, so Escape gets an empty one that presses Don't Allow
        let escape = NSButton::buttonWithTitle_target_action(&text(""), Some(&no), Some(objc2::sel!(performClick:)), mtm);
        escape.setKeyEquivalent(&text("\u{1b}"));
        escape.setBordered(false);
        escape.setRefusesFirstResponder(true);
        let _: () = msg_send![&*escape, setAccessibilityElement: false];
        escape.setFrameSize(objc2_core_foundation::CGSize::new(0.0, 0.0));
        alert.setAccessoryView(Some(&escape));

        let on = RcBlock::new(move |_: *mut AnyObject| for button in &allow { button.setEnabled(true); });
        let _: Option<Retained<AnyObject>> = msg_send![objc2::class!(NSTimer), scheduledTimerWithTimeInterval: wait.as_secs_f64(), repeats: false, block: &*on];

        let answered = Cell::new(Some(answered));
        let done = RcBlock::new(move |button: NSModalResponse| {
            // gone from the list means its question ended first, even if a button was already down
            let open = SHEETS.with_borrow_mut(|s| s.remove(&id)).is_some();
            let Some(answered) = answered.take() else { return };
            answered(match button { _ if !open => Consent::No, 1001 => Consent::Once, 1002 => Consent::Site, _ => Consent::No });
        });
        // an open sheet would keep the app from quitting
        alert.window().setPreventsApplicationTerminationWhenModal(false);
        SHEETS.with_borrow_mut(|s| s.insert(id, alert.clone()));
        alert.beginSheetModalForWindow_completionHandler(window, Some(&done));
    }
}

/// Open and not minimised, in an app that is not hidden. Other windows may cover it.
pub fn up(window: &NSWindow) -> bool {
    window.isVisible() && !window.isMiniaturized() && MainThreadMarker::new().is_some_and(|mtm| !NSApplication::sharedApplication(mtm).isHidden())
}

/// Some of it can be seen, so a question can.
pub fn in_sight(window: &NSWindow) -> bool {
    up(window) && window.occlusionState().contains(NSWindowOcclusionState::Visible)
}

/// (microphone, camera). A muted device is still held by the page, so it counts.
pub fn levels(web: &WKWebView) -> (bool, bool) {
    // SAFETY: main thread property reads.
    unsafe { (web.microphoneCaptureState() != WKMediaCaptureState::None, web.cameraCaptureState() != WKMediaCaptureState::None) }
}

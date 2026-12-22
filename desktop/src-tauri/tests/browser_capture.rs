// #17761: a real WebKit page behind wry's own delegate, with WebKit's mock devices: no microphone is
// touched and macOS is never asked. It needs a screen, so it only runs with TRANTOR_CAPTURE_DRILL=1.
#[cfg(target_os = "macos")]
#[allow(dead_code)]
#[path = "../src/browser/capture_macos.rs"]
mod capture_macos;

// WebKit hides navigator.mediaDevices from an app without these.
#[cfg(target_os = "macos")]
#[used]
#[link_section = "__TEXT,__info_plist"]
static PLIST: [u8; 264] = *b"<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>test.trantor.capture</string><key>NSMicrophoneUsageDescription</key><string>drill</string><key>NSCameraUsageDescription</key><string>drill</string></dict></plist>";

#[cfg(target_os = "macos")]
fn main() {
    if std::env::var_os("TRANTOR_CAPTURE_DRILL").is_none() {
        println!("browser_capture: skipped, set TRANTOR_CAPTURE_DRILL=1");
        return;
    }
    drill::run();
}

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
mod drill {
    use super::capture_macos::{self as capture, Origin, Signal};
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{msg_send, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy, NSBackingStoreType, NSWindow, NSWindowStyleMask};
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_foundation::{NSDate, NSString};
    use objc2_web_kit::WKWebView;
    use std::cell::RefCell;
    use std::rc::Rc;
    use std::time::{Duration, Instant};
    use wry::{WebViewBuilder, WebViewExtMacOS};

    fn spin(until: impl Fn() -> bool, what: &str) {
        let end = Instant::now() + Duration::from_secs(10);
        while !until() {
            assert!(Instant::now() < end, "timed out: {what}");
            // SAFETY: turns the main run loop from the main thread.
            unsafe {
                let lp: Retained<AnyObject> = msg_send![objc2::class!(NSRunLoop), mainRunLoop];
                let _: () = msg_send![&*lp, runUntilDate: &*NSDate::dateWithTimeIntervalSinceNow(0.02)];
            }
        }
    }
    fn rest(ms: u64) {
        let end = Instant::now() + Duration::from_millis(ms);
        spin(|| Instant::now() >= end, "rest");
    }

    pub fn run() {
        let mtm = MainThreadMarker::new().unwrap();
        let app = NSApplication::sharedApplication(mtm);
        app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
        // SAFETY: an ordinary window, kept for the whole run.
        let window = unsafe {
            NSWindow::initWithContentRect_styleMask_backing_defer(NSWindow::alloc(mtm), CGRect::new(CGPoint::new(0., 0.), CGSize::new(60., 60.)), NSWindowStyleMask::Borderless, NSBackingStoreType::Buffered, false)
        };
        window.setAlphaValue(0.02);
        window.setIgnoresMouseEvents(true);
        // WebKit holds a request back while its page is covered
        // SAFETY: NSFloatingWindowLevel on a live window.
        let _: () = unsafe { msg_send![&*window, setLevel: 3isize] };
        window.orderFrontRegardless();

        let said = Rc::new(RefCell::new(Vec::<String>::new()));
        let make = |url: &str| {
            let said = said.clone();
            let handle = Handle(Retained::as_ptr(&window.contentView().unwrap()) as *mut _);
            let web = WebViewBuilder::new()
                .with_bounds(wry::Rect { position: wry::dpi::LogicalPosition::new(0, 0).into(), size: wry::dpi::LogicalSize::new(60, 60).into() })
                .with_initialization_script_for_main_only(capture::REFUSAL_HOOK, false)
                .with_ipc_handler(move |m| said.borrow_mut().push(m.body().clone()))
                .with_html("<p>wait</p>")
                .build_as_child(&handle).expect("webview");
            let view: Retained<WKWebView> = web.webview().into_super();
            // SAFETY: WebKit's own mock switch, read when a page asks.
            unsafe {
                let prefs = view.configuration().preferences();
                let yes: Retained<AnyObject> = msg_send![objc2::class!(NSNumber), numberWithBool: true];
                for k in ["mockCaptureDevicesEnabled", "mockCaptureDevicesPromptEnabled"] {
                    let _: () = msg_send![&*prefs, setValue: &*yes, forKey: &*NSString::from_str(k)];
                }
                let no: Retained<AnyObject> = msg_send![objc2::class!(NSNumber), numberWithBool: false];
                let _: () = msg_send![&*view, setValue: &*no, forKey: &*NSString::from_str("windowOcclusionDetectionEnabled")];
                // makes WebKit look at its visibility again
                let _: () = msg_send![&*view, setHidden: true];
                let _: () = msg_send![&*view, setHidden: false];
                let base: Retained<AnyObject> = msg_send![objc2::class!(NSURL), URLWithString: &*NSString::from_str(url)];
                let html = NSString::from_str("<script>const say=m=>window.ipc.postMessage(m);async function ask(c){try{window.s=await navigator.mediaDevices.getUserMedia(c);say('ok')}catch(e){say(e.name)}};window.live=()=>say(String(!!window.s&&s.getTracks().some(t=>t.readyState==='live')));say('ready')</script>");
                let _: Option<Retained<AnyObject>> = msg_send![&*view, loadHTMLString: &*html, baseURL: &*base];
            }
            (web, view)
        };
        let hear = |want: &str| {
            spin(|| !said.borrow().is_empty(), want);
            assert_eq!(said.borrow_mut().remove(0), want);
        };

        // the app's own UI: nobody watches it, so it is refused
        let (ui, ui_view) = make("https://ui.example.com/");
        assert!(!capture::verified(&ui_view), "wry's own method would say yes");
        assert!(capture::guard(&ui_view) && capture::verified(&ui_view), "wry's delegate is there to guard");
        hear("ready");
        ui.evaluate_script("ask({audio:true})").unwrap();
        hear("NotAllowedError");
        drop(ui);

        let asked = Rc::new(RefCell::new(Vec::<Signal>::new()));
        let (page, view) = make("https://meet.example.com/room");
        let list = asked.clone();
        assert!(capture::watch(&view, move |s| list.borrow_mut().push(s)));
        hear("ready");
        let ask = |script: &str| {
            page.evaluate_script(script).unwrap();
            spin(|| !asked.borrow().is_empty(), "the delegate");
            let signal = asked.borrow_mut().remove(0);
            println!("{signal:?}");
            signal
        };
        let id_of = |s: &Signal| match s { Signal::Requested { id, .. } => *id, _ => panic!("not a request") };

        let first = ask("ask({audio:true})");
        let site = Origin { scheme: "https".into(), host: "meet.example.com".into(), port: 0 };
        assert_eq!(first, Signal::Requested { id: id_of(&first), microphone: true, camera: false, top: site.clone(), frame: site.clone() });
        rest(400);
        assert!(said.borrow().is_empty(), "WebKit waits for the answer");
        assert_eq!(capture::levels(&view), (false, false));
        capture::answer(id_of(&first), Some(Box::new(|| false)));
        hear("NotAllowedError");
        let again = ask("ask({audio:true})");
        capture::answer(id_of(&again), Some(Box::new(|| true)));
        hear("ok");
        spin(|| capture::levels(&view) == (true, false), "the microphone level");

        capture::stop(&view);
        rest(300);
        page.evaluate_script("live()").unwrap();
        hear("false");
        spin(|| capture::levels(&view) == (false, false), "the level after stop");
        let second = ask("ask({audio:true,video:true})");
        assert_eq!(second, Signal::Requested { id: id_of(&second), microphone: true, camera: true, top: site.clone(), frame: site });
        capture::answer(id_of(&second), Some(Box::new(|| true)));
        hear("ok");
        spin(|| capture::levels(&view) == (true, true), "granting unmutes");

        // the page ends it itself: after our stop WebKit has to ask again
        page.evaluate_script("s.getTracks().forEach(t=>t.stop())").unwrap();
        spin(|| { capture::stop(&view); capture::levels(&view) == (false, false) }, "the level after the page stopped");
        let third = ask("ask({video:true})");
        assert!(matches!(third, Signal::Requested { microphone: false, camera: true, .. }));
        capture::answer(id_of(&third), None);
        hear("NotAllowedError");

        let _last = ask("ask({audio:true})");
        capture::unwatch(&view);
        hear("NotAllowedError");

        // a page still capturing after a stop loses its process
        let (last, view) = make("https://last.example.com/");
        let list = asked.clone();
        assert!(capture::watch(&view, move |s| list.borrow_mut().push(s)));
        hear("ready");
        last.evaluate_script("ask({audio:true})").unwrap();
        spin(|| !asked.borrow().is_empty(), "the delegate");
        let held = asked.borrow_mut().remove(0);
        capture::answer(id_of(&held), Some(Box::new(|| true)));
        hear("ok");
        spin(|| capture::levels(&view) == (true, false), "the microphone level");
        capture::kill(&view);
        spin(|| capture::levels(&view) == (false, false), "the level after the process ended");

        // another method in ours place is noticed
        // SAFETY: a method that is never called, on wry's delegate class in this test process.
        unsafe {
            let delegate = view.UIDelegate().expect("delegate");
            let object: &AnyObject = (*delegate).as_ref();
            let other: objc2::runtime::Imp = object.class().instance_method(objc2::sel!(description)).unwrap().implementation();
            objc2::ffi::class_replaceMethod(object.class() as *const _ as *mut _, objc2::sel!(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:), other, c"v@:@@@q@?".as_ptr());
        }
        assert!(!capture::verified(&view));
        println!("browser_capture: passed");
    }

    struct Handle(*mut std::ffi::c_void);
    impl wry::raw_window_handle::HasWindowHandle for Handle {
        fn window_handle(&self) -> Result<wry::raw_window_handle::WindowHandle<'_>, wry::raw_window_handle::HandleError> {
            let view = std::ptr::NonNull::new(self.0).unwrap();
            // SAFETY: the content view outlives every webview in this drill.
            Ok(unsafe { wry::raw_window_handle::WindowHandle::borrow_raw(wry::raw_window_handle::AppKitWindowHandle::new(view).into()) })
        }
    }
}

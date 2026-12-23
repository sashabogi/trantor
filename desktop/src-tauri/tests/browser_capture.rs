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
    if std::env::var_os("TRANTOR_CAPTURE_DRILL").is_some_and(|v| v == "quit") { return drill::quit(); }
    drill::run();
}

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
mod drill {
    use super::capture_macos::{self as capture, Consent, Origin, Signal};
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{msg_send, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy, NSBackingStoreType, NSButton, NSEvent, NSEventModifierFlags, NSEventType, NSView, NSWindow, NSWindowStyleMask};
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_foundation::{NSDate, NSString};
    use objc2_web_kit::WKWebView;
    use std::cell::{Cell, RefCell};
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

        // another method in ours place is noticed
        // SAFETY: a method that is never called, on wry's delegate class in this test process.
        unsafe {
            let delegate = view.UIDelegate().expect("delegate");
            let object: &AnyObject = (*delegate).as_ref();
            let other: objc2::runtime::Imp = object.class().instance_method(objc2::sel!(description)).unwrap().implementation();
            objc2::ffi::class_replaceMethod(object.class() as *const _ as *mut _, objc2::sel!(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:), other, c"v@:@@@q@?".as_ptr());
        }
        assert!(!capture::verified(&view));

        // the address a page is built on: refused, so no load, no url and nothing to go back to
        let loads = Rc::new(RefCell::new(Vec::<String>::new()));
        let seen = loads.clone();
        let handle = Handle(Retained::as_ptr(&window.contentView().unwrap()) as *mut _);
        let start = WebViewBuilder::new()
            .with_url(format!("https://{}/", capture::START_HOST))
            .with_navigation_handler(|url| !url.contains(capture::START_HOST))
            .with_on_page_load_handler(move |_, url| seen.borrow_mut().push(url))
            .build_as_child(&handle).expect("webview");
        rest(600);
        let view: Retained<WKWebView> = start.webview().into_super();
        assert!(loads.borrow().is_empty());
        start.load_url("data:text/html,<p>first</p>").unwrap();
        spin(|| loads.borrow().len() == 2, "the first real load");
        // SAFETY: main thread property reads.
        assert!(!unsafe { view.canGoBack() } && loads.borrow().iter().all(|u| u.starts_with("data:")));

        confirmation(&window);
        endings(mtm);
        let quit = std::process::Command::new(std::env::current_exe().unwrap()).env("TRANTOR_CAPTURE_DRILL", "quit").output().unwrap();
        let out = String::from_utf8_lossy(&quit.stdout);
        assert!(quit.status.success() && out.contains("quitting") && !out.contains("Once") && !out.contains("Site"), "quitting with the question up: {:?} {out}", quit.status);
        println!("browser_capture: passed");
    }

    fn buttons(view: &NSView) -> Vec<Retained<NSButton>> {
        let mut found = Vec::new();
        for v in view.subviews() {
            found.extend(buttons(&v));
            if let Ok(b) = v.downcast::<NSButton>() { found.push(b); }
        }
        found
    }

    /// The native question, pressed the way AppKit does it.
    fn confirmation(window: &NSWindow) {
        let ask = |id: u64| {
            let got = Rc::new(Cell::new(None));
            let to = got.clone();
            capture::ask(window, id, "\u{201c}meet.example.com\u{201d} wants to use your microphone", "drill", Duration::from_millis(500), move |c| to.set(Some(c)));
            let sheet = window.attachedSheet().expect("a sheet on the window");
            sheet.setAlphaValue(0.02);
            sheet.setIgnoresMouseEvents(true);
            (got, sheet)
        };
        let named = |sheet: &NSWindow, title: &str| buttons(&sheet.contentView().unwrap()).into_iter().find(|b| b.title().to_string() == title).expect("button");
        let key = |sheet: &NSWindow, c: &str, code: u16| {
            let c = NSString::from_str(c);
            let event = NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
                NSEventType::KeyDown, CGPoint::new(0., 0.), NSEventModifierFlags::empty(), 0., sheet.windowNumber(), None, &c, &c, false, code).unwrap();
            sheet.sendEvent(&event);
        };

        for (title, consent) in [("Allow Once", Consent::Once), ("Allow This Site", Consent::Site)] {
            let (got, sheet) = ask(100);
            let button = named(&sheet, title);
            assert!(!button.isEnabled() && button.keyEquivalent().is_empty(), "{title} starts off and has no key");
            // SAFETY: presses a button on the main thread.
            unsafe { button.performClick(None) };
            rest(200);
            assert_eq!(got.get(), None, "{title} is off at first");
            spin(|| button.isEnabled(), "the button comes on");
            unsafe { button.performClick(None) };
            spin(|| got.get().is_some(), title);
            assert_eq!(got.get(), Some(consent));
            spin(|| window.attachedSheet().is_none(), "the sheet closes");
        }
        // the drill never takes the keyboard from the person at the Mac, so AppKit is told it has it
        unsafe extern "C-unwind" fn yes(_: &AnyObject, _: objc2::runtime::Sel) -> objc2::runtime::Bool { objc2::runtime::Bool::YES }
        // SAFETY: a getter with the same signature, only in this test process.
        unsafe {
            let yes: unsafe extern "C-unwind" fn(&AnyObject, objc2::runtime::Sel) -> objc2::runtime::Bool = yes;
            objc2::ffi::class_replaceMethod(objc2::class!(NSWindow) as *const _ as *mut _, objc2::sel!(isKeyWindow), std::mem::transmute::<_, objc2::runtime::Imp>(yes), c"B@:".as_ptr());
        }
        for (what, c, code) in [("Return", "\r", 36), ("Escape", "\u{1b}", 53)] {
            let (got, sheet) = ask(101);
            rest(700);
            key(&sheet, c, code);
            spin(|| got.get().is_some(), what);
            assert_eq!(got.get(), Some(Consent::No), "{what}");
            spin(|| window.attachedSheet().is_none(), "the sheet closes");
        }
        // a second question does not queue behind the first, and the end of the first closes it
        let (got, _sheet) = ask(102);
        let second = Rc::new(Cell::new(None));
        let to = second.clone();
        capture::ask(window, 103, "x", "x", Duration::ZERO, move |c| to.set(Some(c)));
        assert_eq!(second.get(), Some(Consent::No));
        capture::answer(102, None);
        spin(|| window.attachedSheet().is_none(), "the sheet closes with its question");
        assert_eq!(got.get(), Some(Consent::No));
    }

    fn plain_window(mtm: MainThreadMarker) -> Retained<NSWindow> {
        // SAFETY: an ordinary window; not released by close, since we hold it.
        let window = unsafe {
            let w = NSWindow::initWithContentRect_styleMask_backing_defer(NSWindow::alloc(mtm), CGRect::new(CGPoint::new(0., 0.), CGSize::new(60., 60.)), NSWindowStyleMask::Borderless, NSBackingStoreType::Buffered, false);
            w.setReleasedWhenClosed(false);
            w
        };
        window.setAlphaValue(0.02);
        window.setIgnoresMouseEvents(true);
        window.orderFrontRegardless();
        window
    }

    /// Every answer the question gives, so a second one shows too.
    fn asked(window: &NSWindow, id: u64) -> (Rc<RefCell<Vec<Consent>>>, Retained<NSWindow>) {
        let got = Rc::new(RefCell::new(Vec::new()));
        let to = got.clone();
        capture::ask(window, id, "x wants to use your microphone", "drill", Duration::ZERO, move |c| to.borrow_mut().push(c));
        let sheet = window.attachedSheet().expect("a sheet on the window");
        sheet.setAlphaValue(0.02);
        sheet.setIgnoresMouseEvents(true);
        rest(300);
        (got, sheet)
    }

    /// The question ends in every awkward moment: no hang, no crash and never a yes.
    fn endings(mtm: MainThreadMarker) {
        let window = plain_window(mtm);
        let allow = |sheet: &NSWindow| buttons(&sheet.contentView().unwrap()).into_iter().find(|b| b.title().to_string() == "Allow Once").expect("button");
        let only_no = |got: &Rc<RefCell<Vec<Consent>>>, what: &str| {
            rest(500);
            assert_eq!(*got.borrow(), [Consent::No], "{what}");
        };

        // the mouse goes down on Allow, the question ends, and the mouse comes up
        for ends in [false, true] {
            let (got, sheet) = asked(&window, 200);
            let button = allow(&sheet);
            let frame = button.convertRect_toView(button.bounds(), None);
            let at = CGPoint::new(frame.origin.x + frame.size.width / 2., frame.origin.y + frame.size.height / 2.);
            let mouse = |kind: NSEventType| sheet.sendEvent(&NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
                kind, at, NSEventModifierFlags::empty(), 0., sheet.windowNumber(), None, 1, 1, 1.).unwrap());
            mouse(NSEventType::LeftMouseDown);
            rest(50);
            if ends { capture::answer(200, None); }
            mouse(NSEventType::LeftMouseUp);
            rest(500);
            assert_eq!(*got.borrow(), [if ends { Consent::No } else { Consent::Once }], "ended under the mouse: {ends}");
        }

        // the old sheet's button is pressed after its question ended, with another question up
        let (old, sheet) = asked(&window, 201);
        let stale = allow(&sheet);
        capture::answer(201, None);
        spin(|| window.attachedSheet().is_none(), "the first sheet closes");
        let (new, _sheet) = asked(&window, 202);
        // SAFETY: presses a button on the main thread.
        unsafe { stale.performClick(None) };
        rest(300);
        assert!(new.borrow().is_empty() && window.attachedSheet().is_some(), "the next question is not answered by it");
        capture::answer(202, None);
        capture::answer(202, None);
        only_no(&old, "a stale button");
        only_no(&new, "ended twice");

        // the project is switched away: the core ends the question, the window may be hidden by then
        let (got, _sheet) = asked(&window, 203);
        window.orderOut(None);
        capture::answer(203, None);
        only_no(&got, "a hidden window");
        window.orderFrontRegardless();
        let (got, _sheet) = asked(&window, 204);
        capture::answer(204, None);
        only_no(&got, "the window works again");

        // the window goes away under the sheet
        let (got, sheet) = asked(&window, 205);
        window.close();
        rest(300);
        assert!(got.borrow().iter().all(|c| *c == Consent::No), "a closed window");
        capture::answer(205, None);
        rest(500);
        assert!(got.borrow().iter().all(|c| *c == Consent::No) && got.borrow().len() <= 1 && !sheet.isVisible(), "a closed window");
    }

    /// Quits with the question up; the parent looks at how it ended.
    pub fn quit() {
        let mtm = MainThreadMarker::new().unwrap();
        let app = NSApplication::sharedApplication(mtm);
        app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
        let window = plain_window(mtm);
        capture::ask(&window, 300, "x", "x", Duration::ZERO, |c| println!("answered {c:?}"));
        window.attachedSheet().expect("a sheet").setAlphaValue(0.02);
        rest(300);
        println!("quitting");
        app.terminate(None);
        rest(3000);
        println!("still here");
        std::process::exit(3);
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

//! #17761. The requests are what WebKit sent a real page (tests/browser_capture.rs prints them): the
//! first origin is always the page's own, the frame has its own, and a default port is 0.
use super::*;

const MIC: Devices = Devices { microphone: true, camera: false };
const CAM: Devices = Devices { microphone: false, camera: true };
const BOTH: Devices = Devices { microphone: true, camera: true };
const NONE: Devices = Devices { microphone: false, camera: false };
const MEET: &str = "https://meet.example.com/room";

fn origin(scheme: &str, host: &str, port: u16) -> WebOrigin {
    WebOrigin { scheme: scheme.into(), host: host.into(), port }
}
fn meet() -> WebOrigin { origin("https", "meet.example.com", 0) }

fn wants(r: &Rig, id: u64, devices: Devices, top: WebOrigin, frame: WebOrigin) {
    r.core.apply_page_event("p", "pg1", BackendEvent::CaptureRequested(CaptureRequest { id, devices, top, frame }));
}
fn meet_wants(r: &Rig, id: u64, devices: Devices) { wants(r, id, devices, meet(), meet()); }
fn level(r: &Rig, now: Devices) { look(r, now, true); }
fn look(r: &Rig, level: Devices, on_screen: bool) { r.core.apply_page_event("p", "pg1", BackendEvent::Capturing { level, on_screen, at: Instant::now() }); }
fn unread(r: &Rig) { r.core.apply_page_event("p", "pg1", BackendEvent::Unread); }
fn hold(r: &Rig) { r.fake.hold_yes.store(true, std::sync::atomic::Ordering::SeqCst); }
/// The main thread gets to the queued yes.
fn main_thread(r: &Rig) {
    let held = std::mem::take(&mut *lock(&r.fake.held_yes));
    for (id, still) in held { let allow = still(); r.fake.log(format!("capture {id} {allow}")); }
}
fn answers(r: &Rig) -> Vec<String> { r.fake.calls().into_iter().filter(|c| c.starts_with("capture ")).collect() }
fn stops(r: &Rig) -> usize { r.fake.calls().iter().filter(|c| *c == "capture_stop p pg1").count() }
/// The confirmation on screen.
fn asked(r: &Rig) -> Option<Question> { lock(&r.fake.questions).last().map(|(q, _)| q.clone()) }
fn using(r: &Rig) -> Option<Devices> { r.core.state("p").pages[0].capture }
/// A person presses a button of the confirmation, which closes it.
fn say(r: &Rig, choice: &str) {
    let (_, answered) = lock(&r.fake.questions).pop().expect("a question");
    answered(Choice::parse(choice).expect("choice"));
}
fn commit(r: &Rig, url: &str) { r.core.apply_page_event("p", "pg1", BackendEvent::LoadStarted(url.into())); }
/// The driver line is cleared by its own thread, which a busy machine can start late.
fn driver_gone(r: &Rig) -> bool {
    let end = Instant::now() + Duration::from_secs(5);
    while r.core.state("p").driver.is_some() && Instant::now() < end { std::thread::sleep(Duration::from_millis(10)); }
    r.core.state("p").driver.is_none()
}
fn used(r: &Rig) { r.core.apply_page_event("p", "pg1", BackendEvent::PersonUsed); }
fn sample(r: &Rig) {
    r.core.apply_page_event("p", "pg1", BackendEvent::Observed { url: None, title: None, loading: false, can_back: None, can_forward: None });
}
/// A page the operator is looking at and has clicked in.
fn at(url: &str) -> Rig {
    let r = rig_at(url);
    used(&r);
    r
}
fn quick(ask_ms: u64, grace_ms: u64) -> Rig {
    let bus = std::env::temp_dir().join(format!("trantor-capture-{}-{:x}", std::process::id(), rand::random::<u64>()));
    let (fake, rec) = (Arc::new(Fake::default()), Arc::new(Rec::default()));
    let mut cfg = CoreConfig::new(bus.clone());
    cfg.linger = Duration::from_millis(40);
    cfg.ask_timeout = Duration::from_millis(ask_ms);
    cfg.capture_grace = Duration::from_millis(grace_ms);
    cfg.stop_wait = Duration::from_millis(60);
    let core = BrowserCore::new(fake.clone(), rec.clone(), HostRules::in_memory(), FrameStore::in_memory(), cfg);
    let r = Rig { core, fake, rec, bus };
    r.core.open("p", Some(MEET.into()), R).expect("open");
    assert!(r.core.wait_loaded("p", "pg1", Duration::from_secs(3)));
    used(&r);
    r
}

#[test]
fn a_page_waits_for_the_operator_and_once_lasts_for_the_document() {
    let r = at(MEET);
    meet_wants(&r, 1, MIC);
    let ask = asked(&r).expect("asked");
    assert_eq!(ask.title(), "\u{201c}meet.example.com\u{201d} wants to use your microphone");
    assert_eq!((ask.page_host, ask.wait), (None, Duration::from_secs(1)));
    assert!(answers(&r).is_empty() && lock(&r.rec.asks).is_empty(), "nothing is decided, and agents' asks are not involved");
    say(&r, "once");
    assert_eq!((answers(&r), asked(&r), using(&r)), (vec!["capture 1 true".to_string()], None, Some(MIC)));
    meet_wants(&r, 2, MIC);
    assert_eq!(answers(&r).last().map(String::as_str), Some("capture 2 true"));
    assert!(r.core.permissions("p").is_empty());
    commit(&r, MEET);
    level(&r, NONE);
    assert_eq!(using(&r), None);
    meet_wants(&r, 3, MIC);
    assert!(asked(&r).is_some(), "a new document asks again");
}

#[test]
fn a_no_is_a_no() {
    let r = at(MEET);
    meet_wants(&r, 1, BOTH);
    assert!(asked(&r).expect("asked").title().ends_with("wants to use your camera and microphone"));
    say(&r, "deny");
    assert_eq!((answers(&r), using(&r)), (vec!["capture 1 false".to_string()], None));
}

#[test]
fn a_site_choice_is_kept_per_device_and_page_and_can_be_taken_back() {
    let r = at(MEET);
    meet_wants(&r, 1, MIC);
    say(&r, "site");
    commit(&r, MEET);
    meet_wants(&r, 2, MIC);
    assert_eq!(answers(&r).last().map(String::as_str), Some("capture 2 true"));
    meet_wants(&r, 3, BOTH);
    assert_eq!(asked(&r).map(|a| a.devices), Some(CAM), "only the missing device is asked for");
    say(&r, "deny");
    // another port is another site
    wants(&r, 4, MIC, origin("https", "meet.example.com", 8443), origin("https", "meet.example.com", 8443));
    assert_eq!(asked(&r).map(|a| a.host).as_deref(), Some("meet.example.com:8443"));
    say(&r, "deny");
    assert_eq!(r.core.permissions("p"), vec![Permission { host: "meet.example.com".into(), rule: "site".into(), device: Some("microphone".into()), page_host: None }]);
    let before = stops(&r);
    r.core.device_revoke("p", "meet.example.com", None, "microphone");
    assert!(r.core.permissions("p").is_empty());
    assert_eq!(stops(&r), before + 1, "taking it back stops the page that is using it");
    level(&r, NONE);
    assert_eq!(using(&r), None);
    used(&r);
    meet_wants(&r, 5, MIC);
    assert!(asked(&r).is_some());
}

#[test]
fn site_choices_survive_a_relaunch_but_agents_hosts_are_not_device_choices() {
    let dir = std::env::temp_dir().join(format!("trantor-capture-disk-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let make = || {
        let mut cfg = CoreConfig::new(dir.join("bus"));
        cfg.data_dir = Some(dir.clone());
        let fake = Arc::new(Fake::default());
        let core = BrowserCore::new(fake.clone(), Arc::new(Rec::default()), HostRules::in_memory(), FrameStore::in_memory(), cfg);
        Rig { core, fake, rec: Arc::new(Rec::default()), bus: dir.clone() }
    };
    let r = make();
    r.core.open("p", Some(MEET.into()), R).expect("open");
    used(&r);
    meet_wants(&r, 1, CAM);
    say(&r, "site");
    let again = make();
    again.core.open("p", None, R).expect("open");
    used(&again);
    assert_eq!(again.core.permissions("p").len(), 1);
    assert!(again.core.allowed_hosts("p").is_empty());
    meet_wants(&again, 2, CAM);
    assert_eq!(answers(&again), ["capture 2 true"]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_embedded_site_is_named_with_its_page_and_its_yes_stays_there() {
    let r = at("http://localhost:18761/");
    let (top, frame) = (origin("http", "localhost", 18761), origin("http", "127.0.0.1", 18762));
    wants(&r, 1, MIC, top.clone(), frame.clone());
    let ask = asked(&r).expect("asked");
    assert_eq!((ask.host.as_str(), ask.page_host.as_deref()), ("127.0.0.1:18762", Some("localhost:18761")));
    assert!(ask.detail().starts_with("It is embedded in a page from localhost:18761."));
    say(&r, "site");
    wants(&r, 2, MIC, top.clone(), top);
    assert!(asked(&r).is_some(), "the page itself was never allowed");
    say(&r, "deny");
    wants(&r, 3, MIC, frame.clone(), frame);
    assert!(asked(&r).is_some(), "nor the embedded site on its own");
}

#[test]
fn only_secure_pages_and_this_mac_may_ask() {
    let r = at(MEET);
    let bad = [origin("http", "example.com", 0), origin("", "", 0), origin("file", "", 0), origin("https", "", 0), origin("http", "localhost.evil.com", 0)];
    for (i, o) in bad.into_iter().enumerate() {
        wants(&r, i as u64, MIC, o.clone(), o.clone());
        wants(&r, 100 + i as u64, MIC, meet(), o);
    }
    wants(&r, 200, NONE, meet(), meet());
    assert!(asked(&r).is_none());
    assert_eq!(answers(&r).iter().filter(|a| a.ends_with("false")).count(), 11);
    wants(&r, 300, MIC, origin("http", "app.localhost", 1355), origin("http", "app.localhost", 1355));
    assert!(asked(&r).is_some());
}

#[test]
fn hidden_unknown_and_background_pages_are_refused_without_a_question() {
    let r = at(MEET);
    r.core.apply_page_event("p", "pg9", BackendEvent::CaptureRequested(CaptureRequest { id: 1, devices: MIC, top: meet(), frame: meet() }));
    r.core.apply_page_event("other", "pg1", BackendEvent::CaptureRequested(CaptureRequest { id: 2, devices: MIC, top: meet(), frame: meet() }));
    r.core.set_visible("p", false).expect("switch away");
    meet_wants(&r, 3, MIC);
    r.core.set_visible("p", true).expect("back");
    r.core.create_page("p", Some("https://b.test"), false, true).expect("second page");
    meet_wants(&r, 4, MIC);
    assert_eq!(answers(&r), ["capture 1 false", "capture 2 false", "capture 3 false", "capture 4 false"]);
    assert!(asked(&r).is_none());
}

#[test]
fn no_window_to_ask_in_means_no() {
    let r = at(MEET);
    r.fake.no_window.store(true, std::sync::atomic::Ordering::SeqCst);
    meet_wants(&r, 1, MIC);
    assert_eq!((answers(&r), asked(&r)), (vec!["capture 1 false".to_string()], None));
}

#[test]
fn a_question_runs_out_on_time_navigation_and_close() {
    let r = quick(60, 5000);
    meet_wants(&r, 1, MIC);
    sample(&r);
    assert!(asked(&r).is_some());
    std::thread::sleep(Duration::from_millis(80));
    sample(&r);
    assert_eq!((answers(&r).len(), asked(&r)), (1, None));
    meet_wants(&r, 2, MIC);
    // the provisional start names no url: the page is on its way out
    commit(&r, "");
    assert!(asked(&r).is_none());
    meet_wants(&r, 3, MIC);
    r.core.close_page("p", "pg1").expect("close");
    assert_eq!(answers(&r), ["capture 1 false", "capture 2 false", "capture 3 false"]);
}

#[test]
fn a_switched_away_page_loses_its_question_and_its_capture_after_a_moment() {
    let r = quick(60_000, 60);
    meet_wants(&r, 1, MIC);
    say(&r, "once");
    level(&r, MIC);
    r.core.set_visible("p", false).expect("a menu opens over it");
    sample(&r);
    r.core.set_visible("p", true).expect("and closes");
    sample(&r);
    std::thread::sleep(Duration::from_millis(80));
    sample(&r);
    assert_eq!((stops(&r), using(&r)), (0, Some(MIC)), "a short cover is not the end of a call");
    meet_wants(&r, 2, CAM);
    r.core.set_visible("p", false).expect("project switched");
    sample(&r);
    std::thread::sleep(Duration::from_millis(80));
    sample(&r);
    assert_eq!((stops(&r), using(&r)), (1, Some(MIC)), "shown until WebKit says it is over");
    level(&r, NONE);
    assert_eq!(using(&r), None);
    assert_eq!(answers(&r).last().map(String::as_str), Some("capture 2 false"));
    r.core.set_visible("p", true).expect("back");
    meet_wants(&r, 3, MIC);
    assert!(asked(&r).is_some(), "once ended with it");
}

#[test]
fn the_indicator_follows_webkit_and_stops_what_nobody_allowed() {
    let r = at(MEET);
    meet_wants(&r, 1, BOTH);
    say(&r, "once");
    level(&r, NONE);
    assert_eq!((stops(&r), using(&r)), (0, Some(BOTH)), "WebKit starts a moment after the yes");
    level(&r, BOTH);
    level(&r, MIC);
    assert_eq!(using(&r), Some(MIC));
    level(&r, NONE);
    assert_eq!((stops(&r), using(&r)), (1, None), "muted, so WebKit asks before the next one");
    level(&r, MIC);
    assert_eq!((stops(&r), using(&r)), (2, Some(MIC)), "a start without a yes is ended at once, and shown until it is");
    level(&r, NONE);
    assert_eq!(using(&r), None);
}

#[test]
fn stop_holds_until_a_person_uses_the_page_and_then_asks_even_a_remembered_site() {
    let r = at(MEET);
    meet_wants(&r, 1, MIC);
    say(&r, "site");
    level(&r, MIC);
    r.core.capture_stop("p", "pg1");
    assert_eq!((stops(&r), using(&r)), (1, Some(MIC)));
    level(&r, NONE);
    assert_eq!(using(&r), None);
    meet_wants(&r, 2, MIC);
    assert_eq!((answers(&r).last().map(String::as_str), asked(&r)), (Some("capture 2 false"), None));
    used(&r);
    meet_wants(&r, 3, MIC);
    assert!(asked(&r).is_some());
}

#[test]
fn an_agents_page_is_refused_and_cannot_use_a_remembered_yes() {
    let r = at("http://localhost:3000/");
    let here = || origin("http", "localhost", 3000);
    wants(&r, 1, MIC, here(), here());
    say(&r, "site");
    commit(&r, "http://localhost:3000/");
    level(&r, NONE);
    set_eval(&r, |_| json!({ "ok": true, "name": "Join" }).to_string());
    assert_eq!(r.core.handle_request(&req("click", json!({ "ref": "e1" })))["ok"], true);
    wants(&r, 2, MIC, here(), here());
    assert!(driver_gone(&r));
    wants(&r, 3, MIC, here(), here());
    assert_eq!((answers(&r)[1..].to_vec(), asked(&r)), (vec!["capture 2 false".to_string(), "capture 3 false".into()], None), "while it drives and after");
    used(&r);
    wants(&r, 4, MIC, here(), here());
    assert!(asked(&r).is_some(), "the agent's document asks, whatever was remembered");
}

#[test]
fn an_agent_op_drops_an_open_question() {
    let r = at("http://localhost:3000/");
    wants(&r, 1, MIC, origin("http", "localhost", 3000), origin("http", "localhost", 3000));
    set_eval(&r, |_| json!({ "ok": true, "name": "Join" }).to_string());
    assert_eq!(r.core.handle_request(&req("click", json!({ "ref": "e1" })))["ok"], true);
    assert_eq!((answers(&r), asked(&r)), (vec!["capture 1 false".to_string()], None));
}

#[test]
fn a_page_an_agent_opened_or_brought_forward_is_refused() {
    let r = at("http://localhost:3000/");
    let v = r.core.handle_request(&req("new_page", json!({ "url": "http://localhost:4000/" })));
    let page = v["page"].as_str().expect("page").to_string();
    std::thread::sleep(Duration::from_millis(120));
    let o = origin("http", "localhost", 4000);
    r.core.apply_page_event("p", &page, BackendEvent::CaptureRequested(CaptureRequest { id: 1, devices: MIC, top: o.clone(), frame: o }));
    assert_eq!(r.core.handle_request(&req("select_page", json!({ "page": "pg1" })))["ok"], true);
    wants(&r, 2, MIC, origin("http", "localhost", 3000), origin("http", "localhost", 3000));
    assert_eq!((answers(&r), asked(&r)), (vec!["capture 1 false".to_string(), "capture 2 false".into()], None));
}

#[test]
fn agents_stay_out_while_the_operator_is_heard_and_cannot_answer() {
    let r = at("http://localhost:3000/");
    let here = || origin("http", "localhost", 3000);
    wants(&r, 1, MIC, here(), here());
    let id = asked(&r).expect("asked").id.to_string();
    for op in ["app_click", "app_type", "app_key", "app_navigate"] {
        let v = r.core.handle_request(&req(op, json!({ "window": "main", "name": "Allow once", "text": "x", "chord": "Enter", "screen": "board" })));
        assert_eq!(v["error"], "held_by_user", "{op}");
    }
    for op in ["answer", "browser_answer"] {
        assert_eq!(r.core.handle_request(&req(op, json!({ "ask": id, "choice": "once" })))["error"], "bad_request", "{op}");
    }
    assert!(answers(&r).is_empty() && asked(&r).is_some());
    say(&r, "once");
    level(&r, MIC);
    for op in ["read", "click", "evaluate", "open", "new_page", "close_page", "select_page", "screenshot"] {
        let v = r.core.handle_request(&req(op, json!({ "page": "pg1", "ref": "e1", "script": "1", "url": "http://localhost:3000/" })));
        assert_eq!(v["error"], "held_by_user", "{op}");
    }
    assert_eq!(using(&r), Some(MIC));
}

#[test]
fn a_remembered_yes_is_silent_only_where_a_person_acted() {
    let r = at(MEET);
    meet_wants(&r, 1, MIC);
    say(&r, "site");
    level(&r, MIC);
    level(&r, NONE);
    // an agent works the app's own UI, which opens the site
    let _ = r.core.handle_request(&req("app_key", json!({ "window": "main", "chord": "Enter" })));
    let page = r.core.create_page("p", Some(MEET.into()), false, true).expect("page");
    r.core.mark_used("p", Some(&page));
    let ask = |id| r.core.apply_page_event("p", &page, BackendEvent::CaptureRequested(CaptureRequest { id, devices: MIC, top: meet(), frame: meet() }));
    ask(2);
    assert!(asked(&r).is_some());
    say(&r, "deny");
    r.core.apply_page_event("p", &page, BackendEvent::PersonUsed);
    ask(3);
    assert_eq!(answers(&r).last().map(String::as_str), Some("capture 3 true"));
}

#[test]
fn macos_refusing_the_app_is_said_once_and_only_for_a_page_on_screen() {
    let r = at(MEET);
    let refused = || r.core.apply_page_event("p", "pg1", BackendEvent::CaptureSystemRefused(MIC));
    refused();
    assert_eq!(r.core.state("p").device_denied, Some(MIC));
    r.core.dismiss_system_denied("p");
    assert_eq!(r.core.state("p").device_denied, None);
    refused();
    commit(&r, MEET);
    assert_eq!(r.core.state("p").device_denied, None);
    r.core.set_visible("p", false).expect("hide");
    refused();
    assert_eq!(r.core.state("p").device_denied, None);
}

// ---- the review of cfedcd0b, by item ----------------------------------------------------------

/// Item 1: the op was let in, and the question came up before its input went out.
#[test]
fn no_scripted_input_goes_out_once_the_question_is_up() {
    for op in ["app_click", "app_type", "app_key", "app_navigate"] {
        let r = at(MEET);
        let (core, once) = (r.core.clone(), std::sync::Once::new());
        *lock(&r.fake.before_input) = Some(Box::new(move || once.call_once(|| core.apply_page_event("p", "pg1", BackendEvent::CaptureRequested(CaptureRequest { id: 1, devices: MIC, top: meet(), frame: meet() })))));
        let v = r.core.handle_request(&req(op, json!({ "window": "main", "name": "Allow once", "text": "x", "chord": "Enter", "screen": "board" })));
        assert_eq!(v["error"], "held_by_user", "{op}");
        assert!(r.fake.last("app_eval").is_none() && r.fake.last("app_navigate").is_none(), "{op}");
        assert!(asked(&r).is_some() && answers(&r).is_empty());
    }
}

/// Item 1: app_click tries again for 2 s, which is long enough for the button to appear.
#[test]
fn a_click_that_is_tried_again_stops_when_the_question_is_up() {
    let r = at(MEET);
    let core = r.core.clone();
    *lock(&r.fake.app_eval) = Some(Box::new(move |_| {
        core.apply_page_event("p", "pg1", BackendEvent::CaptureRequested(CaptureRequest { id: 1, devices: MIC, top: meet(), frame: meet() }));
        json!({ "ok": false, "error": "not_found", "message": "no element" }).to_string()
    }));
    let v = r.core.handle_request(&req("app_click", json!({ "window": "main", "name": "Allow once" })));
    assert_eq!(v["error"], "held_by_user");
    assert_eq!(r.fake.calls().iter().filter(|c| c.starts_with("app_eval")).count(), 1);
}

/// Second review, item 1: the answer comes from the confirmation. No command or op takes a yes.
#[test]
fn only_the_confirmation_can_say_yes() {
    let r = at(MEET);
    meet_wants(&r, 1, MIC);
    let id = asked(&r).expect("asked").id.to_string();
    for choice in ["once", "site", "deny"] { assert!(r.core.answer(&id, choice).is_err()); }
    assert!(lock(&r.rec.asks).is_empty(), "the web UI is never told an id to answer");
    assert!(answers(&r).is_empty() && r.core.permissions("p").is_empty());
    say(&r, "once");
    assert_eq!(answers(&r), ["capture 1 true"]);
}

/// Second review, item 1: Allow stays off while a press could still be an agent's, and does nothing
/// if it is pressed anyway.
#[test]
fn a_yes_right_after_an_agent_used_the_app_does_not_count() {
    let r = at(MEET);
    let _ = r.core.handle_request(&req("app_key", json!({ "window": "main", "chord": "Enter" })));
    meet_wants(&r, 1, MIC);
    assert!(asked(&r).expect("asked").wait > Duration::from_secs(8));
    say(&r, "site");
    assert_eq!((answers(&r), using(&r)), (vec!["capture 1 false".to_string()], None));
    assert!(r.core.permissions("p").is_empty());
}

/// Second review, item 1: the question ends, so the confirmation closes with it.
#[test]
fn the_confirmation_closes_with_its_question() {
    let end: [(&str, fn(&Rig)); 7] = [
        ("navigation", |r| commit(r, "")),
        ("stop", |r| r.core.capture_stop("p", "pg1")),
        ("close", |r| r.core.close_page("p", "pg1").expect("close")),
        ("hidden", |r| r.core.set_visible("p", false).expect("hide")),
        ("another page", |r| { r.core.create_page("p", Some("https://b.test"), false, true).expect("page"); }),
        ("another window", |r| r.core.pop_out("p").expect("pop out")),
        ("revoke", |r| r.core.device_revoke("p", "meet.example.com", None, "microphone")),
    ];
    for (what, end) in end {
        let r = at(MEET);
        meet_wants(&r, 1, MIC);
        assert!(asked(&r).is_some());
        end(&r);
        assert!(asked(&r).is_none(), "{what}");
        assert_eq!(answers(&r), ["capture 1 false"], "{what}");
    }
}

/// Second review, item 2: the main thread got to the yes too late.
#[test]
fn a_yes_that_ran_out_on_its_way_is_a_no() {
    let r = quick(60, 60_000);
    hold(&r);
    meet_wants(&r, 1, MIC);
    say(&r, "once");
    std::thread::sleep(Duration::from_millis(80));
    main_thread(&r);
    assert_eq!((answers(&r), using(&r)), (vec!["capture 1 false".to_string()], None));
    meet_wants(&r, 2, MIC);
    main_thread(&r);
    std::thread::sleep(Duration::from_millis(80));
    if asked(&r).is_some() { say(&r, "once"); main_thread(&r); }
    assert_ne!(answers(&r).last().map(String::as_str), Some("capture 2 true"), "pressed after the time was up");
}

/// Second review, item 3: only this stop closes the page, and only when it did not work.
#[test]
fn a_stop_belongs_to_its_document_and_to_what_webkit_said_after_it() {
    let r = quick(60_000, 60_000);
    let start = |id| { meet_wants(&r, id, MIC); say(&r, "once"); level(&r, MIC); };
    start(1);
    let before = Instant::now();
    r.core.capture_stop("p", "pg1");
    r.core.apply_page_event("p", "pg1", BackendEvent::Capturing { level: NONE, on_screen: true, at: before });
    assert_eq!(using(&r), Some(MIC), "a look from before the stop proves nothing");
    std::thread::sleep(Duration::from_millis(80));
    commit(&r, "https://b.test/");
    sample(&r);
    assert!(r.fake.last("close_page").is_none(), "the next document is not closed for the last one's stop");
    level(&r, NONE);
    std::thread::sleep(Duration::from_millis(80));
    sample(&r);
    assert!(r.fake.last("close_page").is_none() && using(&r).is_none(), "nor a page that did stop");
}

/// Third review: the page moves on between the decision to close it and the close.
#[test]
fn a_close_that_was_decided_never_hits_a_newer_page() {
    let overdue = |meanwhile: fn(&Arc<BrowserCore>)| {
        let r = quick(60_000, 60_000);
        meet_wants(&r, 1, MIC);
        say(&r, "once");
        level(&r, MIC);
        r.core.capture_stop("p", "pg1");
        std::thread::sleep(Duration::from_millis(80));
        let core = r.core.clone();
        *lock(&r.fake.before_close) = Some(Box::new(move || meanwhile(&core)));
        sample(&r);
        assert!(lock(&r.fake.before_close).is_none(), "the close was decided");
        r
    };
    let moved: [(&str, fn(&Arc<BrowserCore>)); 2] = [
        ("a new document", |core| core.apply_page_event("p", "pg1", BackendEvent::LoadStarted("https://b.test/".into()))),
        ("it stopped", |core| core.apply_page_event("p", "pg1", BackendEvent::Capturing { level: NONE, on_screen: true, at: Instant::now() })),
    ];
    for (what, meanwhile) in moved {
        let r = overdue(meanwhile);
        let page = r.core.state("p").pages[0].clone();
        assert!(r.fake.last("close_page").is_none() && !page.restored && page.error.is_none(), "{what}");
    }
    // a person closes it at the same moment: closed once, and it does not come back
    let r = overdue(|core| {
        let core = core.clone();
        std::thread::spawn(move || core.close_page("p", "pg1"));
        std::thread::sleep(Duration::from_millis(30));
    });
    wait_for("the person's close", || r.core.state("p").pages.is_empty());
    sample(&r);
    level(&r, MIC);
    assert!(r.core.state("p").pages.is_empty());
    assert_eq!(r.fake.calls().iter().filter(|c| c.starts_with("close_page")).count(), 1);
}

/// Second review, item 3: closing needs the main thread too, so it is tried until it works.
#[test]
fn a_page_that_could_not_be_closed_stays_live_and_is_tried_again() {
    let r = quick(60_000, 60_000);
    meet_wants(&r, 1, MIC);
    say(&r, "once");
    level(&r, MIC);
    r.fake.close_fails.store(true, std::sync::atomic::Ordering::SeqCst);
    r.fake.stop_fails.store(true, std::sync::atomic::Ordering::SeqCst);
    r.core.capture_stop("p", "pg1");
    unread(&r);
    assert_eq!((using(&r), r.core.state("p").pages[0].restored), (Some(MIC), false));
    r.fake.close_fails.store(false, std::sync::atomic::Ordering::SeqCst);
    unread(&r);
    assert_eq!((using(&r), r.core.state("p").pages[0].restored), (None, true));
}

/// Second review, item 4: whichever comes last wins, whole.
#[test]
fn a_saved_yes_and_a_revoke_never_mix() {
    for _ in 0..200 {
        let r = at(MEET);
        meet_wants(&r, 1, MIC);
        let (_, answered) = lock(&r.fake.questions).pop().expect("a question");
        std::thread::scope(|s| {
            s.spawn(|| answered(Choice::Site));
            s.spawn(|| r.core.device_revoke("p", "meet.example.com", None, "microphone"));
        });
        let live = r.core.capture_gate("p").is_err();
        let stopped = stops(&r) > 0;
        assert!(!r.core.permissions("p").is_empty() || !live || stopped, "revoked, yet still going");
        assert!(r.core.permissions("p").is_empty() || !stopped, "saved again after the revoke stopped it");
    }
}

/// Second review, item 6: work goes on in another app over the browser, and the call goes on too.
#[test]
fn a_covered_window_keeps_its_call_but_starts_no_new_one() {
    let r = quick(60_000, 60);
    meet_wants(&r, 1, MIC);
    say(&r, "once");
    level(&r, MIC);
    r.fake.no_window.store(true, std::sync::atomic::Ordering::SeqCst);
    for _ in 0..3 {
        look(&r, MIC, true);
        sample(&r);
        std::thread::sleep(Duration::from_millis(40));
    }
    assert_eq!((stops(&r), using(&r)), (0, Some(MIC)));
    meet_wants(&r, 2, CAM);
    assert_eq!((answers(&r).last().map(String::as_str), asked(&r)), (Some("capture 2 false"), None));
}

/// Item 2.
#[test]
fn a_page_that_cannot_be_guarded_is_not_opened_and_says_why() {
    let r = rig();
    r.fake.unguarded.store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(r.core.open("p", Some(MEET.into()), R).is_err());
    let st = r.core.state("p");
    assert_eq!(st.pages[0].error.as_ref().map(|e| (e.url.as_str(), e.reason.as_str())), Some((MEET, "not opened")));
    assert!(st.pages[0].restored && lock(&r.fake.pages).is_empty());
    assert!(r.core.reload("p", None).is_err(), "nor on a second try");
    assert!(r.core.state("p").pages[0].error.is_some());
}

/// Item 3: whatever happens while the yes waits for the main thread wins.
#[test]
fn a_yes_on_its_way_is_taken_back() {
    let undo: [(&str, fn(&Rig)); 8] = [
        ("stop", |r| r.core.capture_stop("p", "pg1")),
        ("a navigation", |r| commit(r, "")),
        ("a new document", |r| commit(r, "https://b.test/")),
        ("a blank document", |r| commit(r, "about:blank")),
        ("close", |r| r.core.close_page("p", "pg1").expect("close")),
        ("a switch away", |r| r.core.set_visible("p", false).expect("hide")),
        ("a minimised window", |r| r.fake.no_window.store(true, std::sync::atomic::Ordering::SeqCst)),
        ("revoke", |r| r.core.device_revoke("p", "meet.example.com", None, "microphone")),
    ];
    for (what, undo) in undo {
        let r = at(MEET);
        hold(&r);
        meet_wants(&r, 1, MIC);
        say(&r, "site");
        assert!(answers(&r).is_empty());
        undo(&r);
        main_thread(&r);
        assert_eq!(answers(&r), ["capture 1 false"], "{what}");
        assert!(r.core.state("p").pages.first().is_none_or(|p| p.capture.is_none()), "{what}");
    }
    let r = at(MEET);
    hold(&r);
    meet_wants(&r, 1, MIC);
    say(&r, "once");
    main_thread(&r);
    assert_eq!((answers(&r), using(&r)), (vec!["capture 1 true".to_string()], Some(MIC)), "and nothing happening is a yes");
}

/// Item 3: an agent cannot start while a yes is on its way either.
#[test]
fn an_agent_waits_for_a_yes_on_its_way() {
    let r = at("http://localhost:3000/");
    hold(&r);
    wants(&r, 1, MIC, origin("http", "localhost", 3000), origin("http", "localhost", 3000));
    say(&r, "once");
    for op in ["click", "resize", "app_key"] {
        assert_eq!(r.core.handle_request(&req(op, json!({ "ref": "e1", "device": "iPad", "chord": "Enter" })))["error"], "held_by_user", "{op}");
    }
}

/// Item 4.
#[test]
fn a_question_ends_with_a_blank_document_and_with_the_start_of_a_navigation() {
    for url in ["about:blank", ""] {
        let r = at(MEET);
        meet_wants(&r, 1, MIC);
        commit(&r, url);
        assert_eq!((answers(&r), asked(&r)), (vec!["capture 1 false".to_string()], None), "{url:?}");
    }
}

/// Item 5.
#[test]
fn time_runs_out_for_a_page_that_cannot_be_read() {
    let r = quick(60, 60);
    meet_wants(&r, 1, MIC);
    unread(&r);
    std::thread::sleep(Duration::from_millis(80));
    unread(&r);
    assert_eq!((answers(&r), asked(&r)), (vec!["capture 1 false".to_string()], None));
    meet_wants(&r, 2, MIC);
    say(&r, "once");
    level(&r, MIC);
    unread(&r);
    assert_eq!(stops(&r), 0);
    std::thread::sleep(Duration::from_millis(80));
    unread(&r);
    assert_eq!((stops(&r), using(&r)), (1, Some(MIC)));
    std::thread::sleep(Duration::from_millis(80));
    unread(&r);
    assert_eq!(r.fake.last("close_page").as_deref(), Some("close_page p pg1"), "and nobody can say it stopped");
}

/// Item 6.
#[test]
fn a_stop_that_does_not_work_stays_visible_and_closes_the_page() {
    for fails in [false, true] {
        let r = quick(60_000, 60_000);
        r.fake.stop_fails.store(fails, std::sync::atomic::Ordering::SeqCst);
        meet_wants(&r, 1, MIC);
        say(&r, "once");
        level(&r, MIC);
        r.core.capture_stop("p", "pg1");
        level(&r, MIC);
        assert_eq!(using(&r), Some(MIC));
        if !fails {
            sample(&r);
            assert!(r.fake.last("close_page").is_none(), "it gets a moment");
            std::thread::sleep(Duration::from_millis(80));
        }
        sample(&r);
        let page = r.core.state("p").pages[0].clone();
        assert_eq!((r.fake.last("close_page").as_deref(), page.capture, page.restored), (Some("close_page p pg1"), None, true), "fails={fails}");
        assert!(page.error.is_some_and(|e| e.reason.contains("could not stop the microphone")));
    }
}

/// Item 7.
#[test]
fn a_yes_is_worked_out_again_when_it_is_given() {
    let r = at(MEET);
    meet_wants(&r, 1, MIC);
    say(&r, "site");
    level(&r, NONE);
    commit(&r, MEET);
    level(&r, NONE);
    meet_wants(&r, 2, BOTH);
    assert_eq!(asked(&r).map(|a| a.devices), Some(CAM));
    r.core.device_revoke("p", "meet.example.com", None, "microphone");
    assert_eq!((answers(&r).last().map(String::as_str), asked(&r)), (Some("capture 2 false"), None), "revoking refuses what is still being asked");
    meet_wants(&r, 3, MIC);
    assert!(asked(&r).is_some());
    r.core.capture_stop("p", "pg1");
    assert_eq!((answers(&r).last().map(String::as_str), asked(&r)), (Some("capture 3 false"), None), "so does Stop");
}

/// Item 7: the saved yes was for a person's page; an agent touched it while the question was up.
#[test]
fn a_saved_yes_that_no_longer_counts_is_not_part_of_the_answer() {
    let r = at(MEET);
    meet_wants(&r, 1, MIC);
    say(&r, "site");
    commit(&r, MEET);
    level(&r, NONE);
    meet_wants(&r, 2, BOTH);
    lock(&r.core.grants).set("p", Vec::new());
    say(&r, "once");
    assert_eq!((answers(&r).last().map(String::as_str), using(&r)), (Some("capture 2 false"), None));
}

/// Item 8.
#[test]
fn revoke_finds_the_live_page_while_another_address_is_loading() {
    let r = at(MEET);
    meet_wants(&r, 1, MIC);
    say(&r, "site");
    level(&r, MIC);
    r.fake.mute_loads.store(true, std::sync::atomic::Ordering::SeqCst);
    r.core.navigate("p", "https://b.test/", None).expect("navigate");
    assert_eq!(r.core.state("p").url, "https://b.test/");
    r.core.device_revoke("p", "meet.example.com", None, "microphone");
    assert_eq!(stops(&r), 1);
}

/// Item 9.
#[test]
fn an_agents_resize_makes_the_reloaded_page_its_own() {
    let r = at(MEET);
    meet_wants(&r, 1, MIC);
    say(&r, "site");
    level(&r, MIC);
    level(&r, NONE);
    assert_eq!(r.core.handle_request(&req("resize", json!({ "device": "iPhone 15" })))["ok"], true);
    assert!(r.fake.last("script p pg1 location.reload()").is_some());
    meet_wants(&r, 2, MIC);
    assert_eq!(answers(&r).last().map(String::as_str), Some("capture 2 false"));
    // the person clicks while it reloads, and then it is there
    used(&r);
    commit(&r, MEET);
    meet_wants(&r, 3, MIC);
    assert!(asked(&r).is_some(), "the saved yes is not used in the document the agent loaded");
}

/// Item 10.
#[test]
fn a_minimised_or_hidden_window_is_not_on_screen() {
    let r = quick(60_000, 60);
    r.core.pop_out("p").expect("pop out");
    meet_wants(&r, 1, MIC);
    say(&r, "site");
    level(&r, MIC);
    look(&r, MIC, false);
    sample(&r);
    assert_eq!(stops(&r), 0);
    std::thread::sleep(Duration::from_millis(80));
    look(&r, MIC, false);
    sample(&r);
    assert_eq!(stops(&r), 1);
    look(&r, NONE, false);
    r.fake.no_window.store(true, std::sync::atomic::Ordering::SeqCst);
    meet_wants(&r, 2, MIC);
    assert_eq!(answers(&r).last().map(String::as_str), Some("capture 2 false"), "a saved yes does not work in the dark");
}

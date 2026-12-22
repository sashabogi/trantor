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
fn level(r: &Rig, now: Devices) { r.core.apply_page_event("p", "pg1", BackendEvent::Capturing(now)); }
fn answers(r: &Rig) -> Vec<String> { r.fake.calls().into_iter().filter(|c| c.starts_with("capture ")).collect() }
fn stops(r: &Rig) -> usize { r.fake.calls().iter().filter(|c| *c == "capture_stop p pg1").count() }
fn asked(r: &Rig) -> Option<Ask> { r.core.state("p").device_ask }
fn using(r: &Rig) -> Option<Devices> { r.core.state("p").pages[0].capture }
fn say(r: &Rig, choice: &str) { r.core.answer(&asked(r).expect("a question").id, choice).expect("answer"); }
fn commit(r: &Rig, url: &str) { r.core.apply_page_event("p", "pg1", BackendEvent::LoadStarted(url.into())); }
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
    assert_eq!((ask.host.as_str(), ask.kind.as_deref(), ask.page_host), ("meet.example.com", Some("microphone"), None));
    assert!(answers(&r).is_empty() && lock(&r.rec.asks).is_empty(), "nothing is decided, and agents' asks are not involved");
    say(&r, "once");
    assert_eq!((answers(&r), asked(&r), using(&r)), (vec!["capture 1 true".to_string()], None, Some(MIC)));
    meet_wants(&r, 2, MIC);
    assert_eq!(answers(&r).last().map(String::as_str), Some("capture 2 true"));
    assert!(r.core.permissions("p").is_empty());
    commit(&r, MEET);
    assert_eq!(using(&r), None);
    meet_wants(&r, 3, MIC);
    assert!(asked(&r).is_some(), "a new document asks again");
}

#[test]
fn a_no_is_a_no_and_an_unknown_choice_decides_nothing() {
    let r = at(MEET);
    meet_wants(&r, 1, BOTH);
    let ask = asked(&r).expect("asked");
    assert_eq!(ask.kind.as_deref(), Some("camera_microphone"));
    assert!(r.core.answer(&ask.id, "always").is_err());
    assert!(answers(&r).is_empty());
    say(&r, "deny");
    assert_eq!((answers(&r), using(&r)), (vec!["capture 1 false".to_string()], None));
    assert!(r.core.answer(&ask.id, "once").is_err(), "an old question cannot be answered late");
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
    assert_eq!(asked(&r).and_then(|a| a.kind).as_deref(), Some("camera"), "only the missing device is asked for");
    say(&r, "deny");
    // another port is another site
    wants(&r, 4, MIC, origin("https", "meet.example.com", 8443), origin("https", "meet.example.com", 8443));
    assert_eq!(asked(&r).map(|a| a.host).as_deref(), Some("meet.example.com:8443"));
    say(&r, "deny");
    assert_eq!(r.core.permissions("p"), vec![Permission { host: "meet.example.com".into(), rule: "site".into(), device: Some("microphone".into()), page_host: None }]);
    let before = stops(&r);
    r.core.device_revoke("p", "meet.example.com", None, "microphone");
    assert!(r.core.permissions("p").is_empty());
    assert_eq!((stops(&r), using(&r)), (before + 1, None), "taking it back stops the page that is using it");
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
    // the provisional start names no url and leaves the old document standing
    commit(&r, "");
    assert!(asked(&r).is_some());
    commit(&r, "https://b.test/");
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
    assert_eq!((stops(&r), using(&r)), (1, None));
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
    assert_eq!((stops(&r), using(&r)), (2, None), "a start without a yes is ended at once");
}

#[test]
fn stop_holds_until_a_person_uses_the_page_and_then_asks_even_a_remembered_site() {
    let r = at(MEET);
    meet_wants(&r, 1, MIC);
    say(&r, "site");
    level(&r, MIC);
    r.core.capture_stop("p", "pg1");
    assert_eq!((stops(&r), using(&r)), (1, None));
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
    level(&r, NONE);
    commit(&r, "http://localhost:3000/");
    set_eval(&r, |_| json!({ "ok": true, "name": "Join" }).to_string());
    assert_eq!(r.core.handle_request(&req("click", json!({ "ref": "e1" })))["ok"], true);
    wants(&r, 2, MIC, here(), here());
    std::thread::sleep(Duration::from_millis(120));
    assert!(r.core.state("p").driver.is_none());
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
    let id = asked(&r).expect("asked").id;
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

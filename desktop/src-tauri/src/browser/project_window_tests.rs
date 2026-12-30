use super::*;

#[test]
fn moving_a_workspace_hides_its_pages_and_reapplies_an_unchanged_rect() {
    let r = rig_at("http://localhost:3000/");
    r.core.open("other", Some("http://localhost:4000/".into()), R).expect("other project");
    lock(&r.fake.calls).clear();
    r.core.claim_workspace("p").expect("move");
    let calls = r.fake.calls();
    let hide = calls.iter().position(|c| c == "visible p pg1 false").expect("hidden before moving");
    let moved = calls.iter().position(|c| c == "claim p").expect("moved");
    assert!(hide < moved);
    assert!(!calls.iter().any(|c| c.starts_with("visible other ") && c.ends_with(" false")));
    r.core.set_visible("p", true).expect("shown before the new window placed it");
    assert!(!r.fake.calls().iter().any(|c| c == "visible p pg1 true"), "its place was in the other window");
    r.core.open("p", None, R).expect("reopen same geometry");
    assert!(r.fake.calls().iter().any(|c| c == "rect p pg1 10,20,800,500"));
    assert_eq!(r.core.state("p").pages.len(), 1);
}

#[test]
fn closing_a_workspace_preserves_pages_when_the_main_window_can_host_them() {
    let r = rig_at("http://localhost:3000/");
    r.core.release_workspace("p").expect("release");
    assert!(r.fake.exists("p"));
    assert!(!r.core.state("p").pages[0].restored);
    assert_eq!(r.fake.last("visible ").as_deref(), Some("visible p pg1 false"));
    r.core.claim_workspace("p").expect("reopen");
    r.core.open("p", None, R).expect("show browser");
    assert_eq!(r.core.state("p").pages.len(), 1);
}

#[test]
fn closing_last_workspace_is_recoverable_without_a_main_window() {
    let r = rig_at("http://localhost:3000/");
    r.fake.release_closes_pages.store(true, std::sync::atomic::Ordering::SeqCst);
    r.core.release_workspace("p").expect("release without main");
    assert!(!r.fake.exists("p"));
    assert!(r.core.state("p").pages[0].restored);
    r.core.claim_workspace("p").expect("new workspace");
    r.core.open("p", None, R).expect("restore page");
    assert!(r.fake.exists("p"));
    assert!(!r.core.state("p").pages[0].restored);
    assert_eq!(r.core.state("p").url, "http://localhost:3000/");
}

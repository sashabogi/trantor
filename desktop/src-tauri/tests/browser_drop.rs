// #16313: exercise WebKit's actual Finder registrations on AppKit's main thread.
#[cfg(target_os = "macos")]
#[path = "../src/browser/page_visibility.rs"]
mod page_visibility;

#[cfg(target_os = "macos")]
fn main() {
    use objc2::{msg_send, rc::Retained, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{NSApplication, NSView};
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_foundation::{NSSet, NSString};
    use objc2_web_kit::WKWebView;
    use page_visibility::PageVisibility;

    let mtm = MainThreadMarker::new().unwrap();
    let _app = NSApplication::sharedApplication(mtm);
    // SAFETY: both views are created and released on the AppKit main thread.
    let page = unsafe { WKWebView::new(mtm) };
    let chat = unsafe { WKWebView::new(mtm) };
    let frame = CGRect::new(CGPoint::new(371., 36.), CGSize::new(1136., 921.));
    chat.setFrame(CGRect::new(CGPoint::new(0., 0.), CGSize::new(1800., 1300.)));
    let parent = NSView::initWithFrame(NSView::alloc(mtm), chat.frame());
    parent.addSubview(&chat);
    parent.addSubview(&page);
    page.setFrame(frame);
    page_visibility::pin_to_pane(&page);
    let registered = |view: &NSView| {
        view.registeredDraggedTypes()
            .iter()
            .map(|t| t.to_string())
            .collect::<std::collections::BTreeSet<_>>()
    };
    let types = registered(&page);
    assert!(types.contains("NSFilenamesPboardType"));
    let hits = |x, y, view: &NSView| {
        parent
            .hitTest(CGPoint::new(x, y))
            .unwrap()
            .isDescendantOf(view)
    };
    // AppKit's own search for a drop target. WebKit answers it for its whole frame, also for a page
    // that is hidden and registered for nothing, so only the order of the views decides (#18075).
    let drop_lands_on = |x: f64, y: f64, view: &NSView| {
        let mut point = CGPoint::new(x, y);
        let files = NSSet::from_retained_slice(&[NSString::from_str("NSFilenamesPboardType")]);
        // SAFETY: a private AppKit method, used by this test only, with the types it expects.
        let target: Option<Retained<NSView>> = unsafe { msg_send![&*parent, _hitTest: &mut point, dragTypes: &*files] };
        target.is_some_and(|target| target.isDescendantOf(view))
    };
    let mut visibility = PageVisibility::default();
    for _ in 0..2 {
        visibility.apply(&page, false, false);
        assert!(page.isHidden());
        assert_eq!(
            page.registeredDraggedTypes().len(),
            0,
            "hidden page still accepts drops"
        );
        assert_eq!(registered(&chat), types);
        assert!(hits(1218., 157., &chat));
        assert!(drop_lands_on(1218., 157., &chat), "a hidden page takes the drop meant for the chat");
        assert_eq!(page.frame(), frame, "a hidden page keeps its place and size");
        visibility.apply(&page, false, false);
        visibility.apply(&page, true, false);
        assert!(drop_lands_on(1218., 157., &page) && drop_lands_on(1600., 157., &chat));
        assert!(!page.isHidden());
        assert_eq!(registered(&page), types);
        assert!(hits(1218., 157., &page));
        assert!(hits(1600., 157., &chat));
        assert_eq!(page.frame(), frame);
    }
    // Moved to another window, a hidden page is on top again until it is restacked.
    visibility.apply(&page, false, false);
    parent.addSubview(&page);
    assert!(!drop_lands_on(1218., 157., &chat));
    page_visibility::restack(&page, false);
    assert!(drop_lands_on(1218., 157., &chat));
    // A popped out browser has no app webview: a second tab, and a toolbar whose menu hangs over the page.
    chat.removeFromSuperview();
    let other = unsafe { WKWebView::new(mtm) };
    let bar = unsafe { WKWebView::new(mtm) };
    other.setFrame(frame);
    bar.setFrame(CGRect::new(CGPoint::new(0., 900.), CGSize::new(1800., 400.)));
    parent.addSubview(&other);
    parent.addSubview(&bar);
    PageVisibility::default().apply(&other, false, true);
    visibility.apply(&page, true, true);
    assert!(drop_lands_on(1218., 157., &page), "a hidden tab takes the drop meant for the shown one");
    assert!(hits(1218., 940., &bar), "a shown page covers the toolbar");
    // In a small window the open menu fills all of it, and picking a tab in it shows a page.
    visibility.apply(&page, false, true);
    bar.setFrame(parent.bounds());
    visibility.apply(&page, true, true);
    assert!(hits(1218., 157., &bar), "a shown page covers the open menu");
    other.removeFromSuperview();
    bar.removeFromSuperview();
    parent.addSubview(&chat);
    visibility.apply(&page, true, false);
    assert!(drop_lands_on(1218., 157., &page), "a page back in the workspace stays under the app");
    parent.setFrameSize(CGSize::new(1800., 1100.));
    assert_eq!(page.frame().origin.y, frame.origin.y - 200.);
    assert_eq!(page.frame().size, frame.size);
    assert_eq!(page.frame().origin.x, frame.origin.x);
    assert!(hits(1218., 800., &chat));
}

#[cfg(not(target_os = "macos"))]
fn main() {}

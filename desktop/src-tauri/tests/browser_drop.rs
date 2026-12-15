// #16313: exercise WebKit's actual Finder registrations on AppKit's main thread.
#[cfg(target_os = "macos")]
#[path = "../src/browser/page_visibility.rs"]
mod page_visibility;

#[cfg(target_os = "macos")]
fn main() {
    use objc2::{MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{NSApplication, NSView};
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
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
    let mut visibility = PageVisibility::default();
    for _ in 0..2 {
        visibility.apply(&page, false);
        assert!(page.isHidden());
        assert_eq!(
            page.registeredDraggedTypes().len(),
            0,
            "hidden page still accepts drops"
        );
        assert_eq!(registered(&chat), types);
        assert!(hits(1218., 157., &chat));
        visibility.apply(&page, false);
        visibility.apply(&page, true);
        assert!(!page.isHidden());
        assert_eq!(registered(&page), types);
        assert!(hits(1218., 157., &page));
        assert!(hits(1600., 157., &chat));
        assert_eq!(page.frame(), frame);
    }
    parent.setFrameSize(CGSize::new(1800., 1100.));
    assert_eq!(page.frame().origin.y, frame.origin.y - 200.);
    assert_eq!(page.frame().size, frame.size);
    assert_eq!(page.frame().origin.x, frame.origin.x);
    assert!(hits(1218., 800., &chat));
}

#[cfg(not(target_os = "macos"))]
fn main() {}

// #16313: exercise WebKit's actual Finder registrations on AppKit's main thread.
#[cfg(target_os = "macos")]
#[path = "../src/browser/page_visibility.rs"]
mod page_visibility;

#[cfg(target_os = "macos")]
fn main() {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_web_kit::WKWebView;
    use page_visibility::PageVisibility;

    let mtm = MainThreadMarker::new().unwrap();
    let _app = NSApplication::sharedApplication(mtm);
    // SAFETY: both views are created and released on the AppKit main thread.
    let page = unsafe { WKWebView::new(mtm) };
    let chat = unsafe { WKWebView::new(mtm) };
    let frame = CGRect::new(CGPoint::new(371., 36.), CGSize::new(1136., 921.));
    page.setFrame(frame);
    let types = page.registeredDraggedTypes();
    assert!(types.iter().any(|t| t.to_string() == "NSFilenamesPboardType"));
    let mut visibility = PageVisibility::default();
    for _ in 0..2 {
        visibility.apply(&page, false);
        assert!(page.isHidden());
        assert_eq!(page.registeredDraggedTypes().len(), 0, "hidden page still accepts drops");
        assert_eq!(chat.registeredDraggedTypes(), types);
        visibility.apply(&page, false);
        visibility.apply(&page, true);
        assert!(!page.isHidden());
        assert_eq!(page.registeredDraggedTypes(), types);
        assert_eq!(page.frame(), frame);
    }
}

#[cfg(not(target_os = "macos"))]
fn main() {}

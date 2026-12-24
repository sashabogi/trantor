use objc2_app_kit::{NSAutoresizingMaskOptions, NSView, NSWindowOrderingMode};
use objc2_foundation::{NSArray, NSString};

/// Keep the DOM's top-left anchor during a window resize, including after a
/// pop-out returns. An empty mask pins to the bottom in AppKit coordinates.
pub fn pin_to_pane(view: &NSView) {
    view.setAutoresizingMask(NSAutoresizingMaskOptions::ViewMinYMargin);
}

/// #16313: Wry's setHidden leaves the WKWebView registered for Finder drags
/// over its last frame. Keep each page's own types while it is hidden.
/// Not registering is not enough (#18075): WebKit answers AppKit's search for a drop target for its
/// whole frame, hidden or not. So a hidden page also stands behind the app's own webview.
#[derive(Default)]
pub struct PageVisibility {
    drag_types: Option<Vec<String>>,
}

impl PageVisibility {
    pub fn apply(&mut self, view: &NSView, visible: bool, popped_out: bool) {
        if visible {
            view.setHidden(false);
            if let Some(types) = self.drag_types.take() {
                let names = types
                    .iter()
                    .map(|name| NSString::from_str(name))
                    .collect::<Vec<_>>();
                view.registerForDraggedTypes(&NSArray::from_retained_slice(&names));
            }
        } else {
            self.drag_types.get_or_insert_with(|| {
                view.registeredDraggedTypes()
                    .iter()
                    .map(|name| name.to_string())
                    .collect()
            });
            view.unregisterDraggedTypes();
            view.setHidden(true);
        }
        restack(view, popped_out);
    }
}

/// A move to another window puts a page on top of everything there, so call this after one too.
/// A hidden page goes to the bottom. A shown one goes above the hidden pages and, in the workspace,
/// above the app's webview. A popped out browser has no app webview, only its toolbar: an open menu
/// can make that as large as the window, and the page stays under it.
pub fn restack(view: &NSView, popped_out: bool) {
    // SAFETY: called on the AppKit main thread, where both views live.
    let Some(parent) = (unsafe { view.superview() }) else { return };
    if view.isHidden() {
        parent.addSubview_positioned_relativeTo(view, NSWindowOrderingMode::Below, None);
        return;
    }
    let whole = parent.bounds().size;
    let under = parent.subviews().iter().filter(|sibling| {
        let size = sibling.frame().size;
        !std::ptr::eq(&**sibling, view)
            && (sibling.isHidden() || (!popped_out && size.width >= whole.width && size.height >= whole.height))
    }).last();
    if let Some(sibling) = under {
        parent.addSubview_positioned_relativeTo(view, NSWindowOrderingMode::Above, Some(&sibling));
    }
}

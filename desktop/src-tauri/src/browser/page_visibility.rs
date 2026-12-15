use objc2_app_kit::{NSAutoresizingMaskOptions, NSView};
use objc2_foundation::{NSArray, NSString};

/// Keep the DOM's top-left anchor during a window resize, including after a
/// pop-out returns. An empty mask pins to the bottom in AppKit coordinates.
pub fn pin_to_pane(view: &NSView) {
    view.setAutoresizingMask(NSAutoresizingMaskOptions::ViewMinYMargin);
}

/// #16313: Wry's setHidden leaves the WKWebView registered for Finder drags
/// over its last frame. Keep each page's own types while it is hidden.
#[derive(Default)]
pub struct PageVisibility {
    drag_types: Option<Vec<String>>,
}

impl PageVisibility {
    pub fn apply(&mut self, view: &NSView, visible: bool) {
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
    }
}

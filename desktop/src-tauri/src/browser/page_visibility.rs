use objc2_app_kit::NSView;

#[derive(Default)]
pub struct PageVisibility;

impl PageVisibility {
    pub fn apply(&mut self, view: &NSView, visible: bool) {
        view.setHidden(!visible);
    }
}

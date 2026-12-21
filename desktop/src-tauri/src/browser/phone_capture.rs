//! Separate pages keep phone capture from navigating the operator's browser.
use super::{core::{Backend, PageSpec}, types::{BackendEvent, Rect}, make_backend};
use std::{collections::HashMap, sync::{Arc, Mutex}};

#[derive(Clone, Copy, PartialEq)]
enum Load { Loading, Ready, Failed }
type Pages = Arc<Mutex<HashMap<(String, String), Load>>>;
pub(crate) struct PhoneCapture {
    backend: Arc<dyn Backend>,
    pages: Pages,
}
impl PhoneCapture {
    pub(crate) fn new(app: &tauri::AppHandle) -> Self {
        Self::from_backend(make_backend(app))
    }

    fn from_backend(backend: Arc<dyn Backend>) -> Self {
        let pages: Pages = Arc::new(Mutex::new(HashMap::new()));
        let readiness = pages.clone();
        backend.set_sink(Arc::new(move |project, page, event| {
            let ready = match event {
                BackendEvent::LoadFinished(_) => Some(Load::Ready),
                BackendEvent::LoadStarted(_) => Some(Load::Loading),
                BackendEvent::LoadFailed(_) => Some(Load::Failed),
                _ => None,
            };
            if let Some(ready) = ready {
                if let Some(value) = crate::lock_or_recover(&readiness).get_mut(&(project.into(), page.into())) { *value = ready; }
            }
        }));
        Self { backend, pages }
    }

    pub(crate) fn capture(&self, project: &str, id: &str, url: &str) -> Result<Option<(u64, Vec<u8>)>, String> {
        let key = (project.to_string(), id.to_string());
        let ready = crate::lock_or_recover(&self.pages).get(&key).copied();
        if ready.is_none() {
            crate::lock_or_recover(&self.pages).insert(key.clone(), Load::Loading);
            let spec = PageSpec { rect: Rect { x: -1200.0, y: 0.0, w: 1024.0, h: 768.0 }, visible: false, ua: String::new(), popup: false, zoom: 1.0 };
            if let Err(error) = self.backend.open_page(project, id, url, spec) {
                crate::lock_or_recover(&self.pages).remove(&key);
                return Err(error.message);
            }
            return Ok(None);
        }
        if ready == Some(Load::Failed) {
            crate::lock_or_recover(&self.pages).insert(key.clone(), Load::Loading);
            if let Err(error) = self.backend.navigate(project, id, url) {
                crate::lock_or_recover(&self.pages).insert(key, Load::Failed);
                return Err(error.message);
            }
            return Ok(None);
        }
        if ready != Some(Load::Ready) { return Ok(None); }
        for width in [None, Some(768.0), Some(512.0), Some(256.0)] {
            if let Some(w) = width {
                self.backend.set_rect(project, id, Rect { x: -1200.0, y: 0.0, w, h: w * 0.75 }).map_err(|e| e.message)?;
            }
            let captured = crate::phone_publish::now();
            let png = self.backend.snapshot(project, id, None).map_err(|e| e.message)?;
            if png.len() <= 2 * 1024 * 1024 { return Ok(Some((captured, png))); }
        }
        Err("phone snapshot exceeds 2 MiB at the minimum viewport".into())
    }

    pub(crate) fn close(&self, project: &str, id: &str) {
        crate::lock_or_recover(&self.pages).remove(&(project.into(), id.into()));
        if let Err(error) = self.backend.close_page(project, id) { eprintln!("phone page close: {}", error.message); }
    }
}

#[cfg(test)]
#[path = "phone_capture_tests.rs"]
mod tests;

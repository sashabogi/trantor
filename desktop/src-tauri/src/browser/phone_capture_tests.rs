use super::*;
use crate::browser::{core::Sink, types::*};
use std::time::Duration;
#[derive(Default)]
struct Fake {
    sink: Mutex<Option<Sink>>,
    opened: Mutex<Vec<(String, String)>>,
    shots: Mutex<Vec<(String, String)>>,
    large: std::sync::atomic::AtomicBool,
    widths: Mutex<Vec<f64>>,
}
fn no<T>() -> BrowserResult<T> { Err(BrowserError::new("unsupported", "unused fake operation")) }
impl Backend for Fake {
    fn set_sink(&self, sink: Sink) { *self.sink.lock().unwrap() = Some(sink); }
    fn open_page(&self, project: &str, id: &str, url: &str, spec: PageSpec) -> BrowserResult<()> {
        assert!(!spec.visible);
        assert_eq!(spec.rect.w, 1024.0);
        self.opened.lock().unwrap().push((project.into(), id.into()));
        if let Some(sink) = self.sink.lock().unwrap().as_ref() { sink(project, id, BackendEvent::LoadFinished(url.into())); }
        Ok(())
    }
    fn set_rect(&self, _: &str, _: &str, rect: Rect) -> BrowserResult<()> {
        self.widths.lock().unwrap().push(rect.w);
        self.large.store(false, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }
    fn set_visible(&self, _: &str, _: &str, _: bool) -> BrowserResult<()> {
        no()
    }
    fn navigate(&self, project: &str, id: &str, url: &str) -> BrowserResult<()> {
        if let Some(sink) = self.sink.lock().unwrap().as_ref() { sink(project, id, BackendEvent::LoadFinished(url.into())); }
        Ok(())
    }
    fn eval(&self, _: &str, _: &str, _: &str, _: Duration) -> BrowserResult<String> {
        no()
    }
    fn run_script(&self, _: &str, _: &str, _: &str) -> BrowserResult<()> {
        no()
    }
    fn history(&self, _: &str, _: &str) -> (bool, bool) {
        (false, false)
    }
    fn snapshot(&self, project: &str, id: &str, _: Option<Rect>) -> BrowserResult<Vec<u8>> {
        self.shots.lock().unwrap().push((project.into(), id.into()));
        if self.large.load(std::sync::atomic::Ordering::SeqCst) { return Ok(vec![0; 2 * 1024 * 1024 + 1]); }
        Ok(b"\x89PNG\r\n\x1a\nframe".to_vec())
    }
    fn pop_out(&self, _: &str, _: Option<Rect>) -> BrowserResult<()> {
        no()
    }
    fn put_back(&self, _: &str, _: Rect) -> BrowserResult<Option<Rect>> {
        no()
    }
    fn set_bar_height(&self, _: &str, _: f64) -> BrowserResult<()> {
        no()
    }
    fn close_page(&self, project: &str, id: &str) -> BrowserResult<Option<Rect>> {
        self.opened.lock().unwrap().retain(|p| p != &(project.into(), id.into()));
        Ok(None)
    }
    fn set_zoom(&self, _: &str, _: &str, _: f64) -> BrowserResult<()> {
        no()
    }
    fn find(&self, _: &str, _: &str, _: &str, _: bool) -> BrowserResult<bool> {
        no()
    }
    fn find_clear(&self, _: &str, _: &str) -> BrowserResult<()> {
        no()
    }
    fn inspect(&self, _: &str, _: &str) -> BrowserResult<()> {
        no()
    }
    fn set_user_agent(&self, _: &str, _: &str, _: &str) -> BrowserResult<()> {
        no()
    }
    fn clear_storage(&self, _: &str) -> BrowserResult<()> {
        no()
    }
}

#[test]
fn phone_capture_waits_for_load_and_keeps_targets_separate() {
    let backend = Arc::new(Fake::default());
    let capture = PhoneCapture::from_backend(backend.clone());
    assert!(capture.capture("demo", "phone-a", "http://localhost:3000/").unwrap().is_none());
    assert!(capture.capture("demo", "phone-b", "http://localhost:4000/").unwrap().is_none());
    let (time, png) = capture.capture("demo", "phone-a", "http://localhost:3000/").unwrap().unwrap();
    assert!(time <= crate::phone_publish::now());
    assert!(png.starts_with(b"\x89PNG"));
    assert_eq!(*backend.shots.lock().unwrap(), vec![("demo".into(), "phone-a".into())]);
    capture.close("demo", "phone-a");
    assert_eq!(*backend.opened.lock().unwrap(), vec![("demo".into(), "phone-b".into())]);
}

#[test]
fn phone_capture_retries_failed_loads_and_reduces_oversized_frames() {
    let backend = Arc::new(Fake::default());
    let capture = PhoneCapture::from_backend(backend.clone());
    capture.capture("demo", "phone-a", "http://localhost:3000/").unwrap();
    capture.pages.lock().unwrap().insert(("demo".into(), "phone-a".into()), Load::Failed);
    assert!(capture.capture("demo", "phone-a", "http://localhost:3000/").unwrap().is_none());
    backend.large.store(true, std::sync::atomic::Ordering::SeqCst);
    let (_, png) = capture.capture("demo", "phone-a", "http://localhost:3000/").unwrap().unwrap();
    assert!(png.len() <= 2 * 1024 * 1024);
    assert_eq!(*backend.widths.lock().unwrap(), vec![768.0]);
}

use super::*;
use std::sync::mpsc;

const STARTUP_LIMIT: Duration = Duration::from_secs(10);
const FAILED: &str = "The terminal could not connect. Please try again.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Arrival { Frame, Busy, Ended }

#[derive(Default)]
struct StartupOutput {
    bytes: Vec<u8>,
    live: bool,
    refused: bool,
}

impl StartupOutput {
    fn accept(&mut self, bytes: Vec<u8>, sink: &ByteSink) -> Option<Arrival> {
        if self.refused { return None; }
        if self.live { sink(bytes); return None; }
        self.bytes.extend(bytes);
        let text = String::from_utf8_lossy(&self.bytes);
        // Herdr emits setup escapes before asking the server to attach. Only its first
        // completed synchronized screen update proves the server accepted the stream.
        if text.contains("\x1b[?2026h") && text.contains("\x1b[?2026l") {
            self.live = true;
            sink(std::mem::take(&mut self.bytes));
            return Some(Arrival::Frame);
        }
        if text.contains("terminal attach failed:") && text.contains("has a read in progress; retry") {
            self.refused = true;
            self.bytes.clear();
            return Some(Arrival::Busy);
        }
        if self.bytes.len() > 1024 * 1024 {
            self.refused = true;
            self.bytes.clear();
            return Some(Arrival::Ended);
        }
        None
    }
}

impl TerminalManager {
    pub(super) fn attach_checked(
        &self,
        target: &str,
        command: impl Fn() -> CommandBuilder,
        size: PtySize,
        sink: ByteSink,
    ) -> Result<u64, String> {
        let gate = self.gate(target);
        let _held = crate::lock_or_recover(&gate);
        let previous = crate::lock_or_recover(&self.targets).remove(target);
        if let Some(sub) = previous { self.end(sub)?; }
        let deadline = Instant::now() + STARTUP_LIMIT;
        let mut delay = Duration::from_millis(100);
        let mut refusals = 0;
        loop {
            let (send, receive) = mpsc::channel();
            let ended = send.clone();
            let output = Arc::new(Mutex::new(StartupOutput::default()));
            let next_output = Arc::clone(&output);
            let next_sink = Arc::clone(&sink);
            let sub = self.attach_session(Some(target.to_owned()), command(), size,
                Arc::new(move |bytes| {
                    if let Some(arrival) = crate::lock_or_recover(&next_output).accept(bytes, &next_sink) {
                        let _ = send.send(arrival);
                    }
                }), Some(Arc::new(move |_, _| { let _ = ended.send(Arrival::Ended); })))?;
            let arrival = receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).ok();
            if arrival == Some(Arrival::Frame) {
                crate::lock_or_recover(&self.targets).insert(target.to_owned(), sub);
                let _ = crate::changes::app_log(format!("terminal attach {target}: connected after {refusals} read refusals"));
                return Ok(sub);
            }
            crate::lock_or_recover(&output).refused = true;
            self.end(sub)?;
            if arrival == Some(Arrival::Busy) {
                refusals += 1;
                let remaining = deadline.saturating_duration_since(Instant::now());
                let wait = delay.min(remaining);
                let _ = crate::changes::app_log(format!("terminal attach {target}: read refusal {refusals}; retry in {} ms", wait.as_millis()));
                thread::sleep(wait);
                delay = delay.saturating_mul(2);
                if Instant::now() < deadline { continue; }
            }
            let _ = crate::changes::app_log(format!("terminal attach {target}: stopped after {refusals} read refusals; result={arrival:?}"));
            let output = crate::lock_or_recover(&output);
            if String::from_utf8_lossy(&output.bytes).contains("agent_not_found") {
                return Err("agent_not_found".into());
            }
            return Err(FAILED.into());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_refusal_after_setup_is_never_terminal_output() {
        let sink: ByteSink = Arc::new(|_| panic!("refusal reached the terminal"));
        let mut output = StartupOutput::default();
        assert_eq!(output.accept(b"\x1b[?1049hherdr: server shut down: terminal attach failed: terminal t has a read ".to_vec(), &sink), None);
        assert_eq!(output.accept(b"in progress; retry\r\n".to_vec(), &sink), Some(Arrival::Busy));
        assert_eq!(output.accept(b"cleanup".to_vec(), &sink), None);
    }

    #[test]
    fn setup_is_not_success_and_the_first_frame_is_preserved() {
        let (send, receive) = mpsc::channel();
        let sink: ByteSink = Arc::new(move |bytes| { send.send(bytes).unwrap(); });
        let mut output = StartupOutput::default();
        assert_eq!(output.accept(b"\x1b[?1049h".to_vec(), &sink), None);
        assert!(receive.try_recv().is_err());
        assert_eq!(output.accept(b"\x1b[?2026hhello\x1b[?2026".to_vec(), &sink), None);
        assert_eq!(output.accept(b"l".to_vec(), &sink), Some(Arrival::Frame));
        assert_eq!(receive.recv().unwrap(), b"\x1b[?1049h\x1b[?2026hhello\x1b[?2026l");
        output.accept(b"next".to_vec(), &sink);
        assert_eq!(receive.recv().unwrap(), b"next");
    }

    #[test]
    fn a_diagnostic_inside_a_live_screen_is_not_an_attach_refusal() {
        let sink: ByteSink = Arc::new(|_| {});
        let mut output = StartupOutput::default();
        assert_eq!(output.accept(b"\x1b[?2026hterminal attach failed: terminal t has a read in progress; retry\x1b[?2026l".to_vec(), &sink), Some(Arrival::Frame));
    }

    #[test]
    fn repeated_read_refusals_stop_at_the_deadline_without_rendering_them() {
        let manager = TerminalManager::default();
        let attempts = std::sync::atomic::AtomicUsize::new(0);
        let start = Instant::now();
        let error = manager.attach_checked("fake-exhaust:p1", || {
            attempts.fetch_add(1, Ordering::SeqCst);
            let mut cmd = CommandBuilder::new("/bin/sh");
            cmd.args(["-c", "printf 'herdr: terminal attach failed: terminal t has a read in progress; retry\\n'; exit 1"]);
            cmd
        }, SHELL_SIZE, Arc::new(|_| panic!("refusal reached the terminal"))).unwrap_err();
        assert_eq!(error, FAILED);
        assert!(start.elapsed() >= STARTUP_LIMIT);
        assert!(start.elapsed() < STARTUP_LIMIT + Duration::from_secs(1));
        assert!(attempts.load(Ordering::SeqCst) >= 6);
        assert_eq!(manager.target_count(), 0);
        assert!(crate::lock_or_recover(&manager.sessions).is_empty());
    }

    #[test]
    fn attach_waits_until_an_app_read_releases_its_pane() {
        let manager = TerminalManager::default();
        let worker = manager.clone();
        let gate = crate::pane_access::gate("fake-owned:p1");
        let held = crate::lock_or_recover(&gate);
        let (send, receive) = mpsc::channel();
        let join = thread::spawn(move || {
            let sub = worker.attach_checked("fake-owned:p1", || {
                let mut cmd = CommandBuilder::new("/bin/sh");
                cmd.args(["-c", "printf '\\033[?2026hready\\033[?2026l'; exec sleep 30"]);
                cmd
            }, SHELL_SIZE, Arc::new(|_| {}));
            send.send(sub).unwrap();
        });
        assert!(receive.recv_timeout(Duration::from_millis(100)).is_err());
        drop(held);
        let sub = receive.recv_timeout(Duration::from_secs(2)).unwrap().unwrap();
        join.join().unwrap();
        assert!(manager.detach(sub).unwrap().reaped);
    }

    #[test]
    fn fake_herdr_refuses_twice_then_streams_and_releases_the_pane() {
        let template = std::env::temp_dir().join("trantor-attach-XXXXXX");
        let mut template = std::ffi::CString::new(template.to_str().unwrap()).unwrap().into_bytes_with_nul();
        // SAFETY: mkdtemp receives a writable, NUL-terminated template with six trailing Xs.
        assert!(!unsafe { libc::mkdtemp(template.as_mut_ptr().cast()) }.is_null());
        let dir = std::path::PathBuf::from(std::ffi::CStr::from_bytes_with_nul(&template).unwrap().to_str().unwrap());
        let count = dir.as_path().join("attempts");
        let manager = TerminalManager::default();
        let (send, receive) = mpsc::channel();
        let path = count.to_string_lossy();
        let script = format!("n=$(cat '{path}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '{path}'; if [ $n -le 2 ]; then printf 'herdr: server shut down: terminal attach failed: terminal t has a read in progress; retry\\n'; exit 1; fi; printf '\\033[?2026hready\\033[?2026l'; exec sleep 30");
        let start = Instant::now();
        let sub = manager.attach_checked("fake-retry:p1", || {
            let mut cmd = CommandBuilder::new("/bin/sh");
            cmd.args(["-c", &script]);
            cmd.env("HOME", dir.as_path());
            cmd
        }, SHELL_SIZE, Arc::new(move |bytes| { send.send(bytes).unwrap(); })).unwrap();
        assert!(start.elapsed() >= Duration::from_millis(300));
        assert_eq!(std::fs::read_to_string(count).unwrap().trim(), "3");
        let bytes = receive.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(String::from_utf8_lossy(&bytes).contains("ready"));
        assert!(!String::from_utf8_lossy(&bytes).contains("has a read in progress"));
        assert!(crate::pane_access::gate("fake-retry:p1").try_lock().is_ok());
        assert!(manager.detach(sub).unwrap().reaped);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

//! The main thread's stack, taken from outside by macOS's own `sample`: a hung thread cannot
//! report itself, and reading symbols takes that tool some seconds.
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const LINES: usize = 120;
const WIDTH: usize = 200;

pub(crate) struct Recording {
    child: Child,
    file: PathBuf,
}

impl Recording {
    pub(crate) fn start(pid: u32, file: PathBuf) -> std::io::Result<Self> {
        let mut command = Command::new("/usr/bin/sample");
        command.args([&pid.to_string(), "1", "100", "-file"]).arg(&file);
        Self::with(command, file)
    }

    fn with(mut command: Command, file: PathBuf) -> std::io::Result<Self> {
        let child = command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        Ok(Self { child, file })
    }

    /// Waits at most `wait` for the recording. The error says why there is none.
    pub(crate) fn finish(mut self, wait: Duration) -> Result<String, String> {
        let deadline = Instant::now() + wait;
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(100));
                }
                Ok(None) => return Err("the recording was not ready in time".into()),
                Err(error) => return Err(error.to_string()),
            }
        }
        let report = std::fs::read_to_string(&self.file).map_err(|error| error.to_string())?;
        main_thread(&report).ok_or_else(|| "the recording has no main thread".into())
    }
}

impl Drop for Recording {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_file(&self.file);
    }
}

/// The main thread's part of a `sample` report, without its tree drawing.
fn main_thread(report: &str) -> Option<String> {
    let is_thread = |line: &str| {
        let mut words = line.split_whitespace();
        words.next().is_some_and(|w| w.bytes().all(|b| b.is_ascii_digit()))
            && words.next().is_some_and(|w| w.starts_with("Thread_"))
    };
    let mut lines = report
        .lines()
        .skip_while(|line| !(is_thread(line) && line.contains("com.apple.main-thread")));
    let first = lines.next()?;
    let stack: Vec<String> = std::iter::once(first)
        .chain(lines.take_while(|line| !line.trim().is_empty() && !is_thread(line)))
        .take(LINES)
        .map(|line| {
            let frame = line.trim_start_matches([' ', '+', '!', ':', '|']);
            format!("    {}", frame.chars().take(WIDTH).collect::<String>())
        })
        .collect();
    Some(stack.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const REPORT: &str = "Sampling process 9898 for 1 second
Call graph:
    7 Thread_22   DispatchQueue_1: com.apple.main-thread  (serial)
    + 7 start  (in dyld) + 6652  [0x192120ff0]
    +   4 desktop_lib::panes::pane_agent  (in Trantor) + 60  [0x105073778]
    +   ! 4 __recvfrom  (in libsystem_kernel.dylib) + 8  [0x1921b53c8]
    +   3 mach_msg2_trap  (in libsystem_kernel.dylib) + 8  [0x1921b0c20]
    7 Thread_23: tokio-runtime-worker
    + 7 thread_start  (in libsystem_pthread.dylib) + 8  [0x1]

Total number in stack
";

    fn scratch(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("trantor-hang-{name}-{}", std::process::id()))
    }

    #[test]
    fn only_the_main_thread_is_kept() {
        let stack = main_thread(REPORT).unwrap();
        assert_eq!(stack.lines().count(), 5);
        assert!(stack.starts_with("    7 Thread_22"));
        assert!(stack.contains("\n    4 __recvfrom  (in libsystem_kernel.dylib)"));
        assert!(!stack.contains("tokio"));
        assert_eq!(main_thread("no threads here"), None);
    }

    #[test]
    fn a_finished_recording_is_read_and_its_file_removed() {
        let file = scratch("done");
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "printf %s \"$1\" > \"$2\"", "sh", REPORT]).arg(&file);
        let recording = Recording::with(command, file.clone()).unwrap();
        assert!(recording.finish(Duration::from_secs(20)).unwrap().contains("pane_agent"));
        assert!(!file.exists());
    }

    #[test]
    fn a_stuck_recorder_does_not_hold_up_the_relaunch() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "exec sleep 600"]);
        let recording = Recording::with(command, scratch("stuck")).unwrap();
        assert!(recording.finish(Duration::from_millis(50)).unwrap_err().contains("in time"));
    }
}

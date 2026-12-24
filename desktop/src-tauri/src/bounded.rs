//! `Command::output` waits for ever and says nothing. A read gets a time limit; a change gets as
//! long as it needs, and the window is told (#16846).
use std::io::Read;
use std::process::{Child, Command, ExitStatus, Output, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

/// herdr answers from memory, or not at all.
pub(crate) const HERDR: Duration = Duration::from_secs(10);
/// A CLI, git, ps, ssh or sqlite read on a busy Mac.
pub(crate) const READ: Duration = Duration::from_secs(30);

pub(crate) trait Bounded {
    /// Only for a command that reads: after `limit` the child is killed and the error says so.
    fn output_within(&mut self, limit: Duration) -> std::io::Result<Output>;
    /// For a command that changes something: it is never stopped. When it takes long the window
    /// says "Still" and `doing`, and the caller gets the real result when it comes.
    fn output_at_last(&mut self, doing: &str) -> std::io::Result<Output>;
    fn status_within(&mut self, limit: Duration) -> std::io::Result<ExitStatus>;
}

impl Bounded for Command {
    fn output_within(&mut self, limit: Duration) -> std::io::Result<Output> {
        let child = self
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        collect(child, limit)
    }

    fn output_at_last(&mut self, doing: &str) -> std::io::Result<Output> {
        let _work = crate::slow_work::begin(doing);
        self.output()
    }

    fn status_within(&mut self, limit: Duration) -> std::io::Result<ExitStatus> {
        ended(&mut self.spawn()?, Instant::now() + limit, limit)
    }
}

/// `wait_with_output` with a limit, for a child whose input the caller has written.
pub(crate) fn collect(mut child: Child, limit: Duration) -> std::io::Result<Output> {
    let deadline = Instant::now() + limit;
    let stdout = child.stdout.take().map(reader);
    let stderr = child.stderr.take().map(reader);
    let status = ended(&mut child, deadline, limit)?;
    // Something the child started may still hold the pipe, so the end of it has a limit too.
    let rest = |pipe: Option<Receiver<Vec<u8>>>| match pipe {
        Some(pipe) => pipe
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|_| too_late(limit)),
        None => Ok(Vec::new()),
    };
    Ok(Output { status, stdout: rest(stdout)?, stderr: rest(stderr)? })
}

fn reader(mut pipe: impl Read + Send + 'static) -> Receiver<Vec<u8>> {
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let mut all = Vec::new();
        let _ = pipe.read_to_end(&mut all);
        let _ = send.send(all);
    });
    receive
}

fn ended(child: &mut Child, deadline: Instant, limit: Duration) -> std::io::Result<ExitStatus> {
    let mut pause = Duration::from_millis(1);
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(too_late(limit));
        }
        std::thread::sleep(pause);
        pause = (pause * 2).min(Duration::from_millis(20));
    }
}

fn too_late(limit: Duration) -> std::io::Error {
    let text = format!("no answer within {} seconds", limit.as_secs());
    std::io::Error::new(std::io::ErrorKind::TimedOut, text)
}

#[cfg(test)]
#[path = "bounded_tests.rs"]
mod tests;

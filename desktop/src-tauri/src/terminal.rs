#[path = "terminal_startup.rs"]
mod startup;
use crate::bounded::Bounded as _;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, State};

const fn pty_size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols,
        rows,
        pixel_width: 0,
        pixel_height: 0,
    }
}

const SHELL_SIZE: PtySize = pty_size(80, 24);
const DETACH_REAP_TIMEOUT: Duration = Duration::from_secs(2);
/// #14637: the stored killer is portable-pty's `clone_killer`, which sends SIGHUP *only* —
/// unlike the crate's own `Child::kill`, which escalates to SIGKILL after a grace period. A
/// shell that catches or defers SIGHUP can outlive the reap window, so after this grace we
/// escalate ourselves. Same order as the crate's own 200ms grace.
const KILL_ESCALATION_GRACE: Duration = Duration::from_millis(250);

/// The largest single write to the pty master, and the pause between writes. A paste can be many
/// kilobytes; the pty's input queue is bounded, so one giant `write_all` either blocks the whole
/// terminal thread or (on a non-blocking fd) returns EAGAIN and silently drops the rest. Chunked
/// writes with a drain beat keep the queue from overrunning.
const WRITE_CHUNK: usize = 512;
const WRITE_DRAIN: Duration = Duration::from_millis(2);

/// The bracketed-paste markers xterm wraps a paste in. Never split one across a chunk: a receiving
/// app that sees half a marker treats the rest as literal keystrokes (the "two inputs" symptom).
const BRACKETED_START: &[u8] = b"\x1b[200~";
const BRACKETED_END: &[u8] = b"\x1b[201~";

/// If `end` would cut a bracketed-paste marker in two, pull it back to the marker's start so the
/// marker rides whole in the next chunk.
fn avoid_splitting_marker(bytes: &[u8], end: usize) -> usize {
    for start in end.saturating_sub(BRACKETED_START.len() - 1)..end {
        let window = &bytes[start..];
        if window.starts_with(BRACKETED_START) || window.starts_with(BRACKETED_END) {
            return start;
        }
    }
    end
}

type ByteSink = Arc<dyn Fn(Vec<u8>) + Send + Sync + 'static>;
/// Called once with the sub and the exit code when a child's output ends (it exited, or detach killed it).
/// #14268: the code is None when the child had not been reaped within a moment of its output ending.
pub(crate) type EndSink = Arc<dyn Fn(u64, Option<u32>) + Send + Sync + 'static>;
const EXIT_CODE_UNKNOWN: i64 = -1;
const EXIT_CODE_WAIT: Duration = Duration::from_millis(1500);

struct TerminalSession {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    /// The master's descriptor, open as long as `master` is.
    fd: Option<std::os::fd::RawFd>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    reaped: Arc<AtomicBool>,
    pid: Option<u32>,
    /// The herdr pane target this child attaches (`w9:p1G`), when it is an agent attach and not a
    /// raw test shell. The registry's kill-first and detach cleanup key off this.
    target: Option<String>,
}

impl TerminalSession {
    /// Returns once the pty takes input again. A plain write would sleep in the kernel behind a
    /// child that reads nothing, and Linux leaves it there even after that child is dead.
    fn wait_for_room(&self) -> Result<(), String> {
        let Some(fd) = self.fd else { return Ok(()) };
        loop {
            if self.reaped.load(Ordering::SeqCst) {
                return Err("the terminal has ended".into());
            }
            let mut room = libc::pollfd { fd, events: libc::POLLOUT, revents: 0 };
            // SAFETY: one valid pollfd, and the descriptor is this session's own.
            let ready = unsafe { libc::poll(&mut room, 1, 100) };
            if ready > 0 && room.revents & libc::POLLOUT != 0 {
                return Ok(());
            }
            if ready > 0 {
                return Err("the terminal has closed".into());
            }
        }
    }

    fn kill_hard(&self) {
        if self.reaped.load(Ordering::SeqCst) {
            return;
        }
        if let Some(pid) = self.pid {
            // SAFETY: the pid is this session's own child, captured at spawn, and
            // the waiter thread has not reaped it yet, so the kernel cannot have
            // reused it. Errors (e.g. the child dying mid-race) are ignored: the
            // poll loop only ever reports the waiter's own verdict.
            let _ = unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DetachReport {
    pub(crate) pid: Option<u32>,
    pub(crate) reaped: bool,
}

/// What a target-keyed attach did: the subscription id to stream from, and — when a previous
/// client for the SAME pane was still registered — the report of killing and reaping it first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AttachOutcome {
    sub: u64,
    replaced: Option<DetachReport>,
}

/// What a full teardown (app quit) killed and whether every child was reaped within the timeout.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct KillAllReport {
    pub(crate) killed: usize,
    pub(crate) all_reaped: bool,
}

#[derive(Default, Clone)]
pub struct TerminalManager {
    next_sub: Arc<AtomicU64>,
    sessions: Arc<Mutex<HashMap<u64, Arc<TerminalSession>>>>,
    /// One attach per pane, #9811: herdr refuses a second `agent attach` for a pane with a live
    /// client ("already has an attached client"), so a second request for the same target must
    /// first kill the child this app itself registered. Keyed by the pane target string.
    targets: Arc<Mutex<HashMap<String, u64>>>,
    /// Detached children that are not reaped yet, so that a quit still ends them.
    leaving: Arc<Mutex<Vec<Arc<TerminalSession>>>>,
}

/// The wait half of `detach`/`kill_all` (#14637): poll the `reaped` flag the waiter's waitpid
/// sets, bounded by `deadline`. A deferred or ignored SIGHUP has no other bound, so once
/// `KILL_ESCALATION_GRACE` has passed every child still alive gets SIGKILL — the one signal
/// it cannot catch, defer or ignore — inside the existing deadline, which is not lengthened.
fn reap_sessions(sessions: &[Arc<TerminalSession>], deadline: Instant) -> bool {
    let escalate_after = Instant::now() + KILL_ESCALATION_GRACE;
    let mut escalated = vec![false; sessions.len()];
    loop {
        if sessions.iter().all(|s| s.reaped.load(Ordering::SeqCst)) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        if Instant::now() >= escalate_after {
            for (session, sent) in sessions.iter().zip(&mut escalated) {
                if !*sent && !session.reaped.load(Ordering::SeqCst) {
                    *sent = true;
                    session.kill_hard();
                }
            }
        }
        thread::sleep(Duration::from_millis(20));
    }
}

impl TerminalManager {
    #[cfg(test)]
    fn attach_command(&self, cmd: CommandBuilder, on_bytes: ByteSink) -> Result<u64, String> {
        self.attach_session(None, cmd, SHELL_SIZE, on_bytes, None)
    }

    /// A plain shell child (#14080): unkeyed, so the one-attach-per-pane rule never merges two.
    pub(crate) fn attach_shell(
        &self,
        cmd: CommandBuilder,
        on_bytes: ByteSink,
        on_end: EndSink,
    ) -> Result<u64, String> {
        self.attach_session(None, cmd, SHELL_SIZE, on_bytes, Some(on_end))
    }

    fn attach_session(
        &self,
        target: Option<String>,
        mut cmd: CommandBuilder,
        size: PtySize,
        on_bytes: ByteSink,
        on_end: Option<EndSink>,
    ) -> Result<u64, String> {
        cmd.env("PATH", crate::terminal_path());
        crate::identity_env::scrub_pty_command(&mut cmd);
        let pty = native_pty_system();
        let pair = pty
            .openpty(size)
            .map_err(|e| format!("open pty: {e}"))?;
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("clone pty reader: {e}"))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("take pty writer: {e}"))?;
        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("spawn attach: {e}"))?;
        let pid = child.process_id();
        let killer = child.clone_killer();
        let reaped = Arc::new(AtomicBool::new(false));
        let reaped_for_waiter = Arc::clone(&reaped);
        let sub = self.next_sub.fetch_add(1, Ordering::SeqCst) + 1;
        let exit_code = Arc::new(AtomicI64::new(EXIT_CODE_UNKNOWN));
        let exit_code_for_waiter = Arc::clone(&exit_code);
        let reaped_for_reader = Arc::clone(&reaped);

        thread::spawn(move || {
            if let Ok(status) = child.wait() {
                exit_code_for_waiter.store(i64::from(status.exit_code()), Ordering::SeqCst);
            }
            reaped_for_waiter.store(true, Ordering::SeqCst);
        });

        thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    // Rule 8: on_bytes emits into the webview from the PTY reader thread. A panic
                    // here used to kill the reader and freeze the terminal with nothing logged.
                    Ok(n) => {
                        crate::guard_boundary("terminal pty reader", || on_bytes(buf[..n].to_vec()));
                    }
                    Err(_) => break,
                }
            }
            if let Some(end) = on_end {
                let deadline = Instant::now() + EXIT_CODE_WAIT;
                while !reaped_for_reader.load(Ordering::SeqCst) && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(10));
                }
                let code = u32::try_from(exit_code.load(Ordering::SeqCst)).ok();
                crate::guard_boundary("terminal pty end", || end(sub, code));
            }
        });

        let session = Arc::new(TerminalSession {
            fd: pair.master.as_raw_fd(),
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            killer: Mutex::new(killer),
            reaped,
            pid,
            target,
        });
        crate::lock_or_recover(&self.sessions).insert(sub, session);
        Ok(sub)
    }

    /// The registry door every `herdr agent attach` walks through (#9811): at most ONE live child
    /// per pane target, owned by this process. A second request for the same pane kills and reaps
    /// the child this app registered before spawning a fresh one, so herdr only ever sees one
    /// client of ours — `--takeover` is never passed; a client we cannot prove is ours is not ours to steal.
    fn attach_target(
        &self,
        target: &str,
        cmd: CommandBuilder,
        size: PtySize,
        on_bytes: ByteSink,
    ) -> Result<AttachOutcome, String> {
        // Kill-first, reap-waited: the old client is gone from herdr's registry before the new
        // spawn — the window the 14:14 trace fell into. The index guard is bound and dropped in
        // its own statement BEFORE detach runs, because detach cleans the same index and a match
        // scrutinee's guard would be held straight through it (the 60s test hang).
        let gate = self.gate(target);
        let _held = crate::lock_or_recover(&gate);
        let existing = crate::lock_or_recover(&self.targets).remove(target);
        let replaced = match existing {
            Some(old_sub) => self.end(old_sub).ok(),
            None => None,
        };
        let sub = self.attach_session(Some(target.to_string()), cmd, size, on_bytes, None)?;
        crate::lock_or_recover(&self.targets).insert(target.to_string(), sub);
        Ok(AttachOutcome { sub, replaced })
    }

    pub(crate) fn write(&self, sub: u64, data: &str) -> Result<usize, String> {
        let session = self.session(sub)?;
        let mut writer = crate::lock_or_recover(&session.writer);
        let bytes = data.as_bytes();
        let mut offset = 0;
        let mut chunks = 0usize;
        while offset < bytes.len() {
            session.wait_for_room().map_err(|e| format!("term write {sub}: {e}"))?;
            let mut end = (offset + WRITE_CHUNK).min(bytes.len());
            end = avoid_splitting_marker(bytes, end);
            writer
                .write_all(&bytes[offset..end])
                .and_then(|_| writer.flush())
                .map_err(|e| format!("term write {sub}: {e}"))?;
            offset = end;
            chunks += 1;
            // Give the pty's bounded input queue a beat to drain into the child so a fast paste
            // cannot outrun a slow reader.
            if offset < bytes.len() {
                thread::sleep(WRITE_DRAIN);
            }
        }
        if chunks == 0 {
            chunks = 1; // an empty payload is one (no-op) write, reported honestly
        }
        Ok(chunks)
    }

    pub(crate) fn resize(&self, sub: u64, cols: u16, rows: u16) -> Result<(), String> {
        let session = self.session(sub)?;
        if session.reaped.load(Ordering::SeqCst) {
            return Err("The terminal has disconnected.".into());
        }
        let result = {
            let master = crate::lock_or_recover(&session.master);
            master
                .resize(pty_size(cols, rows))
                .map_err(|e| format!("term resize {sub}: {e}"))
        };
        result
    }

    fn gate(&self, target: &str) -> Arc<Mutex<()>> {
        crate::pane_access::gate(target)
    }

    pub(crate) fn detach(&self, sub: u64) -> Result<DetachReport, String> {
        let gate = self.session(sub).ok().and_then(|session| session.target.as_deref().map(|target| self.gate(target)));
        let _held = gate.as_ref().map(|gate| crate::lock_or_recover(gate));
        self.end(sub)
    }

    /// `detach` for a caller that holds the pane's gate. One that was detached before is a success:
    /// its command ended and was taken away, so nothing runs that could still be stopped.
    fn end(&self, sub: u64) -> Result<DetachReport, String> {
        let session = {
            let mut sessions = crate::lock_or_recover(&self.sessions);
            let Some(session) = sessions.remove(&sub) else {
                if (1..=self.next_sub.load(Ordering::SeqCst)).contains(&sub) {
                    return Ok(DetachReport { pid: None, reaped: true });
                }
                return Err(format!("unknown terminal subscription {sub}"));
            };
            crate::lock_or_recover(&self.leaving).push(Arc::clone(&session));
            session
        };
        if let Some(target) = &session.target {
            let mut targets = crate::lock_or_recover(&self.targets);
            if targets.get(target) == Some(&sub) {
                targets.remove(target);
            }
        }
        {
            let mut killer = crate::lock_or_recover(&session.killer);
            let _ = killer.kill();
        }
        // The kill above is a bare SIGHUP (see KILL_ESCALATION_GRACE): reap_sessions escalates a
        // child that defers it, so the 2s window bounds the reap instead of gambling on it.
        // The writer's lock is never taken here: a write the child does not read holds it until
        // that child is dead.
        let reaped = reap_sessions(
            std::slice::from_ref(&session),
            Instant::now() + DETACH_REAP_TIMEOUT,
        );
        self.forget_reaped();
        Ok(DetachReport {
            pid: session.pid,
            reaped,
        })
    }

    fn forget_reaped(&self) {
        crate::lock_or_recover(&self.leaving).retain(|s| !s.reaped.load(Ordering::SeqCst));
    }

    /// The teardown of last resort, wired to the app's exit (#9811): a webview reload or a quit
    /// never delivers the frontend's `term_detach`, so whatever is still registered dies here —
    /// killed and reaped, bounded by the same timeout a single detach gets. Idempotent.
    pub(crate) fn kill_all(&self) -> KillAllReport {
        let mut sessions: Vec<Arc<TerminalSession>> = {
            let mut map = crate::lock_or_recover(&self.sessions);
            map.drain().map(|(_, session)| session).collect()
        };
        self.forget_reaped();
        sessions.extend(crate::lock_or_recover(&self.leaving).iter().cloned());
        crate::lock_or_recover(&self.targets).clear();
        for session in &sessions {
            let mut killer = crate::lock_or_recover(&session.killer);
            let _ = killer.kill();
        }
        let all_reaped = reap_sessions(&sessions, Instant::now() + DETACH_REAP_TIMEOUT);
        self.forget_reaped();
        KillAllReport {
            killed: sessions.len(),
            all_reaped,
        }
    }

    /// For the hang watchdog, which cannot wait: any lock may belong to a stuck thread.
    pub(crate) fn kill_now(&self) {
        if let Ok(sessions) = self.sessions.try_lock() {
            sessions.values().for_each(|session| session.kill_hard());
        }
        if let Ok(leaving) = self.leaving.try_lock() {
            leaving.iter().for_each(|session| session.kill_hard());
        }
    }

    fn session(&self, sub: u64) -> Result<Arc<TerminalSession>, String> {
        crate::lock_or_recover(&self.sessions)
            .get(&sub)
            .cloned()
            .ok_or_else(|| format!("unknown terminal subscription {sub}"))
    }

    #[cfg(test)]
    fn contains(&self, sub: u64) -> bool {
        crate::lock_or_recover(&self.sessions).contains_key(&sub)
    }

    #[cfg(test)]
    fn lookup_target(&self, target: &str) -> Option<u64> {
        crate::lock_or_recover(&self.targets).get(target).copied()
    }

    #[cfg(test)]
    fn target_count(&self) -> usize {
        crate::lock_or_recover(&self.targets).len()
    }
}

/// The one boot prompt a WOKEN session gets. Same doctrine as handoff_now's KICKOFF_PROMPT: a
/// session never runs a turn unprompted, so without this a wake delivers a silent pane. Wake must
/// not assert a handoff exists, because a woken project may simply have been asleep.
const WAKE_KICKOFF_PROMPT: &str = "You were just woken via Trantor. Catch up from your context \
    — the handoff you were handed if one exists, otherwise the project board and memory — then \
    recap where things stand in at most 3 sentences and wait.";

fn kickoff_from_cli(success: bool, stdout: &str, fallback: &str) -> String {
    let prompt = stdout.trim();
    if success
        && !prompt.is_empty()
        && prompt.len() <= 500
        && !prompt.contains('\n')
        && !prompt.contains('\r')
    {
        prompt.to_string()
    } else {
        fallback.to_string()
    }
}

pub(crate) fn wake_kickoff_prompt(project: &str, dir: &Path, fallback: &str) -> String {
    match crate::trantor_cli::command()
        .args(["genesis-kickoff", project])
        .current_dir(dir)
        .output_within(crate::bounded::READ)
    {
        Ok(output) => kickoff_from_cli(
            output.status.success(),
            &String::from_utf8_lossy(&output.stdout),
            fallback,
        ),
        Err(_) => fallback.to_string(),
    }
}

#[tauri::command]
pub fn orchestrator_open(project: String) -> Result<String, String> {
    let project = project.trim().to_string();
    if project.is_empty() {
        return Err("project is required".into());
    }
    // `trantor open` inherits the caller's cwd and the app's cwd is nowhere near the checkout, so
    // claude booted in the wrong folder. Resolve the dir first, as handoff_now always did.
    let dir = crate::project_dir(&project)
        .ok_or_else(|| format!("no local checkout for {project}"))?;
    let out = crate::trantor_cli::command()
        .arg("open")
        .arg(&project)
        .current_dir(&dir)
        .output_at_last(&format!("opening {project}"))
        .map_err(|e| format!("trantor open: {e}"))?;
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if !out.status.success() {
        return Err(format!("trantor open failed: {}", stderr.trim()));
    }
    let target = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if target.is_empty() {
        return Err("trantor open returned no herdr target".into());
    }
    // Kickoff-after-wake, only when this open actually STARTED a conversation: a reattach is
    // someone's live session and must not be typed into. herdr::prompt refuses Blocked/NotReady/
    // NoAgent before any bytes land, so retrying is safe; Stalled means bytes may have landed.
    if !stderr.contains("already hosted: reattached") {
        if let Some(pane) = target.rsplit('/').next().map(str::to_string) {
            let kickoff = wake_kickoff_prompt(&project, &dir, WAKE_KICKOFF_PROMPT);
            std::thread::spawn(move || {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(300);
                loop {
                    match crate::herdr::prompt(&pane, &kickoff) {
                        Ok(crate::herdr::PromptOutcome::Delivered) => break,
                        Ok(crate::herdr::PromptOutcome::Stalled) => break,
                        Ok(_) | Err(_) => {
                            if std::time::Instant::now() > deadline {
                                break;
                            }
                            std::thread::sleep(std::time::Duration::from_secs(3));
                        }
                    }
                }
            });
        }
    }
    Ok(target)
}

/// The argv for an agent attach — pure so the no-takeover guarantee (#9811) is testable: a
/// second client of ours is killed before we spawn, and a foreign one is never ours to steal.
fn attach_args(target: &str) -> [&str; 3] {
    ["agent", "attach", target]
}

/// The local attach argv: the agent attach, or the pane's own terminal when herdr says the pane
/// has no agent (#14531). Neither form ever asks for --takeover (#9811).
fn local_attach_args(target: &str, orphan_terminal: Option<&str>) -> Vec<String> {
    match orphan_terminal {
        Some(terminal) => vec!["terminal".into(), "attach".into(), terminal.into()],
        None => attach_args(target).iter().map(|a| a.to_string()).collect(),
    }
}

#[tauri::command]
pub async fn term_attach(
    target: String,
    machine: Option<String>,
    cols: u16,
    rows: u16,
    on_bytes: Channel<Vec<u8>>,
    terminals: State<'_, TerminalManager>,
) -> Result<u64, String> {
    let target = target.trim().to_string();
    if target.is_empty() {
        return Err("target is required".into());
    }
    let machine = machine.map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
    let registry_target = crate::remote_terminal::terminal_key(machine.as_deref(), &target);
    let cmd = if let Some(machine) = machine.as_deref() {
        let ssh_target = crate::remote_terminal::ssh_target(machine)?
            .ok_or_else(|| format!("no SSH target configured for machine {machine}"))?;
        let mut command = CommandBuilder::new("ssh");
        command.args(crate::remote_terminal::ssh_attach_args(&ssh_target, &target)?);
        command
    } else {
        // #14531: a pane whose agent exited still holds a shell; show that shell instead of
        // herdr's "agent target … not found" so the operator can resume from it.
        let orphan = crate::herdr::orphaned_pane_terminal(&target);
        let mut command = CommandBuilder::new("herdr");
        command.args(local_attach_args(&target, orphan.as_deref()));
        command
    };
    let terminals = terminals.inner().clone();
    tauri::async_runtime::spawn_blocking(move || terminals.attach_checked(
        &registry_target,
        || cmd.clone(),
        pty_size(cols, rows),
        Arc::new(move |bytes| { let _ = on_bytes.send(bytes); }),
    )).await.map_err(|_| "The terminal could not connect. Please try again.".to_string())?
}

#[tauri::command]
pub fn term_write(
    sub: u64,
    data: String,
    terminals: State<'_, TerminalManager>,
) -> Result<String, String> {
    // The chunk count rides back to the frontend: the paste-split trace (#5921) logs it per call.
    let chunks = terminals.write(sub, &data)?;
    Ok(chunks.to_string())
}

#[tauri::command]
pub(crate) async fn term_scroll(
    sub: u64,
    offset: Option<u64>,
    terminals: State<'_, TerminalManager>,
) -> Result<crate::herdr::PaneScroll, String> {
    let session = terminals.session(sub)?;
    let pane = session
        .target
        .as_deref()
        .filter(|target| !target.starts_with("remote:") && !session.reaped.load(Ordering::SeqCst))
        .ok_or_else(|| "terminal has no live local pane".to_string())?;
    crate::herdr::pane_scroll(pane, offset)
}

#[tauri::command]
pub fn term_resize(
    sub: u64,
    cols: u16,
    rows: u16,
    terminals: State<'_, TerminalManager>,
) -> Result<(), String> {
    terminals.resize(sub, cols, rows)
}

#[tauri::command]
pub fn term_detach(sub: u64, terminals: State<'_, TerminalManager>) -> Result<(), String> {
    let report = terminals.detach(sub)?;
    if report.reaped {
        Ok(())
    } else {
        Err(format!(
            "terminal subscription {sub} child {:?} did not exit after detach",
            report.pid
        ))
    }
}

#[cfg(test)]
#[path = "terminal_detach_tests.rs"]
mod detach_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn shell_command(script: &str) -> CommandBuilder {
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.args(["-lc", script]);
        cmd
    }

    /// Drain the reader channel until `needle` appears — proves the child ran far enough for
    /// its trap to be installed before the test kills it, so the kill cannot land in the exec
    /// window where the signal disposition is still the default.
    fn wait_for_output(rx: &mpsc::Receiver<Vec<u8>>, needle: &str) {
        let mut seen = String::new();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline && !seen.contains(needle) {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(chunk) => seen.push_str(&String::from_utf8_lossy(&chunk)),
                Err(_) => {}
            }
        }
        assert!(seen.contains(needle), "child never printed {needle:?}: {seen:?}");
    }

    #[test]
    fn attach_starts_at_the_fitted_size() {
        let manager = TerminalManager::default();
        let (tx, rx) = mpsc::channel();
        let sub = manager
            .attach_target(
                "w9:p1G",
                shell_command("stty size; read line; stty size"),
                pty_size(132, 37),
                Arc::new(move |bytes| {
                    let _ = tx.send(bytes);
                }),
            )
            .expect("attach")
            .sub;
        wait_for_output(&rx, "37 132");
        manager.resize(sub, 70, 28).expect("split");
        manager.write(sub, "\n").expect("read resized grid");
        wait_for_output(&rx, "28 70");
        manager.detach(sub).expect("detach");
    }

    #[test]
    fn sub_ids_are_monotonic_and_removed_on_detach() {
        let manager = TerminalManager::default();
        let sink: ByteSink = Arc::new(|_| {});

        let first = manager
            .attach_command(
                shell_command("while :; do sleep 1; done"),
                Arc::clone(&sink),
            )
            .expect("first attach");
        let second = manager
            .attach_command(shell_command("while :; do sleep 1; done"), sink)
            .expect("second attach");

        assert_eq!(first, 1);
        assert_eq!(second, 2);
        assert!(manager.contains(first));
        assert!(manager.contains(second));

        assert!(manager.detach(first).expect("detach first").reaped);
        assert!(!manager.contains(first));
        assert!(manager.contains(second));

        assert!(manager.detach(second).expect("detach second").reaped);
        assert!(!manager.contains(second));
    }

    #[test]
    fn detach_kills_and_reaps_the_child() {
        let manager = TerminalManager::default();
        let sub = manager
            .attach_command(
                shell_command("trap 'exit 0' TERM; while :; do sleep 1; done"),
                Arc::new(|_| {}),
            )
            .expect("attach");

        let report = manager.detach(sub).expect("detach");
        assert!(
            report.pid.is_some(),
            "portable-pty should expose the child pid on Unix"
        );
        assert!(
            report.reaped,
            "detach must wait for the waiter thread to reap the child"
        );
        assert!(!manager.contains(sub));
    }

    /// #14637: a child that defers a trapped SIGHUP until its foreground command finishes — the
    /// interactive exit-sequence shape — outlives the 2s reap window and detach reported
    /// reaped=false (the keystrokes flake). READY gates the kill past the exec window; the
    /// grace-period SIGKILL must close the hole deterministically.
    #[test]
    fn a_child_that_defers_sighup_behind_a_command_is_still_reaped_by_detach() {
        let manager = TerminalManager::default();
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let sub = manager
            .attach_command(
                shell_command("trap 'exit 0' HUP; printf 'READY'; while :; do sleep 5; done"),
                Arc::new(move |bytes| {
                    let _ = tx.send(bytes);
                }),
            )
            .expect("attach");
        wait_for_output(&rx, "READY");

        let report = manager.detach(sub).expect("detach");
        assert!(
            report.reaped,
            "a child deferring SIGHUP behind a command must be SIGKILLed and reaped, \
             not outlive the window"
        );
        assert!(!manager.contains(sub));
    }

    /// The ignore-variant of the same hole for the teardown path: a SIG_IGN shell never dies
    /// from the bare SIGHUP at all.
    #[test]
    fn kill_all_escalates_a_child_that_ignores_sighup() {
        let manager = TerminalManager::default();
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let _sub = manager
            .attach_target(
                "w9:p1G",
                shell_command("trap '' HUP; printf 'READY'; while :; do sleep 1; done"),
                SHELL_SIZE,
                Arc::new(move |bytes| {
                    let _ = tx.send(bytes);
                }),
            )
            .expect("attach")
            .sub;
        wait_for_output(&rx, "READY");

        let report = manager.kill_all();
        assert_eq!(report.killed, 1);
        assert!(
            report.all_reaped,
            "kill_all must SIGKILL a SIGHUP-immune child within the window"
        );
        assert_eq!(manager.target_count(), 0);
    }

    #[test]
    fn output_streams_bytes_and_write_passes_raw_input() {
        let manager = TerminalManager::default();
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let sub = manager
            .attach_command(
                shell_command("IFS= read -r line; printf 'echo:%s\\n' \"$line\""),
                Arc::new(move |bytes| {
                    tx.send(bytes).unwrap();
                }),
            )
            .expect("attach");

        manager.write(sub, "hello\u{1b}[D\n").expect("write");
        let mut seen = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline
            && !String::from_utf8_lossy(&seen).contains("echo:hello\u{1b}[D")
        {
            if let Ok(chunk) = rx.recv_timeout(Duration::from_millis(50)) {
                seen.extend(chunk);
            }
        }
        let text = String::from_utf8_lossy(&seen);
        assert!(text.contains("echo:hello\u{1b}[D"), "got {text:?}");
        assert!(manager.detach(sub).expect("detach").reaped);
    }

    #[test]
    fn a_large_bracketed_paste_survives_byte_for_byte() {
        let manager = TerminalManager::default();
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let sub = manager
            .attach_command(
                // raw + no echo so the pty itself is transparent, then `cat` mirrors input to
                // output byte-for-byte — a byte-counting echo child.
                shell_command("stty raw -echo; printf 'READY'; exec cat"),
                Arc::new(move |bytes| {
                    tx.send(bytes).unwrap();
                }),
            )
            .expect("attach");

        // Wait for the child to put the pty in raw mode; a write before `stty raw` would sit in
        // the canonical line buffer (MAX_CANON) and is a different bug than the one under test.
        let mut pre = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline && !String::from_utf8_lossy(&pre).contains("READY") {
            if let Ok(chunk) = rx.recv_timeout(Duration::from_millis(50)) {
                pre.extend(chunk);
            }
        }
        assert!(
            String::from_utf8_lossy(&pre).contains("READY"),
            "child never reached raw mode: {:?}",
            String::from_utf8_lossy(&pre)
        );

        let body = "x".repeat(4096);
        let paste = format!("\x1b[200~{body}\x1b[201~");
        manager.write(sub, &paste).expect("write");

        let expected = paste.as_bytes().to_vec();
        let mut got = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline && got.len() < expected.len() {
            if let Ok(chunk) = rx.recv_timeout(Duration::from_millis(100)) {
                got.extend(chunk);
            }
        }
        assert_eq!(got.len(), expected.len(), "echoed {} of {} bytes", got.len(), expected.len());
        assert_eq!(got, expected, "paste was altered in transit");

        assert!(manager.detach(sub).expect("detach").reaped);
    }

    /// The #5921 dictation case, measured (#12752): a multi-KB dictation arrives as ONE
    /// term_write with no markers. This drives the real chunk-and-drain path with that payload
    /// against a transparent echo child, asserts byte-for-byte survival, and prints the numbers
    /// the per-write trace reports (bytes, chunks, ms) so tuning is decided on evidence.
    #[test]
    fn dictation_sized_single_write_survives_and_reports_its_shape() {
        let manager = TerminalManager::default();
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let sub = manager
            .attach_command(
                shell_command("stty raw -echo; printf 'READY'; exec cat"),
                Arc::new(move |bytes| {
                    tx.send(bytes).unwrap();
                }),
            )
            .expect("attach");
        let mut pre = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline && !String::from_utf8_lossy(&pre).contains("READY") {
            if let Ok(chunk) = rx.recv_timeout(Duration::from_millis(50)) {
                pre.extend(chunk);
            }
        }
        assert!(
            String::from_utf8_lossy(&pre).contains("READY"),
            "child never reached raw mode"
        );

        // A long spoken paragraph: ~8 KB of plain text, ONE write, no markers.
        let body = format!("This is spoken dictation number {}. ", "word ").repeat(160);
        let t0 = Instant::now();
        let chunks = manager.write(sub, &body).expect("write");
        let ms = t0.elapsed().as_millis();

        let expected = body.as_bytes().to_vec();
        let mut got = Vec::new();
        let drain_deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < drain_deadline && got.len() < expected.len() {
            if let Ok(chunk) = rx.recv_timeout(Duration::from_millis(100)) {
                got.extend(chunk);
            }
        }
        assert_eq!(got.len(), expected.len(), "echoed {} of {} bytes — LOSS", got.len(), expected.len());
        assert_eq!(got, expected, "dictation was altered in transit");
        println!(
            "dictation trace: bytes={} chunks={} ms={}",
            body.len(),
            chunks,
            ms
        );
        assert!(chunks >= body.len() / 512, "chunker never engaged");

        assert!(manager.detach(sub).expect("detach").reaped);
    }

    /// The headless half of #6094's real-path bounce: the exact byte sequences answerKeystrokes()
    /// and submitOther() build, written through the same `TerminalManager::write()` into a real
    /// pty running an echo child. Mangled bytes mean this crate's write path; clean bytes with the
    /// built app still silent mean herdr's attach relay, which only a live pane can verify.
    #[test]
    fn ask_answer_keystrokes_survive_byte_for_byte_through_a_real_pty() {
        let manager = TerminalManager::default();
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let sub = manager
            .attach_command(
                shell_command("stty raw -echo; printf 'READY'; exec cat"),
                Arc::new(move |bytes| {
                    tx.send(bytes).unwrap();
                }),
            )
            .expect("attach");

        let mut pre = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline && !String::from_utf8_lossy(&pre).contains("READY") {
            if let Ok(chunk) = rx.recv_timeout(Duration::from_millis(50)) {
                pre.extend(chunk);
            }
        }
        assert!(
            String::from_utf8_lossy(&pre).contains("READY"),
            "child never reached raw mode"
        );

        // DOWN_ARROW, streaming.ts's own constant — the picker's footer names arrow-key
        // navigation, never a digit shortcut (#6094's answerKeystrokes doc comment).
        const DOWN: &str = "\x1b[B";
        let cases: [(&str, String); 3] = [
            ("single pick — option index 1", format!("{DOWN}\r")),
            ("multi-select — option indices 0 and 2", format!(" {DOWN}{DOWN} \r")),
            ("Other free text after 2 options", format!("{DOWN}{DOWN}\rShip via Stripe\r")),
        ];

        for (label, data) in cases {
            manager.write(sub, &data).expect("write");
            let expected = data.as_bytes().to_vec();
            let mut got = Vec::new();
            let read_deadline = Instant::now() + Duration::from_secs(3);
            while Instant::now() < read_deadline && got.len() < expected.len() {
                if let Ok(chunk) = rx.recv_timeout(Duration::from_millis(100)) {
                    got.extend(chunk);
                }
            }
            assert_eq!(got, expected, "{label}: keystrokes arrived mangled");
        }

        assert!(manager.detach(sub).expect("detach").reaped);
    }

    #[test]
    fn resize_survives_after_child_exit_until_detach() {
        let manager = TerminalManager::default();
        let sub = manager
            .attach_command(shell_command("exit 0"), Arc::new(|_| {}))
            .expect("attach");
        thread::sleep(Duration::from_millis(100));

        let _ = manager.resize(sub, 100, 30);
        assert!(manager.detach(sub).expect("detach").reaped);
    }

    #[test]
    fn boundary_never_splits_a_bracketed_paste_marker() {
        // A marker starting at 510 would be cut by a 512-byte chunk boundary; the boundary must
        // pull back to 510 so the marker rides whole in the next chunk.
        let mut data = vec![b'x'; 520];
        data[510..516].copy_from_slice(BRACKETED_START);
        assert_eq!(avoid_splitting_marker(&data, 512), 510);

        // A marker that ends exactly on the boundary is whole — leave it.
        let mut data2 = vec![b'x'; 520];
        data2[506..512].copy_from_slice(BRACKETED_END);
        assert_eq!(avoid_splitting_marker(&data2, 512), 512);

        // No marker anywhere near the boundary: unchanged.
        assert_eq!(avoid_splitting_marker(&vec![b'x'; 600], 512), 512);
    }

    #[test]
    fn cli_kickoff_selection_is_relayed_and_failure_falls_back() {
        let selected = "docs/PRD.md is the brief; run /trantor:prd-review";
        assert_eq!(kickoff_from_cli(true, selected, "plain"), selected);
        assert_eq!(kickoff_from_cli(false, selected, "plain"), "plain");
        assert_eq!(kickoff_from_cli(true, "", "plain"), "plain");
        assert_eq!(kickoff_from_cli(true, "first\nsecond", "plain"), "plain");
    }

    // ---- the per-pane attach registry (#9811) ----

    fn wait_reaped(manager: &TerminalManager, sub: u64) -> bool {
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if let Ok(session) = manager.session(sub) {
                if session.reaped.load(Ordering::SeqCst) {
                    return true;
                }
            } else {
                return false; // already detached: gone from the map
            }
            thread::sleep(Duration::from_millis(20));
        }
        false
    }

    #[test]
    fn a_pane_without_an_agent_attaches_its_shell() {
        // #14531: the app showed "agent target w2R:p2N not found" over a pane holding a live shell.
        assert_eq!(local_attach_args("w2R:p2N", Some("term_660f7d7ecd3711c")),
            ["terminal", "attach", "term_660f7d7ecd3711c"]);
        assert_eq!(local_attach_args("w2R:p2N", None), ["agent", "attach", "w2R:p2N"]);
        for args in [local_attach_args("w9:p1G", Some("term_x")), local_attach_args("w9:p1G", None)] {
            assert!(!args.iter().any(|a| a.contains("takeover")));
        }
    }

    #[test]
    fn attach_args_never_asks_for_takeover() {
        // --takeover steals whatever client holds the pane, ours or not. The registry's
        // kill-first means our own client is dead before we spawn, and a foreign one (an orphan
        // of a previous app run, a hand-typed attach) is not ours to take — so no code path may
        // ever add the flag.
        assert_eq!(attach_args("w9:p1G"), ["agent", "attach", "w9:p1G"]);
        assert!(!attach_args("w9:p1G").contains(&"--takeover"));
        assert!(!attach_args("w9:p1G").iter().any(|a| a.contains("takeover")));
    }

    #[test]
    fn a_second_attach_for_the_same_pane_kills_the_first_child_and_keeps_one_entry() {
        let manager = TerminalManager::default();
        let sink: ByteSink = Arc::new(|_| {});

        let first = manager
            .attach_target("w9:p1G", shell_command("while :; do sleep 1; done"), SHELL_SIZE, Arc::clone(&sink))
            .expect("first attach")
            .sub;
        let first_pid = manager.session(first).expect("first session").pid;
        assert!(first_pid.is_some(), "portable-pty should expose the child pid on Unix");

        let second = manager
            .attach_target("w9:p1G", shell_command("while :; do sleep 1; done"), SHELL_SIZE, sink)
            .expect("second attach")
            .sub;
        let second_pid = manager.session(second).expect("second session").pid;
        assert_ne!(first, second);
        assert_ne!(first_pid, second_pid, "two spawns are two distinct children");

        // The replacement report proves kill-first: the OLD child was killed AND reaped before
        // the new spawn registered — herdr never sees two clients of ours on one pane.
        let outcome = manager
            .attach_target("w9:p1G", shell_command("while :; do sleep 1; done"), SHELL_SIZE, Arc::new(|_| {}))
            .expect("third attach");
        let replaced = outcome.replaced.expect("the live second client was replaced");
        assert_eq!(replaced.pid, second_pid, "the killed client is the one this app registered");
        assert!(replaced.reaped, "the replaced child was reaped, not just abandoned");
        // Exactly one registry entry and one live session for the pane.
        assert_eq!(manager.target_count(), 1);
        assert_eq!(manager.lookup_target("w9:p1G"), Some(outcome.sub));
        assert!(!manager.contains(first), "the first session was removed with its registry entry");
        assert!(!manager.contains(second));
        assert!(manager.detach(outcome.sub).expect("the surviving attach detaches").reaped);
    }

    #[test]
    fn detach_via_sub_cleans_the_target_index() {
        let manager = TerminalManager::default();
        let sub = manager
            .attach_target("w2R:p1", shell_command("while :; do sleep 1; done"), SHELL_SIZE, Arc::new(|_| {}))
            .expect("attach")
            .sub;
        assert_eq!(manager.lookup_target("w2R:p1"), Some(sub));
        assert!(manager.detach(sub).expect("detach").reaped);
        assert_eq!(manager.lookup_target("w2R:p1"), None, "the pane's registry entry dies with its subscription");
        assert_eq!(manager.target_count(), 0);
    }

    #[test]
    fn a_child_that_exits_on_its_own_leaves_a_stale_entry_the_next_attach_purges() {
        let manager = TerminalManager::default();
        let sub = manager
            .attach_target("w9:p1G", shell_command("exit 0"), SHELL_SIZE, Arc::new(|_| {}))
            .expect("attach")
            .sub;
        assert!(wait_reaped(&manager, sub), "the child exited by itself");
        // The stale entry still sits in the registry (nothing observed the exit yet)…
        assert_eq!(manager.lookup_target("w9:p1G"), Some(sub));
        // …and the next request for the pane removes it and installs the fresh client, reporting
        // the dead one as reaped rather than trying to stream from a corpse.
        let outcome = manager
            .attach_target("w9:p1G", shell_command("while :; do sleep 1; done"), SHELL_SIZE, Arc::new(|_| {}))
            .expect("re-attach over a stale entry");
        assert!(outcome.replaced.expect("stale entry reported").reaped);
        assert_eq!(manager.lookup_target("w9:p1G"), Some(outcome.sub));
        assert!(manager.detach(outcome.sub).expect("detach").reaped);
    }

    #[test]
    fn kill_all_drops_every_session_and_reaps_every_child() {
        let manager = TerminalManager::default();
        let a = manager
            .attach_target("w9:p1G", shell_command("while :; do sleep 1; done"), SHELL_SIZE, Arc::new(|_| {}))
            .expect("attach a")
            .sub;
        let b = manager
            .attach_target("w2R:p1", shell_command("while :; do sleep 1; done"), SHELL_SIZE, Arc::new(|_| {}))
            .expect("attach b")
            .sub;
        let raw = manager
            .attach_command(shell_command("while :; do sleep 1; done"), Arc::new(|_| {}))
            .expect("raw shell has no pane target");

        let report = manager.kill_all();
        assert_eq!(report.killed, 3, "two pane attaches and one raw session");
        assert!(report.all_reaped, "every child was reaped within the timeout");
        assert_eq!(manager.target_count(), 0);
        assert!(!manager.contains(a));
        assert!(!manager.contains(b));
        assert!(!manager.contains(raw));
        // Idempotent: a second sweep at an already-empty registry is a clean no-op.
        assert_eq!(manager.kill_all(), KillAllReport { killed: 0, all_reaped: true });
    }

    #[test]
    fn a_failed_spawn_leaves_no_registry_entry_behind() {
        let manager = TerminalManager::default();
        // A command that cannot spawn: the binary does not exist.
        let missing = CommandBuilder::new("/nonexistent/herdr-stand-in");
        let err = manager
            .attach_target("w9:p1G", missing, SHELL_SIZE, Arc::new(|_| {}))
            .expect_err("spawn of a missing binary fails");
        assert!(err.contains("spawn"), "failed at spawn: {err}");
        assert_eq!(manager.target_count(), 0, "no entry for a child that never existed");
        assert_eq!(manager.kill_all(), KillAllReport { killed: 0, all_reaped: true });
        // The pane is still attachable afterwards: the registry is not poisoned by the failure.
        let sub = manager
            .attach_target("w9:p1G", shell_command("while :; do sleep 1; done"), SHELL_SIZE, Arc::new(|_| {}))
            .expect("attach after a failed spawn")
            .sub;
        assert!(manager.detach(sub).expect("detach").reaped);
    }
}

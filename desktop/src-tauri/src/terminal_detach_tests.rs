use super::*;
use std::sync::mpsc;

const SOON: Duration = Duration::from_secs(20);

fn shell(script: &str) -> CommandBuilder {
    let mut command = CommandBuilder::new("/bin/bash");
    command.args(["-c", script]);
    command
}

fn sink() -> (ByteSink, mpsc::Receiver<Vec<u8>>) {
    let (send, receive) = mpsc::channel();
    let send = Mutex::new(send);
    let sink = move |bytes| {
        let _ = send.lock().unwrap().send(bytes);
    };
    (Arc::new(sink), receive)
}

fn first_words(output: &mpsc::Receiver<Vec<u8>>) -> String {
    String::from_utf8_lossy(&output.recv_timeout(SOON).expect("the client says something")).into()
}

/// A detach on its own thread, as its lane runs it. Returns once the detach has begun.
fn begin_detach(manager: &Arc<TerminalManager>, sub: u64) -> mpsc::Receiver<DetachReport> {
    let (done, report) = mpsc::channel();
    let worker = Arc::clone(manager);
    thread::spawn(move || done.send(worker.detach(sub).unwrap()));
    let deadline = Instant::now() + SOON;
    while manager.contains(sub) {
        assert!(Instant::now() < deadline, "the detach never began");
        thread::yield_now();
    }
    report
}

fn alive(pid: Option<u32>) -> bool {
    // SAFETY: signal zero only asks whether the process exists.
    unsafe { libc::kill(pid.unwrap() as i32, 0) == 0 }
}

/// A client that ignores the hangup and never reads what is typed.
const DEAF: &str = "trap '' HUP; stty raw -echo; echo READY; exec sleep 600";

/// A sign-in detaches itself when its command ends, and its window detaches once more (#19034).
#[test]
fn a_detach_after_the_end_does_no_harm() {
    let manager = TerminalManager::default();
    let (send, ended) = mpsc::channel();
    let send = Mutex::new(send);
    let end: EndSink = Arc::new(move |sub, code| {
        let _ = send.lock().unwrap().send((sub, code));
    });
    let sub = manager.attach_shell(shell("exit 1"), Arc::new(|_| {}), end).unwrap();
    assert_eq!(ended.recv_timeout(SOON).unwrap(), (sub, Some(1)));
    assert!(manager.detach(sub).unwrap().reaped);
    let again = manager.detach(sub).expect("already gone is a success");
    assert!(again.reaped && again.pid.is_none());
    assert!(manager.detach(sub + 1).is_err(), "one that never was is still refused");
    // A running one is really ended.
    let running = manager.attach_shell(shell("exec sleep 600"), Arc::new(|_| {}), Arc::new(|_, _| {})).unwrap();
    let report = manager.detach(running).unwrap();
    assert!(report.reaped && !alive(report.pid));
}

#[test]
fn a_new_client_waits_until_the_old_one_has_left_the_pane() {
    let pane = std::env::temp_dir().join(format!("trantor-pane-{}", std::process::id()));
    let _ = std::fs::remove_file(&pane);
    // herdr's rule: one client per pane, free again when that client has gone, also when it was
    // killed because it took too long to leave. So the pane remembers who holds it, not that somebody did.
    let client = format!(
        "if read -r old 2>/dev/null < {0} && kill -0 \"$old\" 2>/dev/null; then echo already has an attached client; exit 1; fi; \
         echo $$ > {0}; trap 'sleep 0.1; exit 0' HUP; echo READY; while :; do sleep 0.01; done",
        pane.display()
    );
    let manager = Arc::new(TerminalManager::default());
    let (bytes, output) = sink();
    let old = manager.attach_target("w1:p1", shell(&client), SHELL_SIZE, bytes).unwrap();
    assert!(first_words(&output).contains("READY"));

    let detached = begin_detach(&manager, old.sub);
    let (bytes, output) = sink();
    manager.attach_target("w1:p1", shell(&client), SHELL_SIZE, bytes).unwrap();
    let said = first_words(&output);
    assert!(detached.recv_timeout(SOON).unwrap().reaped);
    manager.kill_all();
    let _ = std::fs::remove_file(&pane);
    assert!(said.contains("READY"), "{said}");
}

#[test]
fn another_pane_does_not_wait_for_a_slow_detach() {
    let manager = Arc::new(TerminalManager::default());
    let gate = manager.gate("w1:p1");
    let _held = gate.lock().unwrap();
    let (bytes, output) = sink();
    manager.attach_target("w1:p2", shell("echo READY; exec sleep 600"), SHELL_SIZE, bytes).unwrap();
    assert!(first_words(&output).contains("READY"));
    manager.kill_all();
}

#[test]
fn a_write_nobody_reads_does_not_keep_the_child_alive() {
    let manager = Arc::new(TerminalManager::default());
    let (bytes, output) = sink();
    let sub = manager.attach_target("w1:p1", shell(DEAF), SHELL_SIZE, bytes).unwrap().sub;
    assert!(first_words(&output).contains("READY"));
    let session = manager.session(sub).unwrap();
    let (written, write) = mpsc::channel();
    let writer = Arc::clone(&manager);
    thread::spawn(move || written.send(writer.write(sub, &"x".repeat(400_000))));
    let deadline = Instant::now() + SOON;
    while session.writer.try_lock().is_ok() {
        assert!(Instant::now() < deadline, "the write never began");
        thread::yield_now();
    }

    let report = begin_detach(&manager, sub).recv_timeout(SOON);
    let still = alive(session.pid);
    session.kill_hard();
    assert!(report.expect("the detach is stuck behind the write").reaped);
    assert!(!still, "the child outlived its detach");
    write.recv_timeout(SOON).expect("the write is freed").unwrap_err();
}

#[test]
fn a_quit_during_a_detach_ends_that_child_too() {
    let manager = Arc::new(TerminalManager::default());
    let (bytes, output) = sink();
    let sub = manager.attach_target("w1:p1", shell(DEAF), SHELL_SIZE, bytes).unwrap().sub;
    assert!(first_words(&output).contains("READY"));
    let pid = manager.session(sub).unwrap().pid;
    let _detached = begin_detach(&manager, sub);
    let report = manager.kill_all();
    assert_eq!(report, KillAllReport { killed: 1, all_reaped: true });
    assert!(!alive(pid));
}

#[test]
fn a_relaunch_ends_children_that_ignore_a_hangup() {
    let manager = TerminalManager::default();
    let (bytes, output) = sink();
    let sub = manager.attach_target("w1:p1", shell(DEAF), SHELL_SIZE, bytes).unwrap().sub;
    assert!(first_words(&output).contains("READY"));
    let session = manager.session(sub).unwrap();
    manager.kill_now();
    assert!(reap_sessions(&[session], Instant::now() + SOON));
}

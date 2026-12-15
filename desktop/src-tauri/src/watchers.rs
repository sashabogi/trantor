#[allow(unused_imports)]
use super::*;

// Status and chat watchers share one stop flag keyed by `project:session`, tagged with the
// generation it was created with: a stale unwatch must not kill a fresh watcher (#6113).
pub(crate) static CHAT_WATCHERS: std::sync::Mutex<Option<std::collections::HashMap<String, (u64, Arc<AtomicBool>)>>> =
    std::sync::Mutex::new(None);
pub(crate) static CHAT_WATCH_GENERATION: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Hash, PartialEq, Eq)]
struct FileWatchKey {
    root: std::path::PathBuf,
    project: String,
    seat: Option<String>,
}

struct FileWatch {
    stop: Arc<AtomicBool>,
    _watcher: notify::RecommendedWatcher,
}

static FILE_WATCHERS: std::sync::Mutex<Option<std::collections::HashMap<FileWatchKey, FileWatch>>> =
    std::sync::Mutex::new(None);

pub(crate) fn seed_tail(path: &Path) -> (TranscriptTail, u64, ChatMeta) {
    let mut tail = TranscriptTail::default();
    let mut meta = ChatMeta {
        context: chat_context(None, read_context_window()),
        ..ChatMeta::default()
    };
    if let Ok(raw) = std::fs::read_to_string(path) {
        tail.seed_from_raw(&raw);
        meta = decode_chat_lines(complete_lines(&raw), tail.line_offset).meta;
    }
    let total = tail.line_offset as u64;
    (tail, total, meta)
}

pub(crate) fn chat_watcher_key(project: &str, session_id: Option<&str>) -> String {
    format!("{project}:{}", session_id.unwrap_or("orchestrator"))
}

pub(crate) fn forget_chat_watcher(key: &str, stop: &Arc<AtomicBool>) {
    let mut g = lock_or_recover(&CHAT_WATCHERS);
    if let Some(map) = g.as_mut() {
        if map.get(key).is_some_and(|(_, live)| Arc::ptr_eq(live, stop)) {
            map.remove(key);
        }
    }
}

/// Look up (or create) the watcher entry for `key`. Returns the entry's generation, its stop
/// flag, and whether this call just created it (false means a live watcher was already there —
/// the caller should not spawn a second one).
pub(crate) fn chat_watchers_watch(key: &str) -> (u64, Arc<AtomicBool>, bool) {
    let mut g = lock_or_recover(&CHAT_WATCHERS);
    let map = g.get_or_insert_with(std::collections::HashMap::new);
    if let Some((generation, stop)) = map.get(key) {
        return (*generation, Arc::clone(stop), false);
    }
    let stop = Arc::new(AtomicBool::new(false));
    let generation = CHAT_WATCH_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    map.insert(key.to_string(), (generation, Arc::clone(&stop)));
    (generation, stop, true)
}

/// Stop and remove the watcher at `key` only when `generation` matches (or is None, for older
/// callers). A stale unwatch after a fresh chat_watch is a no-op (#6113).
pub(crate) fn chat_watchers_unwatch(key: &str, generation: Option<u64>) -> Option<Arc<AtomicBool>> {
    let mut g = lock_or_recover(&CHAT_WATCHERS);
    let map = g.as_mut()?;
    let matches = match generation {
        Some(gen) => map.get(key).is_some_and(|(live_gen, _)| *live_gen == gen),
        None => true,
    };
    if matches {
        map.remove(key).map(|(_, stop)| stop)
    } else {
        None
    }
}

pub(crate) fn spawn_chat_watcher(
    window: tauri::Window,
    project: String,
    initial_session_id: String,
    initial_path: PathBuf,
    pinned: bool,
    watcher_key: String,
    mut tail: TranscriptTail,
    mut meta: ChatMeta,
    stop: Arc<AtomicBool>,
) {
    use tauri::Emitter;

    tauri::async_runtime::spawn(async move {
        let mut session_id = initial_session_id;
        let mut path = Some(initial_path);
        loop {
            if stop.load(Ordering::SeqCst) {
                break;
            }

            if !pinned {
                if let Some(next_session_id) = orch_session_id(&project) {
                    if next_session_id != session_id {
                        session_id = next_session_id;
                        tail.reset();
                        meta = ChatMeta {
                            context: chat_context(None, read_context_window()),
                            ..ChatMeta::default()
                        };
                        path = orchestrator_transcript_path(&project, &session_id).ok();
                        let payload = ChatSessionChangedPayload {
                            project: project.clone(),
                            session_id: session_id.clone(),
                        };
                        if window.emit("chat-session-changed", payload).is_err() {
                            break;
                        }
                    }
                }
            }

            if let Some(p) = path.as_deref() {
                match tail.read_new_lines(p) {
                    Ok((after, lines, total)) if !lines.is_empty() => {
                        let snap = decode_chat_lines(lines, total);
                        merge_chat_meta(&mut meta, snap.meta.clone());
                        let payload = ChatRowsPayload {
                            project: project.clone(),
                            session_id: session_id.clone(),
                            after,
                            total,
                            turns: snap.turns,
                            results: snap.results,
                            meta: meta.clone(),
                            receipt_texts: snap.receipt_texts,
                            turn_ended: snap.turn_ended,
                        };
                        if window.emit("chat-rows", payload).is_err() {
                            break;
                        }
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(_) => {}
                }
            }

            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        stop.store(true, Ordering::SeqCst);
        forget_chat_watcher(&watcher_key, &stop);
    });
}

/// One trace line per balances refresh phase into app-trace.log (#14055): the strip dims with no
/// evidence when the refresh fails, so the investigation can tell a dead CLI from a provider 401.
/// Same pattern as genesis.rs wake_trace.
fn balances_refresh_line(step: &str) -> String {
    format!("balances refresh: {}", crate::succession::trace_summary(step))
}

fn balances_refresh_trace(step: &str) {
    crate::changes::trace(balances_refresh_line(step));
}

/// First line of a (possibly multi-line) error string: the trace carries one bounded line, the
/// caller's Err keeps the whole trimmed stderr.
fn first_line(s: &str) -> &str {
    s.lines().next().unwrap_or("")
}

/// Re-query the providers NOW through their owner (SYSTEM-CONTRACT §4: balances belong to
/// lib/balances.mjs; the app never calls a provider itself). The strip re-reads the snapshot after.
#[tauri::command]
pub(crate) fn balances_refresh() -> Result<(), String> {
    balances_refresh_trace("start");
    let result = balances_refresh_run();
    match &result {
        Ok(()) => balances_refresh_trace("ok"),
        Err(error) => balances_refresh_trace(&format!("error: {}", first_line(error))),
    }
    result
}

fn balances_refresh_run() -> Result<(), String> {
    let out = trantor_cli::command()
        .args(["balances", "--json"])
        .output()
        .map_err(|e| format!("trantor balances: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

#[cfg(test)]
mod balances_refresh_tests {
    use super::{balances_refresh_line, first_line};

    #[test]
    fn balances_refresh_lines_name_the_phase_and_stay_on_one_bounded_line() {
        assert_eq!(balances_refresh_line("start"), "balances refresh: start");
        assert_eq!(balances_refresh_line("ok"), "balances refresh: ok");
        let long = format!("error: provider 401\n{}", "x".repeat(600));
        let line = balances_refresh_line(&long);
        assert!(!line.contains('\n'), "{line}");
        assert!(line.chars().count() < 280, "{}", line.chars().count());
    }

    #[test]
    fn a_multiline_stderr_traces_only_its_first_line() {
        assert_eq!(first_line("provider 401\nsecond\nthird"), "provider 401");
        assert_eq!(first_line(""), "");
    }
}

fn machine_id_in(dir: &std::path::Path) -> String {
    std::fs::read_to_string(dir.join("machine-id"))
        .map(|v| v.trim().to_string())
        .unwrap_or_default()
}

/// This Mac's machine key (the CLI's `hostId()`, persisted in ~/.agent-bus/machine-id), so the
/// usage strip can ask a shared hub for THIS machine's balances. Empty when the file is missing.
#[tauri::command]
pub(crate) fn machine_id() -> String {
    machine_id_in(&desktop_bus_dir())
}

/// #15459: every name a hub peer on THIS machine may carry: the runner publishes its config's
/// machineLabel when set, else hostId() (machine-id). Workspace compares a seat's machine to these
/// to decide whether its terminal lives here or behind SSH.
#[tauri::command]
pub(crate) fn own_machine_names() -> Vec<String> {
    let mut names = vec![machine_id(), crate::agent_cli::local_machine_label()];
    names.retain(|n| !n.is_empty());
    names.dedup();
    names
}

#[cfg(test)]
mod machine_id_tests {
    use super::machine_id_in;

    #[test]
    fn machine_id_is_trimmed_and_empty_when_missing() {
        let dir = std::env::temp_dir().join(format!("trantor-machine-id-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(machine_id_in(&dir), "");
        std::fs::write(dir.join("machine-id"), "laptop\n").unwrap();
        assert_eq!(machine_id_in(&dir), "laptop");
        std::fs::remove_dir_all(&dir).ok();
    }
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct OrchStatusPayload {
    pub(crate) project: String,
    pub(crate) pane: String,
    pub(crate) status: String,
    /// #11649 — Claude Code's own suggested next prompt, read off the pane's screen when the
    /// agent is idle and showing one. None while working, or when the screen shows no ghost text.
    pub(crate) suggestion: Option<String>,
}

/// Push the orchestrator's lifecycle state instead of polling for it: one per-pane
/// `pane.agent_status_changed` subscription replaces a 3s `herdr agent list` subprocess loop.
/// The stream's quiet tick doubles as the health loop (re-check pane mapping, re-seed status).
pub(crate) fn spawn_status_watcher(window: tauri::Window, project: String, stop: Arc<AtomicBool>) {
    use tauri::Emitter;
    // Emits go through an async task, never straight from this OS thread: a `window.emit()` from a
    // raw std::thread reports ok and never reaches the frontend listener (#5993).
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<OrchStatusPayload>();
    tauri::async_runtime::spawn(async move {
        while let Some(payload) = rx.recv().await {
            let ok = window.emit("orch-status", payload.clone()).is_ok();
            trace(format!(
                "status: emit pane={} st={} ok={ok}",
                payload.pane, payload.status
            ));
        }
    });
    std::thread::spawn(move || {
        // What the frontend last heard: the status AND the suggestion, so a suggestion that
        // appears or goes away under an unchanged `idle` still reaches the chat (#11649).
        let mut last: (String, Option<String>) = (String::new(), None);
        let emit = |status: &str, pane: &str, suggestion: Option<String>, last: &mut (String, Option<String>)| -> bool {
            if last.0 == status && last.1 == suggestion {
                trace(format!("status: emit skipped (unchanged) pane={pane} st={status}"));
                return true;
            }
            *last = (status.to_string(), suggestion.clone());
            tx.send(OrchStatusPayload {
                project: project.clone(),
                pane: pane.to_string(),
                status: status.to_string(),
                suggestion,
            })
            .is_ok()
        };
        // The suggestion rides the status path (#11649): read the screen only where an idle input
        // line can show one, on the frames and quiet ticks this watcher already handles.
        let read_suggestion = |status: &str, pane: &str| -> Option<String> {
            if !cc_suggestion::status_shows_suggestion(status) {
                return None;
            }
            let found = cc_suggestion::suggestion_for(pane);
            trace(format!("status: suggestion pane={pane} st={status} found={}", found.is_some()));
            found
        };
        let orch_pane = |project: &str| -> Option<String> {
            let rows = std::fs::read_to_string(desktop_bus_dir().join("crew-windows.txt"))
                .unwrap_or_default();
            orch_pane_from_rows(&rows, project)
        };
        let nap = |stop: &AtomicBool, ticks: u32| -> bool {
            for _ in 0..ticks {
                if stop.load(Ordering::SeqCst) {
                    return false;
                }
                std::thread::sleep(Duration::from_millis(500));
            }
            true
        };
        trace(format!("status: watcher start project={project}"));
        while !stop.load(Ordering::SeqCst) {
            let Some(pane) = orch_pane(&project) else {
                trace(format!("status: no orch pane for project={project}"));
                if !emit("none", "", None, &mut last) {
                    return;
                }
                if !nap(&stop, 10) {
                    return;
                }
                continue;
            };
            // #14644: herdr's published status can stay `working` for an idle Claude pane, so the
            // seed and every quiet tick defer to the transcript's turn end when it has one. Live
            // frames stay herdr's: they are real transitions, and a prompt row can land a beat
            // after herdr sees the turn start.
            let reconciled = |st: String| -> String {
                crate::turn_state::reconcile_orch_status(&st, crate::turn_state::orch_turn_state(&project))
            };
            let seeded = reconciled(herdr::agent_status(&pane).unwrap_or_else(|| "unknown".to_string()));
            trace(format!("status: seed pane={pane} st={seeded}"));
            let seeded_suggestion = read_suggestion(&seeded, &pane);
            if !emit(&seeded, &pane, seeded_suggestion, &mut last) {
                return;
            }
            // Consecutive quiet ticks whose socket query came back None. One is a doubt; three
            // in a row is a dead subscription — the stream that froze on `working` for 40
            // minutes (#5993) never errored, it just went silent. Break and resubscribe: the
            // fresh pass re-seeds from one socket query on arrival.
            let mut dead_ticks: u32 = 0;
            // A 5s quiet tick (#14644): the tick is where a turn end herdr never reports reaches
            // the chat, so the working line and the suggestion pills follow within seconds.
            match herdr::subscribe_status(&pane, Duration::from_secs(5)) {
                Ok(mut stream) => {
                  trace(format!("status: subscribed pane={pane}"));
                  loop {
                    if stop.load(Ordering::SeqCst) {
                        trace(format!("status: watcher stopped (stop flag) pane={pane}"));
                        return;
                    }
                    match stream.next_line() {
                        Ok(Some(line)) => {
                            // The stop flag can flip while next_line() was blocked waiting on
                            // the socket — an unwatched thread must never emit the frame it woke
                            // up with (#6113: a stale orch-status after chat_unwatch already ran).
                            if stop.load(Ordering::SeqCst) {
                                trace(format!("status: watcher stopped (stop flag) pane={pane}"));
                                return;
                            }
                            let parsed = herdr::status_from_frame(&line, &pane);
                            let head: String = line.trim().chars().take(220).collect();
                            trace(format!("status: frame parsed={parsed:?} raw={head}"));
                            if let Some(st) = parsed {
                                let mut suggestion = read_suggestion(&st, &pane);
                                if !emit(&st, &pane, suggestion.clone(), &mut last) {
                                    return;
                                }
                                // Claude Code writes its suggestion a beat AFTER the turn ends: when
                                // idle shows none yet, look again twice, bounded, before leaving it
                                // to the quiet tick. Frames that arrive meanwhile wait in the socket.
                                if suggestion.is_none() && cc_suggestion::status_shows_suggestion(&st) {
                                    for wait in [3, 6] {
                                        if !nap(&stop, wait) {
                                            return;
                                        }
                                        suggestion = read_suggestion(&st, &pane);
                                        if suggestion.is_some() {
                                            if !emit(&st, &pane, suggestion.clone(), &mut last) {
                                                return;
                                            }
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                        Ok(None) => {
                            // Quiet tick: is this still the orch pane, and did we miss a frame?
                            if orch_pane(&project).as_deref() != Some(pane.as_str()) {
                                trace(format!("status: orch pane moved away from {pane}, resubscribing"));
                                break;
                            }
                            let st = herdr::agent_status(&pane);
                            trace(format!("status: quiet tick pane={pane} agent_status={st:?}"));
                            match st {
                                Some(st) => {
                                    let st = reconciled(st);
                                    dead_ticks = 0;
                                    let suggestion = read_suggestion(&st, &pane);
                                    if !emit(&st, &pane, suggestion, &mut last) {
                                        return;
                                    }
                                }
                                None => {
                                    dead_ticks += 1;
                                    if dead_ticks >= 3 {
                                        app_trace(&format!(
                                            "status: pane={pane} agent_status=None for {dead_ticks} quiet ticks — resubscribing"
                                        ));
                                        break;
                                    }
                                }
                            }
                        }
                        Err(e) => {
                            trace(format!("status: stream error pane={pane} err={e}"));
                            break;
                        }
                    }
                  }
                }
                Err(e) => {
                    trace(format!("status: subscribe failed pane={pane} err={e}"));
                    if !nap(&stop, 6) {
                        return;
                    }
                }
            }
        }
        trace(format!("status: watcher exit project={project}"));
    });
}

/// `current` keeps the old shape's meaning (the tail cursor at seed time); `generation` is the
/// token chat_unwatch must echo back so a stale unwatch can't kill a fresher watcher (#6113).
#[derive(Debug, Clone, Serialize)]
pub(crate) struct ChatWatchResult {
    pub(crate) current: u64,
    pub(crate) generation: u64,
}

#[tauri::command]
pub(crate) fn chat_watch(window: tauri::Window, project: String, session_id: Option<String>) -> Result<ChatWatchResult, String> {
    let project = project.trim().to_string();
    if project.is_empty() {
        return Err("project is required".into());
    }
    let pinned = session_id.is_some();
    let sid = match session_id.as_deref() {
        Some(id) => id.to_string(),
        None => orch_session_id(&project)
            .ok_or_else(|| "no orchestrator session for this project yet".to_string())?,
    };
    let path = match session_id.as_deref() {
        Some(id) => sessions::claude_transcript_path(&project, id)?,
        None => orchestrator_transcript_path(&project, &sid)?,
    };
    let (tail, current, meta) = seed_tail(&path);
    let watcher_key = chat_watcher_key(&project, session_id.as_deref());

    let (generation, stop, is_new) = chat_watchers_watch(&watcher_key);
    if !is_new {
        trace(format!("chat_watch key={watcher_key} pinned={pinned} existing=true generation={generation}"));
        return Ok(ChatWatchResult { current, generation });
    }
    trace(format!("chat_watch key={watcher_key} pinned={pinned} existing=false generation={generation}"));

    if !pinned {
        spawn_status_watcher(window.clone(), project.clone(), Arc::clone(&stop));
    }
    spawn_chat_watcher(window, project, sid, path, pinned, watcher_key, tail, meta, stop);
    Ok(ChatWatchResult { current, generation })
}

#[tauri::command]
pub(crate) fn chat_unwatch(project: String, session_id: Option<String>, generation: Option<u64>) {
    let project = project.trim();
    if project.is_empty() {
        return;
    }
    let key = chat_watcher_key(project, session_id.as_deref());
    let stop = chat_watchers_unwatch(&key, generation);
    trace(format!(
        "chat_unwatch key={key} found={} generation={generation:?}",
        stop.is_some()
    ));
    if let Some(stop) = stop {
        stop.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod chat_watcher_tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// A key unique to this test run, so parallel `cargo test` threads sharing the global
    /// CHAT_WATCHERS map never collide with each other.
    fn unique_key(name: &str) -> String {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        format!("chat-watcher-test-{name}-{nonce}")
    }

    #[test]
    fn handoff_rejects_stale_generation_before_old_task_finishes() {
        let key = unique_key("handoff");
        let (old, retiring, _) = chat_watchers_watch(&key);
        retiring.store(true, Ordering::SeqCst);
        let (next, successor, started) = chat_watchers_watch(&key);
        assert!(started && next != old, "a retiring task cannot own the successor");
        forget_chat_watcher(&key, &retiring);
        assert!(chat_watchers_unwatch(&key, Some(old)).is_none());
        assert!(Arc::ptr_eq(&chat_watchers_unwatch(&key, Some(next)).unwrap(), &successor));
    }

    #[test]
    fn stale_unwatch_with_old_generation_does_not_stop_fresh_watcher() {
        let key = unique_key("stale-vs-fresh");

        // The old watcher: created, then its own task tears itself down the way
        // spawn_chat_watcher's loop does on natural exit (forget_chat_watcher), leaving the
        // stop flag alone — this mirrors a watcher that finished without ever being unwatched.
        let (old_generation, old_stop, old_is_new) = chat_watchers_watch(&key);
        assert!(old_is_new);
        forget_chat_watcher(&key, &old_stop);

        // A fresh chat_watch for the SAME key lands next, minting a new generation.
        let (fresh_generation, fresh_stop, fresh_is_new) = chat_watchers_watch(&key);
        assert!(fresh_is_new, "fresh watch must recreate the entry once the old one is gone");
        assert_ne!(old_generation, fresh_generation, "each watch gets its own generation token");

        // The stale unwatch — still carrying the OLD generation — arrives late and must be a
        // no-op against the fresh entry.
        let stopped = chat_watchers_unwatch(&key, Some(old_generation));
        assert!(stopped.is_none(), "a stale generation must not match the fresh entry");
        assert!(!fresh_stop.load(Ordering::SeqCst), "the fresh watcher's stop flag must be untouched");

        // The fresh entry is still there, unharmed.
        let (still_generation, _, still_is_new) = chat_watchers_watch(&key);
        assert!(!still_is_new, "the fresh entry must still be registered");
        assert_eq!(still_generation, fresh_generation);

        // A matching-generation unwatch DOES stop it.
        let stopped = chat_watchers_unwatch(&key, Some(fresh_generation));
        assert!(stopped.is_some(), "the matching generation must be allowed to stop the watcher");
        stopped.unwrap().store(true, Ordering::SeqCst);
        assert!(fresh_stop.load(Ordering::SeqCst), "the shared stop flag must now be set");

        // And the entry is gone from the map.
        let (_, _, recreated_is_new) = chat_watchers_watch(&key);
        assert!(recreated_is_new, "unwatch must have removed the entry");
        forget_chat_watcher(&key, &fresh_stop); // cleanup: don't leak this test's key into CHAT_WATCHERS
    }

    #[test]
    fn unwatch_with_no_generation_keeps_old_caller_behavior() {
        let key = unique_key("no-generation");
        let (_, stop, is_new) = chat_watchers_watch(&key);
        assert!(is_new);

        // An older caller that never learned about generations passes None — it should still
        // unconditionally stop whatever is at the key, exactly like before this fix.
        let stopped = chat_watchers_unwatch(&key, None);
        assert!(stopped.is_some());
        assert!(Arc::ptr_eq(&stopped.unwrap(), &stop));
    }
}

fn forget_file_watcher(key: &FileWatchKey, stop: &Arc<AtomicBool>) {
    let mut g = lock_or_recover(&FILE_WATCHERS);
    if let Some(map) = g.as_mut() {
        if map.get(key).is_some_and(|entry| Arc::ptr_eq(&entry.stop, stop)) {
            map.remove(key);
        }
    }
}

pub(crate) fn is_ignored(path: &Path, ignore_list: &[&str]) -> bool {
    path.components().any(|c| ignore_list.contains(&c.as_os_str().to_string_lossy().as_ref()))
}

fn start_file_watch(
    root: std::path::PathBuf,
    project: String,
    seat: Option<String>,
    emit: impl Fn(Vec<String>) -> bool + Send + 'static,
) -> Result<(), String> {
    let mut guard = lock_or_recover(&FILE_WATCHERS);
    let map = guard.get_or_insert_with(std::collections::HashMap::new);
    let key = FileWatchKey { root: root.clone(), project: project.clone(), seat };
    if map.contains_key(&key) {
        return Ok(());
    }
    let stop = Arc::new(AtomicBool::new(false));
    let stop_clone = Arc::clone(&stop);
    let (tx, rx) = std::sync::mpsc::channel();
    let mut watcher = notify::recommended_watcher(move |res| {
        crate::guard_boundary("notify file watcher callback", || {
            if let Ok(event) = res {
                let _ = tx.send(event);
            }
        });
    }).map_err(|e| format!("failed to create watcher: {e}"))?;
    watcher.watch(&root, notify::RecursiveMode::Recursive)
        .map_err(|e| format!("failed to watch {project}: {e}"))?;
    // The registry owns the native watcher after this command returns. A stop flag alone
    // does not keep notify's OS subscription alive (#14486).
    map.insert(key.clone(), FileWatch { stop, _watcher: watcher });
    drop(guard);

    // FSEvents reports real paths: a root reached through a symlink (macOS /var -> /private/var,
    // a symlinked projects folder) must be stripped by its real path too, or nothing matches.
    let real_root = std::fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let mut batch: Vec<String> = Vec::new();
        let mut last_emit = Instant::now();
        while !stop_clone.load(Ordering::SeqCst) {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(event) => {
                    // Reading the editor's file can itself emit Access events on Linux.
                    // Only mutations should trigger another read.
                    if !(event.kind.is_create() || event.kind.is_modify() || event.kind.is_remove()) {
                        continue;
                    }
                    for path in event.paths {
                        let rel = path.strip_prefix(&root).or_else(|_| path.strip_prefix(&real_root)).unwrap_or(&path);
                        let rel_str = rel.to_string_lossy().to_string();
                        if !rel_str.is_empty() && !is_ignored(rel, TREE_SKIP) {
                            batch.push(rel_str);
                        }
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(_) => break,
            }
            if last_emit.elapsed() >= Duration::from_millis(200) && !batch.is_empty() {
                let mut paths = std::mem::take(&mut batch);
                paths.sort();
                paths.dedup();
                last_emit = Instant::now();
                if stop_clone.load(Ordering::SeqCst) || !emit(paths) {
                    break;
                }
            }
        }
        stop_clone.store(true, Ordering::SeqCst);
        forget_file_watcher(&key, &stop_clone);
    });
    Ok(())
}

#[tauri::command]
pub(crate) fn file_watch(window: tauri::Window, project: String, seat: Option<String>) -> Result<(), String> {
    use tauri::Emitter;
    let project = project.trim().to_string();
    if project.is_empty() {
        return Err("project is required".into());
    }
    let root = source_root_read(&project, seat.as_deref())?;
    let event_project = project.clone();
    let event_seat = seat.clone();
    start_file_watch(root, project, seat, move |paths| {
        window.emit("file-changed", serde_json::json!({ "project": event_project, "seat": event_seat, "paths": paths })).is_ok()
    })
}

#[tauri::command]
pub(crate) fn file_unwatch(project: String, seat: Option<String>) {
    let mut guard = lock_or_recover(&FILE_WATCHERS);
    if let Some(map) = guard.as_mut() {
        map.retain(|key, entry| {
            let keep = key.project != project.trim() || key.seat != seat;
            if !keep { entry.stop.store(true, Ordering::SeqCst); }
            keep
        });
    }
}

#[cfg(test)]
#[path = "file_watch_tests.rs"]
mod file_watch_tests;

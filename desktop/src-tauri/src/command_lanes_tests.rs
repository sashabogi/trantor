use super::*;
use std::sync::mpsc;
use std::time::Duration;

const SOON: Duration = Duration::from_secs(10);

/// Commands that stay on the main thread on purpose: AppKit, or no file, socket or process.
const MAIN: &[&str] = &[
    "absolute_path", "answer_all_keystrokes", "answer_keystrokes", "app_log",
    "drag_pasteboard_images", "ghost_cancel", "handoff_drill_finish", "hang_checkpoint",
    "hang_restore", "key_drill_finish", "key_drill_post", "phone_preview_targets",
    "setup_install_cancel",
];

fn plain(command: &str) -> Lane {
    lane(command, |_| None)
}

fn threaded(job: Job) {
    std::thread::spawn(job);
}

#[test]
fn herdr_reads_never_run_on_the_main_thread() {
    // The three that spin reports caught in recvfrom on the main thread (#16846).
    for command in ["pane_agent", "subagents_list", "orchestrator_status"] {
        assert_eq!(plain(command), Lane::Any, "{command}");
    }
}

#[test]
fn input_keeps_its_order_per_pane_and_per_terminal() {
    let to = |value: &'static str| move |_: &str| Some(value.to_string());
    assert_eq!(lane("pane_send", to("w1:p1")), lane("pane_keys", to("w1:p1")));
    assert_eq!(lane("pane_send", to("w1:p1")), lane("ask_answer", to("w1:p1")));
    assert_ne!(lane("pane_send", to("w1:p1")), lane("pane_send", to("w1:p2")));
    assert_eq!(lane("term_write", to("3")), Lane::Ordered("term:3".into()));
    assert_eq!(lane("term_write", to("3")), lane("term_resize", to("3")));
    assert_eq!(lane("term_detach", to("3")), Lane::Any, "a detach must pass a stuck write");
}

/// Every `#[tauri::command]` that is a plain fn, by name.
fn blocking_commands(source: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut lines = source.lines().map(str::trim);
    while let Some(line) = lines.next() {
        if line != "#[tauri::command]" {
            continue;
        }
        let Some(signature) = lines.find(|l| l.contains("fn ")) else { break };
        let Some((before, after)) = signature.split_once("fn ") else { break };
        if !before.contains("async") {
            let name = after.split(['(', '<']).next().unwrap_or_default();
            found.push(name.to_string());
        }
    }
    found
}

fn sources(dir: &std::path::Path, into: &mut Vec<String>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            sources(&path, into);
        } else if path.extension().is_some_and(|e| e == "rs") {
            into.extend(blocking_commands(&std::fs::read_to_string(path).unwrap()));
        }
    }
}

#[test]
fn every_plain_command_has_a_lane_or_is_named_as_a_main_thread_one() {
    let mut commands = Vec::new();
    sources(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut commands);
    assert!(commands.len() > 80, "the scan found only {}", commands.len());
    let on_main: Vec<_> = commands
        .iter()
        .filter(|c| plain(c) == Lane::Main && !MAIN.contains(&c.as_str()))
        .collect();
    assert!(on_main.is_empty(), "these block the window: {on_main:?}");
    let by_project = BY_PROJECT.iter().flat_map(|(_, commands)| commands.iter());
    for name in ANY.iter().chain(CONFIG).chain(MAIN).chain(by_project) {
        assert!(commands.iter().any(|c| c == name), "{name} is not a plain command any more");
    }
}

#[test]
fn a_stuck_job_holds_back_only_its_own_lane() {
    let (release, held) = mpsc::channel::<()>();
    let (tell, heard) = mpsc::channel();
    let send = |lane: Lane, name: &'static str| {
        let tell = tell.clone();
        run(lane, threaded, Box::new(move || tell.send(name).unwrap()));
    };
    let stuck = Lane::Ordered("stuck".into());
    run(stuck.clone(), threaded, Box::new(move || held.recv().unwrap()));
    send(stuck.clone(), "first");
    send(stuck, "second");
    send(Lane::Ordered("other".into()), "other");
    assert_eq!(heard.recv_timeout(SOON), Ok("other"));
    assert!(heard.try_recv().is_err(), "nothing overtakes the stuck job");
    release.send(()).unwrap();
    assert_eq!(heard.recv_timeout(SOON), Ok("first"));
    assert_eq!(heard.recv_timeout(SOON), Ok("second"));
}

#[test]
fn an_emptied_lane_starts_again() {
    let (tell, heard) = mpsc::channel();
    for n in 0..50 {
        let tell = tell.clone();
        run(Lane::Ordered("again".into()), threaded, Box::new(move || tell.send(n).unwrap()));
        assert_eq!(heard.recv_timeout(SOON), Ok(n));
    }
}

#[test]
fn unsaved_words_never_wait_for_a_commit() {
    let seat = |command: &str, seat: &str| {
        lane(command, |name| match name {
            "project" => Some("a".into()),
            "seat" => Some(seat.to_string()),
            _ => None,
        })
    };
    assert_ne!(seat("rename_file", "glm"), seat("draft_persist", "glm"));
    assert_ne!(seat("rename_file", "glm"), seat("rename_file", "kimi"));
    assert_eq!(seat("rename_file", "glm"), seat("file_write_plain", "glm"));
}

/// The lane of `command` when it is called for `project`.
fn of(command: &str, project: &str) -> Lane {
    lane(command, |name| (name == "project").then(|| project.to_string()))
}

#[test]
fn a_project_never_waits_for_another() {
    for command in BY_PROJECT.iter().flat_map(|(_, commands)| commands.iter()) {
        assert_ne!(of(command, "a"), of(command, "b"), "{command}");
        assert_ne!(of(command, "a"), Lane::Main, "{command}");
    }
    assert_eq!(of("file_write_plain", "a"), of("rename_file", "a"));
    assert_eq!(of("orchestrator_open", "a"), of("orchestrator_switch_start", "a"));
}

#[test]
fn a_slow_cli_never_holds_config_json() {
    for command in ["autonomy_set", "orchestrator_open", "operator_checkout_set"] {
        assert_ne!(of(command, "a"), of("composer_draft_set", "a"), "{command}");
    }
    assert_eq!(of("autonomy_set", "a"), of("autonomy_set", "b"), "one file, written without a lock");
}

#[test]
fn a_job_that_runs_too_long_is_named_once() {
    let (release, held) = mpsc::channel::<()>();
    let (tell, started) = mpsc::channel();
    let job = Box::new(move || {
        tell.send(()).unwrap();
        held.recv().unwrap();
        tell.send(()).unwrap();
    });
    threaded(timed("a slow one".into(), job));
    started.recv_timeout(SOON).unwrap();
    let ours = |limit| overdue(limit).into_iter().filter(|n| n == "a slow one").count();
    assert_eq!(ours(Duration::from_secs(3600)), 0);
    assert_eq!(ours(Duration::ZERO), 1);
    assert_eq!(ours(Duration::ZERO), 0);
    release.send(()).unwrap();
    started.recv_timeout(SOON).unwrap();
}

#[test]
fn local_history_search_yields_as_an_async_command() {
    assert_eq!(plain("history_search"), Lane::Main);
}

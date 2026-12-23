//! WebKit hands every command to the main thread, and a plain `fn` command runs there. One slow
//! herdr reply then freezes the window, and a queue of them looked like a hang (#16846).
//! Here each such command is sent to a worker, in order where the order matters.
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Mutex, MutexGuard};

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Lane {
    /// Runs where it arrived. Async commands belong here too: they leave by themselves.
    Main,
    Any,
    /// One at a time, in the order they arrived, among commands with the same key.
    Ordered(String),
}

pub(crate) type Job = Box<dyn FnOnce() + Send>;

/// Reads: herdr, ssh, git, transcripts and files.
const ANY: &[&str] = &[
    "ask_drill_close", "ask_drill_probe", "ask_target", "attachment_info", "commits_exist",
    "count_folder_files", "file_diff", "file_stat", "genesis_read_brief", "handoff_drill_probe",
    "handoff_in_progress", "handoff_states", "local_sessions", "machine_id", "machine_ssh",
    "orch_restorables", "orchestrator_chat", "orchestrator_status", "orchestrator_switch_log",
    "orchestrator_switch_records", "orchestrator_switch_settings", "own_machine_names",
    "pane_agent", "paths_exist", "project_changes", "project_files", "project_icon",
    "project_sessions", "read_file", "read_file_at_head", "read_image", "remote_herdr_surface",
    "resolve_link_path", "reveal_path", "save_pasted_image", "search_files", "seat_diff",
    "seat_state", "startup_trust_prompt", "subagent_tail", "subagents_list", "wake_in_progress",
    // Kills the child, which also frees a write stuck in that terminal's lane.
    "term_detach",
];

/// config.json is read, changed and written back whole, so these must never overlap.
const CONFIG: &[&str] = &[
    "autonomy_set", "composer_draft_get", "composer_draft_set", "dismissed_sessions_clear",
    "dismissed_sessions_dismiss", "dismissed_sessions_list", "hub_for_project", "known_projects",
    "onboarding_close", "onboarding_get", "onboarding_has_hub_pin", "onboarding_reopen",
    "onboarding_set_step", "operator_checkout_set", "project_dev_root", "project_folder_set",
    "project_lens_get", "project_lens_set", "project_model_get", "project_model_pick",
    "projects_root_get", "projects_root_set", "relay_chat_get", "relay_chat_set",
    "relay_preview_get", "relay_preview_set", "right_panel_get", "right_panel_set",
];

const FILES: &[&str] = &[
    "create_file", "delete_file", "delete_folder", "draft_forget", "draft_load", "draft_persist",
    "file_write_plain", "move_path", "rename_file", "rename_folder", "replace_text",
];

const WATCH: &[&str] = &["ask_watch", "chat_unwatch", "chat_watch", "file_unwatch", "file_watch"];

const OPEN: &[&str] = &["orchestrator_open", "orchestrator_switch_start"];

/// Where `command` runs. `arg` reads one of its arguments as text.
pub(crate) fn lane(command: &str, arg: impl Fn(&str) -> Option<String>) -> Lane {
    let keyed = |group: &str, name: &str| {
        Lane::Ordered(format!("{group}:{}", arg(name).unwrap_or_default()))
    };
    match command {
        "ask_answer" | "pane_keys" | "pane_send" => keyed("pane", "target"),
        "term_resize" | "term_write" => keyed("term", "sub"),
        c if ANY.contains(&c) => Lane::Any,
        c if CONFIG.contains(&c) => Lane::Ordered("config".into()),
        c if FILES.contains(&c) => Lane::Ordered("files".into()),
        c if WATCH.contains(&c) => Lane::Ordered("watch".into()),
        c if OPEN.contains(&c) => Lane::Ordered("open".into()),
        _ => Lane::Main,
    }
}

/// A key is present exactly while a worker drains it.
static WAITING: Mutex<BTreeMap<String, VecDeque<Job>>> = Mutex::new(BTreeMap::new());

fn waiting() -> MutexGuard<'static, BTreeMap<String, VecDeque<Job>>> {
    WAITING.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `spawn` starts one job on a worker thread. A job must not panic: the lane would stay taken.
pub(crate) fn run(lane: Lane, spawn: impl FnOnce(Job), job: Job) {
    match lane {
        Lane::Main => job(),
        Lane::Any => spawn(job),
        Lane::Ordered(key) => {
            {
                let mut lanes = waiting();
                if let Some(queue) = lanes.get_mut(&key) {
                    queue.push_back(job);
                    return;
                }
                lanes.insert(key.clone(), VecDeque::new());
            }
            spawn(Box::new(move || drain(&key, job)));
        }
    }
}

fn drain(key: &str, first: Job) {
    let mut next = Some(first);
    while let Some(job) = next {
        job();
        let mut lanes = waiting();
        next = lanes.get_mut(key).and_then(VecDeque::pop_front);
        if next.is_none() {
            lanes.remove(key);
        }
    }
}

#[cfg(test)]
#[path = "command_lanes_tests.rs"]
mod tests;

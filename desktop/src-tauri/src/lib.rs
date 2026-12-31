// Doctrine rule 6, card #6448: production code never panics on an unwrap. The deny is lifted for
// test builds, where an expect IS the assertion and a panic IS the failure report.
#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used))]

mod browser;
mod code_attribution;
mod herdr;
mod session_check;
mod screen_prompt;
mod shell_terminal;
mod ask_type;
mod asks;
#[cfg(debug_assertions)]
pub use asks::probe_picker;
mod dismissals;
mod genesis;
mod genesis_folder;
mod startup_trust;
mod graft_cli;
#[cfg(test)]
mod test_support;
mod right_panel;
mod cc_suggestion;
mod composer_draft;
mod project_lens;
mod projects_folder;
mod project_model;
mod ghost;
mod handoff_drill;
mod handoff_state;
mod orchestrator_switch;
mod unattended;
mod identity_env;
mod key_drill;
mod onboarding;
mod provider_accounts;
mod setup_check;
pub mod identity;
mod sessions;
mod terminal;
mod pane_access;
mod remote_terminal;
mod trantor_cli;
mod trantor_cli_update;
mod extensions;
mod window_state_save;
mod bounded;
mod command_lanes;
mod config_file;
mod git_call;
mod hang_decision;
mod hang_stack;
mod hang_watchdog;
mod slow_work;
mod terminal_path;
mod project_window;
mod project_window_route;
mod local_hub;
mod setup;
mod hub;
mod crew_controls;
mod machine_flow;
mod files;
mod text_search;
mod output_log;
mod problems;
mod chat;
mod transcript_facts;
mod link_exists;
mod local_servers;
mod preview_probe;
mod watchers;
mod panes;
mod direct_agents;
mod api_retry;
mod turn_state;
mod pane_mode;
mod agent_cli;
mod file_ops;
mod settings;
mod remote;
mod phone_publish;
mod icon_image;
mod icon_find;
mod icons;
mod local_sessions;
mod subagents;
mod succession;
mod drafts;
mod drag_pasteboard;
mod drag_trace;
mod git_panel;
mod ci_status;
mod git_pr;
mod git_scope;
mod git_checkout;
mod git_branch;
mod git_commit;
mod git_history;
mod git_worktrees;
mod remote_seat;
mod update;
mod native_notify;
mod app;
mod changes;
#[allow(unused_imports)]
use hub::*;
#[allow(unused_imports)]
use files::*;
#[allow(unused_imports)]
use chat::*;
#[allow(unused_imports)]
use watchers::*;
#[allow(unused_imports)]
use panes::*;
use direct_agents::*;
#[allow(unused_imports)]
use file_ops::*;
#[allow(unused_imports)]
use settings::*;
#[allow(unused_imports)]
use icons::*;
#[allow(unused_imports)]
use local_sessions::*;
#[allow(unused_imports)]
use succession::*;
#[allow(unused_imports)]
use drafts::*;
#[allow(unused_imports)]
use drag_pasteboard::*;
#[allow(unused_imports)]
use git_panel::*;
#[allow(unused_imports)]
use git_pr::*;
#[allow(unused_imports)]
use git_scope::*;
#[allow(unused_imports)]
use git_checkout::*;
#[allow(unused_imports)]
use git_branch::*;
#[allow(unused_imports)]
use git_commit::*;
#[allow(unused_imports)]
use git_history::*;
#[allow(unused_imports)]
use git_worktrees::*;
#[allow(unused_imports)]
use remote_seat::*;
#[allow(unused_imports)]
use update::*;
#[allow(unused_imports)]
use app::*;
/// main.rs calls this: the Tauri entry point keeps its crate-root name after the split.
pub use app::run;
#[allow(unused_imports)]
use changes::*;

use notify::Watcher;
use serde::Serialize;
use std::collections::BTreeMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use std::time::{Duration, Instant, SystemTime};

/// A poisoned lock means another thread panicked while holding it. Every Mutex in this app guards
/// a plain registry, not an invariant a panic could have broken halfway, so the honest move is to
/// keep serving the state rather than cascade one thread's panic into every later caller (#6448).
pub(crate) fn lock_or_recover<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Catch panics in platform callbacks before they cross an extern C boundary (#5917).
/// Log the boundary and let the caller decide whether to continue.
pub(crate) fn guard_boundary<R>(boundary: &str, body: impl FnOnce() -> R) -> Option<R> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(body)) {
        Ok(value) => Some(value),
        Err(payload) => {
            append_panic_log(&panic_payload_message(&*payload), boundary, "");
            None
        }
    }
}

#[cfg(test)]
mod boundary_guard_tests {
    use super::*;

    #[test]
    fn a_panicking_callback_is_trapped_and_named_in_the_panic_log() {
        let _lock = local_sessions::BUS_DIR_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let prior = std::env::var("AGENT_BUS_DIR").ok();
        let dir = std::env::temp_dir().join(format!("t6448-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("temp bus dir");
        unsafe { std::env::set_var("AGENT_BUS_DIR", &dir) };
        let log = dir.join("app-panics.log");
        let _ = std::fs::remove_file(&log);

        assert_eq!(guard_boundary("drill", || 7), Some(7), "a clean body returns its value");

        let hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let trapped: Option<()> = guard_boundary("fsevents drill", || panic!("callback blew up"));
        std::panic::set_hook(hook);
        assert_eq!(trapped, None, "the panic is swallowed, not propagated");

        let written = std::fs::read_to_string(&log).expect("the guard wrote a record");
        assert!(written.contains("callback blew up"), "the message survives: {written}");
        assert!(written.contains("fsevents drill"), "the boundary is named: {written}");

        match prior {
            Some(v) => unsafe { std::env::set_var("AGENT_BUS_DIR", v) },
            None => unsafe { std::env::remove_var("AGENT_BUS_DIR") },
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

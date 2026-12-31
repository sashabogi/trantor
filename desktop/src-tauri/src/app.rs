#[allow(unused_imports)]
use super::*;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// Seconds since the epoch as text; the panic hook must not pull in a date crate or allocate much.
pub(crate) fn chrono_free_now() -> String {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs().to_string())
        .unwrap_or_else(|_| "0".to_string())
}

/// The message inside a panic payload: `panic!("...")` arrives as `&str`, `panic!(String)` as
/// `String`, and everything else still gets a named line rather than vanishing (#5917).
pub(crate) fn panic_payload_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| (*s).to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "non-string panic payload".to_string())
}

/// One app-panics.log record. The crash reports of #5917 showed ONLY the abort, so the record
/// carries everything they never can: the message, the thread, the location, the backtrace.
pub(crate) fn panic_log_line(now: &str, thread: &str, msg: &str, loc: &str, backtrace: &str) -> String {
    if backtrace.is_empty() {
        format!("{now} thread={thread} {msg} at {loc}\n")
    } else {
        format!("{now} thread={thread} {msg} at {loc}\n{backtrace}\n")
    }
}

/// Append one panic record to ~/.agent-bus/app-panics.log. Fail-open by construction: a logging
/// error is dropped, never allowed to become a second panic inside the panic path.
pub(crate) fn append_panic_log(msg: &str, loc: &str, backtrace: &str) {
    let line = panic_log_line(
        &chrono_free_now(),
        std::thread::current().name().unwrap_or("?"),
        msg,
        loc,
        backtrace,
    );
    let path = desktop_bus_dir().join("app-panics.log");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        use std::io::Write;
        let _ = f.write_all(line.as_bytes());
    }
}

/// A panic on the main thread inside AppKit's sendEvent cannot unwind: SIGABRT, and the crash report
/// shows only the abort (#5917, #6317). This hook writes the message, location, thread and backtrace
/// BEFORE the abort. The default hook still runs after.
pub(crate) fn install_panic_hook() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let msg = panic_payload_message(info.payload());
        let loc = info
            .location()
            .map(|l| format!("{}:{}", l.file(), l.line()))
            .unwrap_or_else(|| "unknown location".to_string());
        let backtrace = std::backtrace::Backtrace::force_capture().to_string();
        append_panic_log(&msg, &loc, &backtrace);
        default_hook(info);
    }));
}

type Invoke = tauri::ipc::Invoke<tauri::Wry>;
type Handler = fn(Invoke) -> bool;

/// #5917 guard: tauri has no catch_unwind, so a panic in any command would unwind through
/// the AppKit extern "C" callback and abort. Catch: log it, drop the invoke, the app lives.
fn guarded(handler: Handler, invoke: Invoke) -> bool {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || handler(invoke))) {
        Ok(handled) => handled,
        Err(payload) => {
            // Log and report the invoke as unhandled; JS sees a rejected command instead
            // of the process it was talking to dying mid-keystroke.
            append_panic_log(
                &format!("invoke handler: {}", panic_payload_message(&*payload)),
                "desktop_lib invoke_handler guard",
                "",
            );
            false
        }
    }
}

fn invoke_arg(invoke: &Invoke, name: &str) -> Option<String> {
    let tauri::ipc::InvokeBody::Json(args) = invoke.message.payload() else { return None };
    argument(name, args.get(name)?)
}

/// A pane has one line whatever it is called by: `chat:7` counts as the pane behind it.
fn argument(name: &str, value: &serde_json::Value) -> Option<String> {
    let text = match value {
        serde_json::Value::Null => return None,
        serde_json::Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    Some(if name == "target" { crate::watchers::pane_behind(&text) } else { text })
}

/// Keeps blocking commands off the main thread (command_lanes.rs).
fn dispatch(handler: Handler, invoke: Invoke) -> bool {
    use crate::command_lanes::{lane, run, timed, Lane};
    let lane = lane(invoke.message.command(), |name| invoke_arg(&invoke, name));
    if lane == Lane::Main {
        return guarded(handler, invoke);
    }
    let resolver = invoke.resolver.clone();
    let name = match &lane {
        Lane::Ordered(key) => format!("{} in {key}", invoke.message.command()),
        _ => invoke.message.command().to_string(),
    };
    let job = Box::new(move || {
        if !guarded(handler, invoke) {
            resolver.reject("The command failed. The crash log has the reason.");
        }
    });
    run(lane, |job| drop(tauri::async_runtime::spawn_blocking(job)), timed(name, job));
    true
}

/// #6317 acceptance drill: TRANTOR_PANIC_DRILL=1 reproduces the tao crash shape, a panic unwinding
/// through a plain `extern "C" fn` boundary, headless before tauri::Builder. Proves the hook sees
/// the ORIGINAL panic as well as the compiler's "cannot unwind" one.
pub(crate) fn run_panic_drill() -> ! {
    fn panics_directly(arg: u32) -> u32 {
        if arg == std::hint::black_box(arg) {
            panic!("panic-drill: original panic message (#6317)");
        }
        arg
    }
    extern "C" fn nounwind_boundary(arg: u32) -> u32 {
        panics_directly(arg)
    }
    std::hint::black_box(nounwind_boundary(std::hint::black_box(1)));
    unreachable!("nounwind_boundary should have aborted the process");
}

/// #6317: launching via `open -a` (as the operator does) points the process's stderr at
/// `/dev/null` — the default panic hook's own crash summary, and anything AppKit itself
/// prints about the abort, has nowhere to land. Reopen fd 2 onto a real file before anything
/// can write to it. Fail-open: if the file can't be opened, stderr just stays wherever it was.
pub(crate) fn redirect_stderr_to_log() {
    let path = desktop_bus_dir().join("app-stderr.log");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        use std::os::unix::io::AsRawFd;
        let fd = file.as_raw_fd();
        unsafe {
            libc::dup2(fd, libc::STDERR_FILENO);
        }
        // dup2'd fd 2 now owns the underlying file description; drop our copy of the handle.
        drop(file);
    }
}

// Raise launchd's low soft FD limit so PTYs, sockets, WebKit and child processes can coexist.
// Children inherit the limit, capped by both the hard limit and what macOS accepts.
const OPEN_FILE_TARGET: u64 = 10240;

pub(crate) fn open_file_soft_target(soft: u64, hard: u64) -> u64 {
    soft.max(OPEN_FILE_TARGET.min(hard))
}

pub(crate) fn raise_open_file_limit() -> Option<(u64, u64)> {
    let mut lim = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: getrlimit/setrlimit only read and write the struct we pass.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) } != 0 {
        eprintln!("open file limit: getrlimit failed: {}", std::io::Error::last_os_error());
        return None;
    }
    let before = lim.rlim_cur as u64;
    let target = open_file_soft_target(before, lim.rlim_max as u64);
    if target == before {
        return Some((before, before));
    }
    lim.rlim_cur = target as libc::rlim_t;
    if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &lim) } != 0 {
        eprintln!("open file limit: setrlimit {before} -> {target} failed: {}", std::io::Error::last_os_error());
        return Some((before, before));
    }
    eprintln!("open file limit raised {before} -> {target}");
    Some((before, target))
}

#[cfg(test)]
mod open_file_limit_tests {
    use super::*;

    #[test]
    fn the_launchd_default_of_256_is_raised_to_the_target() {
        assert_eq!(open_file_soft_target(256, u64::MAX), OPEN_FILE_TARGET);
    }

    #[test]
    fn the_target_never_exceeds_the_hard_limit_or_lowers_a_higher_soft_limit() {
        assert_eq!(open_file_soft_target(256, 1024), 1024);
        assert_eq!(open_file_soft_target(65536, u64::MAX), 65536);
    }

    #[test]
    fn raising_the_limit_leaves_the_process_at_or_above_the_target() {
        let (_, after) = raise_open_file_limit().expect("getrlimit works");
        let mut lim = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) }, 0);
        assert_eq!(lim.rlim_cur as u64, after);
        assert!(after >= OPEN_FILE_TARGET.min(lim.rlim_max as u64), "soft limit {after}");
    }
}

pub fn run() {
    identity_env::scrub_launch_identity();
    if std::env::var_os("TRANTOR_ENV_SCRUB_DRILL").is_some() {
        if let Err(err) = identity_env::run_scrub_drill() {
            eprintln!("env scrub drill: {err}");
            std::process::exit(1);
        }
        return;
    }
    redirect_stderr_to_log();
    raise_open_file_limit();
    install_panic_hook();
    key_drill::install_objc_exception_reporter();
    key_drill::prepare();
    if std::env::var("TRANTOR_PANIC_DRILL").is_ok() {
        run_panic_drill();
    }
    let context = tauri::generate_context!();
    #[cfg(target_os = "macos")]
    window_state_save::sanitize(&context.config().identifier);
    tauri::Builder::default()
        .plugin(drag_trace::init())
        .manage(terminal::TerminalManager::default())
        .manage(machine_flow::MachineFlows::default())
        .manage(HandoffChains::default())
        .manage(genesis::WakeChains::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_window_state::Builder::new().with_filter(window_state_save::tracks_window_state).build())
        .setup(|app| {
            // #6094 acceptance drill: TRANTOR_ASK_DRILL=<project> mounts Chat headlessly on that
            // project's orch pane and drives the real blocked path (src/features/chat/askDrill.ts).
            // TRANTOR_ASK_DRILL_WRITE_TARGET=<pane-id> also proves the write path against a pane the
            // operator set up, never the real orchestrator. Inert in normal runs.
            use tauri::{Emitter, Manager};
            // #6317 acceptance drill: TRANTOR_KEY_DRILL=post|throw posts a real right-arrow key
            // event through AppKit once the webview is live (src/key_drill.rs). Inert otherwise.
            key_drill::arm(app.handle());
            native_notify::install_delegate();
            browser::init(app.handle());
            remote::start(app.handle().clone());
            phone_publish::start(app.handle().clone());
            crate::unattended::start(app.handle().clone());
            // #14513: geometry-event saves, so window state survives a kill and not only a clean exit.
            window_state_save::arm(app.handle());
            hang_watchdog::arm(app.handle());
            // #6668 acceptance drill: TRANTOR_HANDOFF_DRILL=<project> opens that project's Chat
            // on a pane holding a bare shell and proves no chain starts (src/handoff_drill.rs).
            handoff_drill::arm(app.handle());
            if let Ok(project) = std::env::var("TRANTOR_ASK_DRILL") {
                let write_target = std::env::var("TRANTOR_ASK_DRILL_WRITE_TARGET").ok();
                if let Some(window) = app.get_webview_window("main") {
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_secs(5));
                        let payload = serde_json::json!({ "project": project, "writeTarget": write_target });
                        let _ = window.emit("ask-drill", payload.to_string());
                    });
                }
            }
            Ok(())
        })
        .invoke_handler(|invoke: Invoke| {
            let handler: Handler = tauri::generate_handler![
            hang_watchdog::hang_timeout,
            hang_watchdog::hang_checkpoint,
            hang_watchdog::hang_restore,
            crate::project_window::project_window_open,
            crate::project_window::project_window_focus,
            identity_name,
            hub_for_project,
            known_projects,
            hub_request,
            start_stream,
            phone_publish::relay_preview_get,
            phone_publish::relay_preview_set,
            phone_publish::phone_preview_targets,
            remote::relay_chat_get,
            remote::relay_chat_set,
            remote::history::history_forget,
            remote::history::history_search,
            capture_intake,
            doctor,
            crate::extensions::extensions_inventory,
            crate::extensions::extensions_action,
            card_code,
            open_code,
            project_icon,
            project_logo,
            project_logo_prepare,
            local_sessions,
            project_sessions,
            herdr_seats,
            direct_agents,
            seat_diff,
            git_panel,
            crate::ci_status::ci_status,
            crate::git_pr::gh_pr_status,
            crate::git_pr::gh_pr_create,
            crate::git_pr::gh_pr_check_log,
            git_stage,
            git_commit,
            git_push,
            git_fetch,
            git_pull,
            git_discard,
            git_stash_list,
            git_stash_save,
            git_stash_change,
            git_branch_list,
            git_branch_create,
            git_branch_switch,
            git_branch_rename,
            git_branch_delete,
            git_branch_merge,
            git_branch_rebase,
            git_commit_amend,
            git_commit_undo,
            git_apply_patch,
            git_show,
            git_history,
            git_worktrees,
            git_commit_meta,
            git_blame,
            git_operation,
            git_operation_continue,
            git_operation_abort,
            machine_ssh,
            remote_seat_snapshot,
            remote_file_patch,
            remote_file_body,
            project_files,
            search_files,
            crate::text_search::search_text,
            crate::text_search::replace_text,
            crate::output_log::output_log_read,
            crate::problems::problems_checks,
            crate::problems::problems_run,
            read_file,
            file_stat,
            file_diff,
            read_file_at_head,
            seat_state,
            sessions::sessions_list,
            sessions::session_transcript,
            orchestrator_chat,
            crate::chat::controls::chat_models,
            crate::chat::controls::chat_model_set,
            link_exists::paths_exist,
            link_exists::commits_exist,
            link_exists::resolve_link_path,
            preview_probe::preview_origin_alive,
            preview_probe::preview_announcements,
            local_servers::preview_servers,
            local_servers::preview_own_address,
            browser::commands::browser_server_stopped,
            browser::commands::browser_open_found,
            subagents::subagents_list,
            subagents::subagent_tail,
            balances_refresh,
            machine_id,
            own_machine_names,
            crew_controls::workspace_cli,
            crew_controls::machine_cli,
            machine_flow::machine_flow_start,
            machine_flow::machine_flow_cancel,
            machine_flow::machine_login_open,
            trantor_cli_compatibility,
            trantor_cli::config_command,
            trantor_cli_update::trantor_cli_update,
            local_hub::local_hub_ensure,
            setup::setup_check,
            setup::setup_install,
            setup::setup_install_cancel,
            agent_cli::agent_cli_compatibility,
            agent_cli::agent_cli_update,
            agent_cli::agent_cli_stale_sessions,
            provider_status,
            provider_verify,
            agent_settings_status,
            agent_settings_set_enabled,
            agent_settings_set_default,
            chat_watch,
            chat_unwatch,
            file_watch,
            file_unwatch,
            ghost::ghost_complete_stream,
            ghost::ghost_cancel,
            pane_send,
            pane_keys,
            pane_mode::pane_mode_get,
            pane_mode::pane_mode_set,
            ask_answer,
            asks::ask_watch,
            asks::chat_prompt_screen,
            asks::chat_permission_options,
            asks::chat_prompt_answer,
            asks::ask_target,
            asks::ask_answer_session,
            asks::answer_keystrokes,
            asks::answer_all_keystrokes,
            asks::ask_drill_start,
            asks::ask_drill_probe,
            key_drill::key_drill_post,
            key_drill::key_drill_finish,
            handoff_drill::handoff_drill_probe,
            handoff_drill::handoff_drill_finish,
            asks::ask_drill_close,
            orchestrator_status,
            pane_agent,
            live_orchestrators,
            orchestrator_states,
            api_retry::orchestrator_retries,
            crate::genesis_folder::genesis_inspect,
            crate::genesis_folder::genesis_choose_folder,
            crate::genesis_folder::genesis_choose_file,
            genesis::project_dev_root,
            genesis::genesis_read_brief,
            genesis::project_new,
            genesis::project_wake,
            genesis::wake_in_progress,
            startup_trust::startup_trust_prompt,
            startup_trust::startup_trust_answer,
            startup_trust::chat_terminal_dialog,
            orchestrator_switch::orchestrator_switch_start,
            orchestrator_switch::orchestrator_switch_records,
            orchestrator_switch::orchestrator_switch_log,
            orchestrator_switch::orchestrator_switch_settings,
            handoff_now,
            handoff_in_progress,
            handoff_state::handoff_states,
            takeover_now,
            orch_restorables,
            dismissed_sessions_list,
            dismissed_sessions_dismiss,
            dismissed_sessions_clear,
            right_panel_get,
            right_panel_set,
            crate::projects_folder::projects_root_get,
            crate::projects_folder::projects_root_set,
            crate::projects_folder::project_folder_set,
            crate::projects_folder::operator_checkout_set,
            project_lens_get,
            project_lens_set,
            composer_draft_get,
            composer_draft_set,
            project_model_get,
            project_model_pick,
            save_pasted_image,
            drag_pasteboard_images,
            attachment_info,
            draft_persist,
            draft_load,
            draft_forget,
            file_write_plain,
            project_changes,
            graft_cli::code_graph,
            crate::code_attribution::code_attribution,
            app_log,
            create_file,
            delete_file,
            rename_file,
            move_path,
            rename_folder,
            count_folder_files,
            delete_folder,
            reveal_path,
            absolute_path,
            read_image,
            autonomy_get,
            autonomy_set,
            onboarding_get,
            onboarding_has_hub_pin,
            onboarding_set_step,
            onboarding_close,
            onboarding_reopen,
            duty_start,
            duty_stop,
            duty_log_path,
            policy_set_level,
            review_publish,
            policy_link_projects,
            policy_unlink_projects,
            app_update_check,
            app_update_install,
            terminal::orchestrator_open,
            provider_accounts::provider_login,
            provider_accounts::provider_save_key,
            provider_accounts::provider_remove,
            crate::setup_check::setup_doctor,            terminal::term_attach,
            remote_terminal::remote_herdr_surface,
            terminal::term_write,
            terminal::term_resize,
            terminal::term_scroll,
            terminal::term_detach,
            shell_terminal::term_shell_open,
            browser::commands::browser_open,
            browser::commands::browser_set_rect,
            browser::commands::browser_set_visible,
            browser::commands::browser_navigate,
            browser::commands::browser_back,
            browser::commands::browser_forward,
            browser::commands::browser_reload,
            browser::commands::browser_pop_out,
            browser::commands::browser_put_back,
            browser::commands::browser_bar_resize,
            browser::commands::browser_state,
            browser::commands::browser_design_mode,
            browser::commands::browser_take_over,
            browser::commands::browser_give_back,
            browser::commands::browser_answer,
            browser::commands::browser_steps,
        browser::commands::browser_new_page,
        browser::commands::browser_close_page,
        browser::commands::browser_select_page,
        browser::commands::browser_zoom,
        browser::commands::browser_find,
        browser::commands::browser_find_clear,
        browser::commands::browser_inspect,
        browser::commands::browser_set_user_agent,
        browser::commands::browser_emulate,
        browser::commands::browser_history,
        browser::commands::browser_favorites,
        browser::commands::browser_favorite_toggle,
        browser::commands::browser_permissions,
        browser::commands::browser_permission_revoke,
        browser::commands::browser_device_revoke,
        browser::commands::browser_capture_stop,
        browser::commands::browser_device_dismiss,
        browser::commands::browser_device_settings,
        browser::commands::browser_clear_storage,
            native_notify::notify_permission,
            native_notify::notify_send
            ];
            dispatch(handler, invoke)
        })
        .build(context)
        .unwrap_or_else(|err| {
            // There is no window yet to report into, so the log the panic hook writes is the only
            // place an operator can read why the app never came up.
            append_panic_log(&format!("tauri build failed: {err}"), "desktop_lib::run", "");
            eprintln!("error while building tauri application: {err}");
            std::process::exit(1)
        })
        .run(|app_handle, event| {
            // #5917 guard, part two: tao's run loop calls this closure on the main thread for
            // every event, and a panic here would unwind out through the same extern "C" boundary
            // and abort — so catch and log it the way the invoke guard does.
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
                hang_watchdog::on_event(app_handle, &event);
                // #9811: on quit nothing else kills the `herdr agent attach` children — the
                // webview's term_detach never runs once the process is going down, and an
                // orphaned client holds the pane until someone kills it by hand ("already has an
                // attached client" on the next launch). Every registered child dies here.
                if matches!(event, tauri::RunEvent::Exit) {
                    // Tauri delivers Exit to plugins before this callback.
                    #[cfg(target_os = "macos")]
                    window_state_save::sanitize(&app_handle.config().identifier);
                    browser::shutdown(app_handle);
                    use tauri::Manager;
                    let report = app_handle
                        .state::<terminal::TerminalManager>()
                        .kill_all();
                    if report.killed > 0 {
                        let _ = crate::changes::app_log(format!(
                            "quit: killed {} terminal attach child(ren), all reaped: {}",
                            report.killed, report.all_reaped
                        ));
                    }
                }
            }));
            if let Err(payload) = result {
                append_panic_log(
                    &format!("RunEvent handler: {}", panic_payload_message(&*payload)),
                    "desktop_lib RunEvent guard",
                    "",
                );
            }
        });
}

#[cfg(test)]
mod panic_guard_tests {
    use super::*;

    #[test]
    fn a_missing_seat_and_a_null_seat_are_the_same_lane() {
        let lane_of = |args: serde_json::Value| {
            crate::command_lanes::lane("rename_file", |name| argument(name, args.get(name)?))
        };
        assert_eq!(
            lane_of(serde_json::json!({"project": "a", "seat": null})),
            lane_of(serde_json::json!({"project": "a"}))
        );
    }

    #[test]
    fn payload_message_reads_both_string_shapes_and_survives_anything_else() {
        let borrowed: &(dyn std::any::Any + Send) = &"borrowed boom";
        assert_eq!(panic_payload_message(borrowed), "borrowed boom");
        let owned: &(dyn std::any::Any + Send) = &String::from("owned boom");
        assert_eq!(panic_payload_message(owned), "owned boom");
        let other: &(dyn std::any::Any + Send) = &7u32;
        assert_eq!(panic_payload_message(other), "non-string panic payload");
    }

    #[test]
    fn panic_log_line_carries_everything_the_ips_reports_never_had() {
        // The crash reports of #5917 showed ONLY the abort frames, so the log line must
        // name the message, the thread, the location and the backtrace.
        let line = panic_log_line("1788374793", "main", "called `Option::unwrap()` on a `None` value", "view.rs:546", "0: tao::send_event");
        assert!(line.contains("1788374793 thread=main"));
        assert!(line.contains("called `Option::unwrap()` on a `None` value"));
        assert!(line.contains("at view.rs:546"));
        assert!(line.contains("0: tao::send_event"));
        // A guard-caught panic has no backtrace to add; the line still stands alone.
        let bare = panic_log_line("1788374793", "main", "boom", "guard", "");
        assert_eq!(bare, "1788374793 thread=main boom at guard\n");
    }

    #[test]
    fn the_catch_unwind_guard_traps_a_panicking_body_and_keeps_its_message() {
        // The same pattern run() puts around the invoke and RunEvent handlers: a panic inside the
        // body is caught instead of unwinding into the extern "C" event boundary, and the payload
        // message survives for the log.
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            panic!("simulated main-thread panic");
        }));
        let err = outcome.expect_err("the panicking body must be caught");
        assert_eq!(panic_payload_message(&*err), "simulated main-thread panic");
        let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| true));
        assert_eq!(ok.expect("a clean body passes through"), true);
    }
}

# Trantor main-thread hang investigation (#16846)

The two morning spin reports from December 16, 2026 show different stalls from the evening hang. Times below are local to the Mac (UTC−5).

| Report suffix | App | Duration | Main thread |
| --- | --- | --- | --- |
| 090057.spin | 2.1.109 | 3.11 s | All 19 samples show `balances_refresh` waiting in `Command::output` and `poll`. |
| 091532.spin | 2.1.109 | 5.75 s | 31 of 40 samples show `herdr_seats` waiting in `agent_statuses`, `request_within` and `recvfrom`. |
| 211834.hang | 2.1.114 | 8,231.62 s | WebKit's layer commit waits for the observer lock in `DisplayLink::addObserver`. A display callback waits inside `CVDisplayLink::stop` during observer notification. |

Neither spin contains the DisplayLink stack. Both spins came from the same process, which recovered between them. The hang began at 19:01:10. Unified logs around onset (19:00:50–19:01:20) show an HDR allowance for display 10 at 19:01:00. They do not establish a display connection, disconnection, Sidecar transition or sleep/wake as the trigger. The hang report places the last wake 124,592 seconds earlier.

## Other synchronous commands to review

A source scan at 0cb952ea followed synchronous Tauri handlers to subprocess output and socket reads. These are possible waits, including conditional paths such as a worktree lookup. The morning stackshots implicate only `balances_refresh` and `herdr_seats`. The former now awaits the asynchronous CLI, and the latter runs its existing bounded socket read on a blocking worker.

| Source in desktop/src-tauri/src | Other commands | Operation |
| --- | --- | --- |
| local_sessions.rs | `local_sessions`, `project_sessions`, `orch_restorables` | Process inspection and herdr calls |
| panes.rs | `orchestrator_status`, `pane_keys`, `seat_state`, `ask_answer`, `pane_send` | herdr CLI, status and delivery socket requests |
| asks.rs | `ask_target`, `ask_drill_close` | herdr CLI, the latter only during a drill |
| chat.rs, watchers.rs | `orchestrator_chat`, `chat_watch` | Session resolution or validation through herdr before returning to the UI |
| terminal.rs, remote_terminal.rs | `orchestrator_open`, `remote_herdr_surface` | Trantor CLI and remote surface lookup |
| settings.rs | `autonomy_get`, `autonomy_set` | Trantor CLI |
| files.rs, watchers.rs | `project_files`, `file_diff`, `read_file_at_head`, `read_file`, `file_stat`, `search_files`, `file_watch` | Git commands including worktree resolution |
| file_ops.rs | `create_file`, `delete_file`, `rename_file`, `file_write_plain`, `move_path`, `rename_folder`, `delete_folder` | Working-seat check and, for some edits, Git staging and commit |
| changes.rs, git_panel.rs, link_exists.rs | `project_changes`, `seat_diff`, `commits_exist` | Git status, diff and object lookup |

The scan excludes ordinary filesystem I/O and background loops that run after the command returns. It is a source review, so runtime measurements would be needed to rank the remaining waits.

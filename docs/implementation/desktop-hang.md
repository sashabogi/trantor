# Trantor main-thread hang investigation (#16846)

The two morning spin reports from December 16, 2026 show different stalls from the evening hang. Times below are local to the Mac (UTC−5).

| Report suffix | App | Duration | Main thread |
| --- | --- | --- | --- |
| 090057.spin | 2.1.109 | 3.11 s | All 19 samples show `balances_refresh` waiting in `Command::output` and `poll`. |
| 091532.spin | 2.1.109 | 5.75 s | 31 of 40 samples show `herdr_seats` waiting in `agent_statuses`, `request_within` and `recvfrom`. |
| 211834.hang | 2.1.114 | 8,231.62 s | WebKit's layer commit waits for the observer lock in `DisplayLink::addObserver`. A display callback waits inside `CVDisplayLink::stop` during observer notification. |

Neither spin contains the DisplayLink stack. Both spins came from the same process, which recovered between them. The hang began at 19:01:10. Unified logs around onset (19:00:50–19:01:20) show an HDR allowance for display 10 at 19:01:00. They do not establish a display connection, disconnection, Sidecar transition or sleep/wake as the trigger. The hang report places the last wake 124,592 seconds earlier.

use super::*;
use std::collections::HashSet;

const NOW: u64 = 1_770_000_000_000;

fn no_skip() -> HashSet<u32> {
    HashSet::new()
}

/// The witnessed case: herdr pane of the orchestrator -> claude -> zsh -> bash run2.sh ->
/// codex exec, in a folder that belongs to no project and has no git.
const REAL_CASE_PS: &str = "\
    100     90     30:00 zsh\n\
    101    100      2:00 claude\n\
    102    101     25:00 zsh\n\
    103    102     24:00 bash\n\
    104    103     23:00 codex\n";

const REAL_CASE_INFO: &str = r#"{"result":{"process_info":{
    "shell_pid":100,
    "foreground_processes":[{"pid":101,"name":"claude"}]}}}"#;

/// The bug under fix: this pane's foreground group holds the codex exec — herdr lists it.
const STALE_FOREGROUND_INFO: &str = r#"{"result":{"process_info":{
    "shell_pid":100,
    "foreground_processes":[{"pid":104,"name":"codex"}]}}}"#;

fn demo_pane(raw: &str) -> PaneRoot {
    pane_root_from_process_info("demo", raw).expect("pane info parses")
}

/// Run the walk and the in-memory headless check the way read_fresh does.
fn confirm(rows: &str, panes: &[PaneRoot], args: &str) -> Vec<(u32, &'static str, String)> {
    let args = parse_ps_args(args);
    candidates_in_tree(&parse_ps_tree(rows), panes, &no_skip())
        .into_iter()
        .filter(|(pid, candidate, _)| match candidate {
            &"node" => node_carried_agent(&args[pid]).is_some(),
            name => headless_confirmed(name, &args[pid]),
        })
        .collect()
}

#[test]
fn the_real_case_finds_the_codex_under_the_orchestrator() {
    let agents = confirm(REAL_CASE_PS, &[demo_pane(REAL_CASE_INFO)],
        "101 claude\n104 codex exec resume yeva\n");
    assert_eq!(agents, vec![(104, "codex", "demo".to_string())]);
}

#[test]
fn a_codex_exec_in_the_panes_foreground_group_still_shows() {
    // The app started while codex exec ran in the pane's foreground: herdr's list names it,
    // but that list is not read. The args decide, and exec is headless.
    let agents = confirm(REAL_CASE_PS, &[demo_pane(STALE_FOREGROUND_INFO)],
        "101 claude\n104 codex exec resume yeva\n");
    assert_eq!(agents, vec![(104, "codex", "demo".to_string())]);
}

#[test]
fn the_orchestrator_itself_fails_the_headless_check() {
    // No pid list excludes the orchestrator; its own interactive args do.
    let agents = confirm(REAL_CASE_PS, &[demo_pane(REAL_CASE_INFO)],
        "101 claude\n104 codex exec resume yeva\n");
    assert!(!agents.iter().any(|(pid, _, _)| *pid == 101), "the interactive claude stays hidden");
}

#[test]
fn a_seat_pane_inside_the_tree_stays_a_seat() {
    // Only orch rows become roots; and when a seat pane's shell sits inside an orchestrator's
    // tree, its whole subtree is pruned — its agents are Trantor seats, shown as seat rows.
    let (orch, seats) = panes_from_rows("demo\torch\tw\to1\ndemo\therdr\tw\tseat1\ndemo\thelper\tw\th1\n");
    assert_eq!(orch, vec![("demo".to_string(), "o1".to_string())]);
    assert_eq!(seats.len(), 2, "seat and helper panes are both tracked for the prune");
    let ps = "\
        100     90     30:00 zsh\n\
        101    100      2:00 claude\n\
        102    101     10:00 zsh\n\
        103    102      5:00 claude\n";
    // Without the prune the seat's claude would surface as a candidate.
    let pruned = candidates_in_tree(&parse_ps_tree(ps), &[demo_pane(REAL_CASE_INFO)], &[102].into_iter().collect());
    assert!(!pruned.iter().any(|(pid, _, _)| *pid == 103), "the seat's claude is pruned: {pruned:?}");
    let unpruned = candidates_in_tree(&parse_ps_tree(ps), &[demo_pane(REAL_CASE_INFO)], &no_skip());
    assert!(unpruned.iter().any(|(pid, _, _)| *pid == 103), "the fixture shows a claude under the seat shell when not pruned");
}

#[test]
fn mcp_servers_and_code_mode_helpers_are_not_even_candidates() {
    // comm-level names never reach the args read; a bare node process (an MCP server's
    // shape) reaches it and is refused there.
    let ps = "\
        100     90     30:00 zsh\n\
        101    100      2:00 claude\n\
        105    101     19:00 codex-mcp-server\n\
        106    101     18:00 codex-code-mode-host\n\
        107    101     17:00 trantor\n\
        108    101     16:00 scrooge\n";
    let candidates = candidates_in_tree(&parse_ps_tree(ps), &[demo_pane(REAL_CASE_INFO)], &no_skip());
    assert_eq!(candidates.iter().map(|(pid, _, _)| *pid).collect::<Vec<_>>(), vec![101], "only the orchestrator is a candidate; the machinery pids stay out");
    let node_ps = "\
        100     90     30:00 zsh\n\
        101    100      2:00 claude\n\
        105    101     20:00 node\n";
    let node_candidates = candidates_in_tree(&parse_ps_tree(node_ps), &[demo_pane(REAL_CASE_INFO)], &no_skip());
    assert_eq!(node_candidates.iter().map(|(pid, _, _)| *pid).collect::<Vec<_>>(), vec![101, 105], "node is a candidate for the args read, next to the orchestrator");
    assert_eq!(node_carried_agent("node mcp-server/index.js"), None, "an MCP server running as node is refused");
    assert_eq!(node_carried_agent("node server.js"), None, "any other node script is refused");
}

#[test]
fn every_headless_form_is_a_candidate_and_qwen_code_is_qwen() {
    let ps = "\
        100     90     30:00 zsh\n\
        101    100      2:00 claude\n\
        201    103     15:00 claude\n\
        202    103     14:00 kimi\n\
        203    103     13:00 opencode\n\
        204    103     12:00 qwen-code\n\
        205    103     11:00 gemini\n\
        206    103     10:00 dsh\n\
        207    103      9:00 some-wrapper\n\
        103    101     20:00 bash\n";
    let candidates = candidates_in_tree(&parse_ps_tree(ps), &[demo_pane(REAL_CASE_INFO)], &no_skip());
    let names: Vec<&str> = candidates.iter().map(|(_, name, _)| *name).collect();
    // 101 is the pane's own interactive claude: a candidate now, refused by the headless check.
    assert_eq!(names, ["claude", "claude", "kimi", "opencode", "qwen", "gemini", "dsh"]);
}

#[test]
fn a_shared_agent_is_reported_once_for_the_nearer_project() {
    let ps = "\
        100     90     30:00 zsh\n\
        101    100      2:00 claude\n\
        102    101     10:00 zsh\n\
        300    102      5:00 codex\n\
        200     91     30:00 zsh\n";
    let other = r#"{"result":{"process_info":{"shell_pid":102,
        "foreground_processes":[{"pid":300,"name":"codex"}]}}}"#;
    let candidates = candidates_in_tree(
        &parse_ps_tree(ps),
        &[demo_pane(REAL_CASE_INFO), pane_root_from_process_info("other", other).unwrap()],
        &no_skip(),
    );
    let codex: Vec<_> = candidates.iter().filter(|(_, name, _)| *name == "codex").collect();
    assert_eq!(codex.len(), 1, "one pid is one agent no matter how many panes see it");
    assert_eq!(codex[0].2, "other", "the nearer root claims it");
}

#[test]
fn headless_forms_pass_and_interactive_forms_stay_hidden() {
    for (candidate, args, shown) in [
        ("codex", "codex exec resume yeva", true),
        ("codex", "codex e review the diff", true),
        ("codex", "codex review", true),
        ("codex", "codex review the diff", true),
        ("codex", "codex review --uncommitted", true),
        ("codex", "codex review --base main", true),
        ("codex", "codex mcp-server", false),
        ("codex", "codex app-server", false),
        ("codex", "codex", false),
        ("codex", "codex --version", false),
        ("claude", "claude -p do the thing", true),
        ("claude", "claude --print hello", true),
        ("claude", "claude --prompt hi", true),
        ("claude", "claude --print=hello", true),
        ("claude", "claude", false),
        ("claude", "claude mcp serve", false),
        ("kimi", "kimi -p run it", true),
        ("kimi", "kimi", false),
        ("opencode", "opencode run ./prompt.txt", true),
        ("opencode", "opencode", false),
        ("dsh", "dsh anything", true),
        ("dsh", "dsh --help", false),
    ] {
        assert_eq!(headless_confirmed(candidate, args), shown, "{candidate} '{args}'");
    }
}

#[test]
fn windows_exe_names_match_too() {
    assert_eq!(agent_name("claude.exe"), Some("claude"));
    assert_eq!(agent_name("opencode.exe"), Some("opencode"));
}

#[test]
fn codex_options_with_values_do_not_hide_the_subcommand() {
    assert_eq!(codex_subcommand("codex -m opus exec resume yeva"), Some("exec"));
    assert_eq!(codex_subcommand("codex --model opus review"), Some("review"));
    assert_eq!(codex_subcommand("codex -s read-only e"), Some("e"));
    assert_eq!(codex_subcommand("codex -C /tmp/other exec"), Some("exec"));
    assert_eq!(codex_subcommand("codex mcp-server"), Some("mcp-server"), "found, then refused by headless_confirmed");
    assert_eq!(codex_subcommand("codex"), None);
}

#[test]
fn node_carried_names_come_from_the_script_path_not_any_word() {
    // dsh is a node script on this Mac (its comm is "node"), and so are npm-installed CLIs.
    assert_eq!(node_carried_agent("node /opt/homebrew/bin/dsh seat list"), Some("dsh"), "dsh needs no print flag");
    assert_eq!(node_carried_agent("node /usr/local/lib/node_modules/@google/gemini-cli/dist/index.js -p"), Some("gemini"));
    assert_eq!(node_carried_agent("node /usr/local/lib/node_modules/qwen-code/dist/cli.js --prompt x"), Some("qwen"));
    assert_eq!(node_carried_agent("node /opt/qwen-code/dist/cli.js"), None, "interactive node-carried runs are missed on purpose");
    assert_eq!(node_carried_agent("node /srv/gemini-app/server.js -p 3000"), None, "-p 3000 is a port, gemini-app is not gemini-cli");
    assert_eq!(node_carried_agent("node server.js"), None);
    assert_eq!(node_carried_agent("node /opt/homebrew/bin/gemini -p hi"), Some("gemini"), "started through its link on PATH");
    assert_eq!(node_carried_agent("node /opt/homebrew/bin/qwen --prompt=hi"), Some("qwen"));
    assert_eq!(node_carried_agent("node /opt/homebrew/bin/gemini"), None);
    assert_eq!(node_carried_agent("node --max-old-space-size=4096 /opt/homebrew/bin/dsh run"), Some("dsh"), "node flags before the script are skipped");
    // npm exec is the wrapper's own process; the real CLI shows up as its own process.
    assert_eq!(node_carried_agent("node /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js exec gemini -- -p"), None);
}

#[test]
fn a_kimi_that_hid_its_arguments_shows_only_under_another_agent() {
    // kimi-code renames itself, so ps shows "kimi-code" and no flag. Under a claude it is a run
    // of its own; alone in the pane, or under a kimi, it is the orchestrator.
    let rows = parse_ps_tree("\
        100     90     30:00 zsh\n\
        101    100     20:00 claude\n\
        102    101     10:00 bash\n\
        103    102     10:00 kimi-code\n\
        200     90     30:00 zsh\n\
        201    200     20:00 kimi-code\n\
        202    201     10:00 kimi-code\n");
    assert!(renamed_kimi_run(&rows, 103, "kimi-code"));
    assert!(!renamed_kimi_run(&rows, 201, "kimi-code"));
    assert!(!renamed_kimi_run(&rows, 202, "kimi-code"));
    assert!(!renamed_kimi_run(&rows, 103, "kimi login"), "arguments that still show decide by themselves");
}

#[test]
fn kimi_codes_real_process_name_matches() {
    assert_eq!(agent_name("kimi-code"), Some("kimi"));
    assert_eq!(agent_name("kimi"), Some("kimi"));
}

#[test]
fn a_gemini_that_reexecs_itself_is_one_row() {
    // gemini respawns as a child with the same arguments: keep the parent of the run.
    let rows = parse_ps_tree("\
        100     90     30:00 zsh\n\
        201    101     15:00 gemini\n\
        301    201     14:00 gemini\n");
    let mut agents = vec![
        DirectAgent { project: "demo".into(), agent: "gemini".into(), pid: 201, folder: String::new(), started_ms: None },
        DirectAgent { project: "demo".into(), agent: "gemini".into(), pid: 301, folder: String::new(), started_ms: None },
    ];
    dedupe_respawns(&rows, &mut agents);
    assert_eq!(agents.iter().map(|a| a.pid).collect::<Vec<_>>(), vec![201], "the re-exec child drops");
    // A different agent under the agent is not a respawn.
    let mut mixed = vec![
        DirectAgent { project: "demo".into(), agent: "gemini".into(), pid: 201, folder: String::new(), started_ms: None },
        DirectAgent { project: "demo".into(), agent: "codex".into(), pid: 301, folder: String::new(), started_ms: None },
    ];
    dedupe_respawns(&rows, &mut mixed);
    assert_eq!(mixed.len(), 2, "a different agent on the child pid stays");
}

#[test]
fn node_processes_are_candidates_for_the_args_read() {
    assert_eq!(agent_name("node"), Some("node"));
    assert_eq!(agent_name("codex"), Some("codex"));
    assert_eq!(agent_name("codex-mcp-server"), None);
    assert_eq!(agent_name("trantor"), None);
}

#[test]
fn ps_args_parse_keeps_the_whole_line() {
    let args = parse_ps_args("104 codex exec resume yeva\n  300 node /opt/gemini.js -p\n");
    assert_eq!(args.get(&104).map(String::as_str), Some("codex exec resume yeva"));
    assert_eq!(args.get(&300).map(String::as_str), Some("node /opt/gemini.js -p"));
    assert!(parse_ps_args("").is_empty());
}

#[test]
fn latest_orch_row_wins_and_malformed_rows_never_claim_a_tree() {
    let (orch, seats) = panes_from_rows("demo\torch\tw\told\ndemo\torch\tw\tnew\ndemo\therdr\tw\tseat1\nbroken\ndemo\torch\tw\t  ");
    assert_eq!(orch, vec![("demo".to_string(), "new".to_string())]);
    assert_eq!(seats, vec!["seat1".to_string()]);
    assert!(panes_from_rows("demo\therdr\tw\ts1").0.is_empty());
}

#[test]
fn pane_info_without_a_shell_pid_is_no_root_at_all() {
    assert!(pane_root_from_process_info("demo", "{}").is_none());
    assert!(pane_root_from_process_info("demo", "not json").is_none());
    let no_shell = r#"{"result":{"process_info":{"foreground_processes":[{"pid":1}]}}}"#;
    assert!(pane_root_from_process_info("demo", no_shell).is_none(), "no shell pid, no root — foreground never mattered");
}

#[test]
fn the_command_shape_matches_the_shared_fixture() {
    // DirectAgents.fixture.json next to the hook is what the vitest mocks; this test fails
    // when the command's serialization drifts from it. cwd for lib tests is the crate root.
    let raw = std::fs::read_to_string("../src/v2/ui/ScmSidebar/DirectAgents.fixture.json")
        .expect("fixture next to the hook");
    let expected: serde_json::Value = serde_json::from_str(&raw).unwrap();
    let snapshot = DirectAgentsSnapshot {
        agents: vec![DirectAgent {
            project: "demo".to_string(),
            agent: "codex".to_string(),
            pid: 104,
            folder: "/Users/alice/development/side-quest/3d/codex-yeva".to_string(),
            started_ms: Some(NOW),
        }],
    };
    assert_eq!(serde_json::to_value(&snapshot).unwrap(), expected);
}

#[test]
fn ps_rows_parse_and_bad_lines_drop() {
    let rows = parse_ps_tree("  100     90    2-01:00:00 zsh\nheader line\n101    100      bad-time codex\n");
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].elapsed_ms, Some(((2 * 24 + 1) * 3600) * 1000));
    assert_eq!(rows[1].elapsed_ms, None, "an unparseable age keeps the row, loses the start");
    assert_eq!(rows[1].name, "codex");
    assert!(parse_ps_tree("").is_empty());
}

const ROWS: &str = "demo\torch\tw\to1\ndemo\therdr\tw\tseat1\n";

#[test]
fn second_beat_with_nothing_new_asks_herdr_nothing() {
    let orch = vec![("demo".to_string(), "o1".to_string())];
    let mut cache = std::collections::BTreeMap::new();
    let asks = std::cell::Cell::new(0);
    let alive = |_: u32| true;
    let now = Instant::now();
    let mut ask = |_: &str| {
        asks.set(asks.get() + 1);
        PaneAsk::Known(100)
    };
    let first = refresh_panes(&mut cache, &orch, &[], ROWS, &alive, now, &mut ask).unwrap();
    assert_eq!(asks.get(), 1, "a new pane costs one herdr read");
    assert_eq!(first.0.len(), 1);
    let second = refresh_panes(&mut cache, &orch, &[], ROWS, &alive, now, &mut ask).unwrap();
    assert_eq!(asks.get(), 1, "the second beat with nothing new asks herdr nothing");
    assert_eq!(second.0[0].root_pid, 100);
}

#[test]
fn an_unknown_pane_is_asked_once_not_every_beat() {
    let orch = vec![("demo".to_string(), "o1".to_string())];
    let mut cache = std::collections::BTreeMap::new();
    let asks = std::cell::Cell::new(0);
    let alive = |_: u32| true;
    let now = Instant::now();
    let mut ask = |_: &str| {
        asks.set(asks.get() + 1);
        PaneAsk::Unknown
    };
    let first = refresh_panes(&mut cache, &orch, &[], ROWS, &alive, now, &mut ask).unwrap();
    assert!(first.0.is_empty(), "no root for an unknown pane");
    let second = refresh_panes(&mut cache, &orch, &[], ROWS, &alive, now, &mut ask).unwrap();
    assert!(second.0.is_empty());
    assert_eq!(asks.get(), 1, "two beats with an unknown pane: one herdr call");
    // After the retry window the unknown pane is asked again.
    let later = now + UNKNOWN_RETRY + Duration::from_secs(1);
    refresh_panes(&mut cache, &orch, &[], ROWS, &alive, later, &mut ask).unwrap();
    assert_eq!(asks.get(), 2, "the ten-minute window re-asks");
}

#[test]
fn a_changed_row_reasks_even_inside_the_window() {
    let orch = vec![("demo".to_string(), "o1".to_string())];
    let mut cache = std::collections::BTreeMap::new();
    let asks = std::cell::Cell::new(0);
    let alive = |_: u32| true;
    let now = Instant::now();
    let mut ask = |_: &str| {
        asks.set(asks.get() + 1);
        PaneAsk::Unknown
    };
    refresh_panes(&mut cache, &orch, &[], ROWS, &alive, now, &mut ask).unwrap();
    let changed = "demo\torch\tw\to1 changed\n";
    refresh_panes(&mut cache, &orch, &[], changed, &alive, now, &mut ask).unwrap();
    assert_eq!(asks.get(), 2, "a changed row re-asks inside the window");
}

#[test]
fn a_gone_shell_pid_relearns_and_a_new_pane_pays_one_ask() {
    let orch = vec![("demo".to_string(), "o1".to_string())];
    let mut cache = std::collections::BTreeMap::new();
    let pid_alive = std::cell::Cell::new(true);
    let alive = |_: u32| pid_alive.get();
    let now = Instant::now();
    let mut ask = |_: &str| PaneAsk::Known(100);
    refresh_panes(&mut cache, &orch, &[], ROWS, &alive, now, &mut ask).unwrap();
    pid_alive.set(false); // the pane's shell is gone from ps
    let asks = std::cell::Cell::new(0);
    let mut counting = |_: &str| {
        asks.set(asks.get() + 1);
        PaneAsk::Known(400)
    };
    let (roots, _) = refresh_panes(&mut cache, &orch, &[], ROWS, &alive, now, &mut counting).unwrap();
    assert_eq!(asks.get(), 1, "a dead shell pid asks herdr once to re-learn it");
    assert_eq!(roots[0].root_pid, 400);
}

#[test]
fn panes_gone_from_the_rows_leave_the_cache_without_an_ask() {
    let orch = vec![("demo".to_string(), "o1".to_string())];
    let mut cache = std::collections::BTreeMap::new();
    let alive = |_| true;
    let now = Instant::now();
    let mut ask = |_: &str| PaneAsk::Known(100);
    refresh_panes(&mut cache, &orch, &[], ROWS, &alive, now, &mut ask).unwrap();
    let asks = std::cell::Cell::new(0);
    let mut counting = |_: &str| {
        asks.set(asks.get() + 1);
        PaneAsk::Known(100)
    };
    let (roots, _) = refresh_panes(&mut cache, &[], &[], ROWS, &alive, now, &mut counting).unwrap();
    assert_eq!(asks.get(), 0, "no rows, no asks");
    assert!(roots.is_empty());
    assert!(cache.is_empty(), "the stale pane is gone from the cache too");
}

#[test]
fn a_slow_herdr_answer_keeps_the_last_snapshot() {
    let orch = vec![("demo".to_string(), "o1".to_string())];
    let mut cache = std::collections::BTreeMap::new();
    let alive = |_| false;
    let now = Instant::now();
    let mut ask = |_: &str| PaneAsk::Slow;
    assert!(refresh_panes(&mut cache, &orch, &[], ROWS, &alive, now, &mut ask).is_err());
    assert!(cache.is_empty(), "nothing cached on a slow answer");
}

#[test]
fn a_late_read_keeps_the_last_known_snapshot() {
    let mut cache = None;
    let mut reads = 0;
    let empty = DirectAgentsSnapshot { agents: Vec::new() };
    let first = snapshot_body(&mut cache, || {
        reads += 1;
        FreshRead::Ok(empty.clone())
    })
    .unwrap();
    assert_eq!(first, empty);
    // Cached: the read fn is not called again while the snapshot is fresh.
    let cached = snapshot_body(&mut cache, || {
        reads += 1;
        FreshRead::Slow(None)
    })
    .unwrap();
    assert_eq!(cached, empty);
    assert_eq!(reads, 1, "a fresh snapshot is served from the cache");
}

#[test]
fn a_snapshot_is_served_for_about_five_seconds() {
    let mut cache = Some(Snap {
        at: Instant::now() - Duration::from_secs(4),
        snapshot: DirectAgentsSnapshot { agents: Vec::new() },
    });
    let mut reads = 0;
    let served = snapshot_body(&mut cache, || {
        reads += 1;
        FreshRead::Ok(DirectAgentsSnapshot { agents: Vec::new() })
    })
    .unwrap();
    assert!(served.agents.is_empty());
    assert_eq!(reads, 0, "a 4-second-old snapshot is still served");
    let mut stale = Some(Snap {
        at: Instant::now() - Duration::from_secs(6),
        snapshot: DirectAgentsSnapshot { agents: Vec::new() },
    });
    snapshot_body(&mut stale, || {
        reads += 1;
        FreshRead::Ok(DirectAgentsSnapshot { agents: Vec::new() })
    })
    .unwrap();
    assert_eq!(reads, 1, "a 6-second-old snapshot is re-read");
}

#[test]
fn a_slow_read_still_drops_agents_whose_pid_is_gone() {
    let agent = |pid: u32| DirectAgent {
        project: "demo".into(), agent: "codex".into(), pid, folder: String::new(), started_ms: None,
    };
    let mut cache = Some(Snap {
        at: Instant::now() - Duration::from_secs(6),
        snapshot: DirectAgentsSnapshot { agents: vec![agent(104), agent(105)] },
    });
    // herdr stayed slow but ps answered: the gone pid drops out of the served snapshot...
    let served = snapshot_body(&mut cache, || FreshRead::Slow(Some(vec![104, 300]))).unwrap();
    assert_eq!(served.agents.iter().map(|a| a.pid).collect::<Vec<_>>(), vec![104]);
    // ...and the cache keeps its old stamp, so the next call retries the slow read.
    let again = snapshot_body(&mut cache, || FreshRead::Ok(DirectAgentsSnapshot { agents: vec![agent(104)] })).unwrap();
    assert_eq!(again.agents.len(), 1);
    // With no fresh ps there is nothing to prune by: the stale rows stay.
    let mut whole = Some(Snap {
        at: Instant::now() - Duration::from_secs(6),
        snapshot: DirectAgentsSnapshot { agents: vec![agent(104)] },
    });
    let kept = snapshot_body(&mut whole, || FreshRead::Slow(None)).unwrap();
    assert_eq!(kept.agents.len(), 1, "no fresh ps, no pruning");
}

#[test]
fn slow_with_no_snapshot_yet_is_the_slow_sentinel() {
    let mut cache = None;
    let answer = snapshot_body(&mut cache, || FreshRead::Slow(None));
    assert_eq!(answer, Err(crate::panes::SLOW.to_string()));
    assert!(cache.is_none(), "nothing known is nothing shown");
}

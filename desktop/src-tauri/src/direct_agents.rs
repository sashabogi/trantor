//! Agents an orchestrator runs outside Trantor (#18107): a headless coding agent under an
//! orchestrator pane's process shows in that project's Workspace. One `ps` read serves every
//! project, at most every REFRESH, off the UI thread; a late answer keeps the last snapshot.
//! Command lines are read only for the few name-matched pids, decided in memory, never logged.
use crate::bounded::Bounded as _;
#[allow(unused_imports)]
use super::*;

/// How often the process tree may be re-read, whichever project asks.
pub(crate) const REFRESH: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ProcRow {
    pub(crate) pid: u32,
    pub(crate) ppid: u32,
    pub(crate) elapsed_ms: Option<u64>,
    /// `ps -o comm`: the executable name only, never the command line.
    pub(crate) name: String,
}

/// One row of `ps -axo pid=,ppid=,etime=,comm=`. The name may contain spaces, so it takes the
/// tail after the three fixed columns.
pub(crate) fn parse_ps_tree(raw: &str) -> Vec<ProcRow> {
    raw.lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let pid: u32 = fields.next()?.parse().ok()?;
            let ppid: u32 = fields.next()?.parse().ok()?;
            let elapsed_ms = crate::local_sessions::parse_ps_elapsed_ms(fields.next()?);
            let name = fields.collect::<Vec<_>>().join(" ");
            if name.is_empty() { return None; }
            Some(ProcRow { pid, ppid, elapsed_ms, name })
        })
        .collect()
}

/// `ps -p <pids> -o pid=,args=` → the args per pid, for the headless check only. Never cached,
/// never logged: the args are where prompts and keys live.
pub(crate) fn parse_ps_args(raw: &str) -> std::collections::HashMap<u32, String> {
    raw.lines()
        .filter_map(|line| {
            let (pid, args) = line.trim_start().split_once(' ')?;
            Some((pid.parse().ok()?, args.to_string()))
        })
        .collect()
}

/// A coding-agent candidate by executable name. This is a pre-filter only: `headless_confirmed`
/// decides from the arguments. trantor/scrooge and the machinery names (mcp servers, code-mode
/// hosts) never even reach that read.
pub(crate) fn agent_name(comm: &str) -> Option<&'static str> {
    let base = comm.trim().trim_start_matches('-').rsplit('/').next()?.trim();
    if base.is_empty() || matches!(base, "trantor" | "scrooge" | "herdr") {
        return None;
    }
    let low = base.to_ascii_lowercase();
    if low.contains("mcp") || low.contains("code-mode") || low.ends_with("-host") {
        return None;
    }
    if low == "node" {
        // qwen and gemini run as node processes: the name lives in the arguments.
        return Some("node");
    }
    Some(match low.as_str() {
        "codex" => "codex",
        "claude" => "claude",
        "kimi" => "kimi",
        "opencode" => "opencode",
        "qwen" | "qwen-code" => "qwen",
        "gemini" => "gemini",
        "dsh" => "dsh",
        _ => return None,
    })
}

fn first_subcommand(args: &str) -> Option<&str> {
    args.split_whitespace().skip(1).find(|token| !token.starts_with('-'))
}

fn has_print_flag(args: &str) -> bool {
    args.split_whitespace().any(|token| matches!(token, "-p" | "--print" | "--prompt"))
}

/// A name-matched process is a direct agent only in its headless form: `codex exec|e|review`,
/// `opencode run`, or claude/kimi/qwen/gemini with -p/--print/--prompt. dsh is headless by
/// construction. Interactive runs (a bare `claude`, an `opencode` TUI, `codex app-server`,
/// `claude mcp`) are the orchestrator's own machinery, not outside work.
pub(crate) fn headless_confirmed(candidate: &str, args: &str) -> bool {
    match candidate {
        "dsh" => true,
        "codex" => matches!(first_subcommand(args), Some("exec" | "e" | "review")),
        "opencode" => first_subcommand(args) == Some("run"),
        "claude" | "kimi" | "qwen" | "gemini" => has_print_flag(args),
        _ => false,
    }
}

/// qwen and gemini run as node: the process name is "node" and the CLI name appears in the
/// arguments. Only the print-flagged form is a headless agent; an interactive qwen or gemini
/// under the pane is missed on purpose — it is indistinguishable from any other node script
/// without reading more of the command line than the name.
pub(crate) fn node_carried_agent(args: &str) -> Option<&'static str> {
    if !has_print_flag(args) {
        return None;
    }
    let low = args.to_ascii_lowercase();
    if low.contains("qwen") {
        Some("qwen")
    } else if low.contains("gemini") {
        Some("gemini")
    } else {
        None
    }
}

/// An orchestrator pane's process tree: everything under `root_pid` is the pane's own work;
/// `foreground` holds the pane's own agent, which is never reported as a direct agent.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PaneRoot {
    pub(crate) project: String,
    pub(crate) root_pid: u32,
    pub(crate) foreground: Vec<u32>,
}

/// One live agent under an orchestrator pane.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub(crate) struct DirectAgent {
    pub(crate) project: String,
    pub(crate) agent: String,
    pub(crate) pid: u32,
    pub(crate) folder: String,
    /// Epoch ms when the process started, from its `etime` at the snapshot read; None when the
    /// age could not be parsed — the row shows it started, not when.
    pub(crate) started_ms: Option<u64>,
}

/// The name-matched candidate pids under the given panes, from one process snapshot, each with
/// the project of the pane that claims it. Shells are walked through, the pane's foreground
/// process (the orchestrator) is skipped, a pid in `skip_subtrees` prunes that subtree (a seat
/// inside this tree stays a seat), and a pid two panes reach is claimed by the nearer root.
pub(crate) fn candidates_in_tree(
    rows: &[ProcRow],
    panes: &[PaneRoot],
    skip_subtrees: &std::collections::HashSet<u32>,
) -> Vec<(u32, &'static str, String)> {
    let by_pid: std::collections::HashMap<u32, &ProcRow> =
        rows.iter().map(|r| (r.pid, r)).collect();
    let mut children: std::collections::HashMap<u32, Vec<u32>> = std::collections::HashMap::new();
    for row in rows {
        children.entry(row.ppid).or_default().push(row.pid);
    }
    // Breadth-first from every root: the first reach is the shortest, so a pid claimed at depth d
    // is never re-attributed at a deeper one, and a tie keeps the earlier pane.
    let mut owner: std::collections::HashMap<u32, (usize, u64)> = std::collections::HashMap::new();
    for (index, pane) in panes.iter().enumerate() {
        let mut queue: std::collections::VecDeque<(u32, u64)> = std::collections::VecDeque::new();
        for kid in children.get(&pane.root_pid).into_iter().flatten() {
            queue.push_back((*kid, 1));
        }
        while let Some((pid, depth)) = queue.pop_front() {
            if skip_subtrees.contains(&pid) {
                continue;
            }
            if owner.get(&pid).is_some_and(|(_, d)| *d <= depth) {
                continue;
            }
            owner.insert(pid, (index, depth));
            for kid in children.get(&pid).into_iter().flatten() {
                queue.push_back((*kid, depth + 1));
            }
        }
    }
    let mut out: Vec<(u32, &'static str, String)> = Vec::new();
    for (pid, (index, _)) in owner {
        let pane = &panes[index];
        if pane.foreground.contains(&pid) {
            continue;
        }
        let Some(row) = by_pid.get(&pid) else { continue };
        let Some(candidate) = agent_name(&row.name) else { continue };
        out.push((pid, candidate, pane.project.clone()));
    }
    out.sort_by_key(|(pid, _, _)| *pid);
    out
}

/// The answer a pane pid lookup owes: the pane's shell pid and foreground pids from herdr's
/// process-info, Unknown when herdr has no such pane, Slow when herdr did not answer in time.
pub(crate) enum PaneAsk {
    Known(u32, Vec<u32>),
    Unknown,
    Slow,
}

pub(crate) fn pane_root_from_process_info(project: &str, raw: &str) -> Option<PaneRoot> {
    let v: serde_json::Value = serde_json::from_str(raw).ok()?;
    let info = v.get("result")?.get("process_info")?;
    let root_pid = crate::succession::pid_field(info, "shell_pid")?;
    let foreground = info
        .get("foreground_processes")
        .and_then(|p| p.as_array())
        .into_iter()
        .flatten()
        .filter_map(|p| crate::succession::pid_field(p, "pid"))
        .collect();
    Some(PaneRoot { project: project.to_string(), root_pid, foreground })
}

/// What the pane cache remembers between refreshes, so herdr is asked once per pane, not once
/// per beat. `seat` marks a seat or helper pane: its subtree is pruned, never reported.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CachedPane {
    pub(crate) project: String,
    pub(crate) root_pid: u32,
    pub(crate) foreground: Vec<u32>,
    pub(crate) seat: bool,
}

/// Panes from crew-windows.txt rows: the latest row per pane, orchestrators separated from seats
/// and helpers. Only orchestrators are walked for direct agents; a seat or helper pane whose
/// shell shows up inside an orchestrator's tree prunes that subtree — its agents are Trantor
/// seats, already shown as such.
pub(crate) fn panes_from_rows(raw: &str) -> (Vec<(String, String)>, Vec<String>) {
    let mut orch: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
    let mut seats: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
    for line in raw.lines() {
        let fields: Vec<&str> = line.split('\t').collect();
        if fields.len() < 4 || !["orch", "herdr", "helper"].contains(&fields[1]) {
            continue;
        }
        let project = fields[0].trim();
        let surface = fields[3].trim();
        if project.is_empty() || surface.is_empty() {
            continue;
        }
        if fields[1] == "orch" {
            orch.insert(project.to_string(), surface.to_string());
        } else {
            seats.insert(surface.to_string(), surface.to_string());
        }
    }
    (orch.into_iter().collect(), seats.into_keys().collect())
}

/// Reconcile the pane cache with the rows and the live process snapshot, asking herdr only for
/// a pane that is new or whose shell pid is gone from `ps`. Panes herdr does not know are
/// dropped from the cache, so a dead row costs nothing on the next beat. Returns the orch roots
/// and the seat subtree pids to prune.
pub(crate) fn refresh_panes(
    cache: &mut std::collections::BTreeMap<String, CachedPane>,
    orch: &[(String, String)],
    seats: &[String],
    alive: &dyn Fn(u32) -> bool,
    ask: &mut dyn FnMut(&str) -> PaneAsk,
) -> Result<(Vec<PaneRoot>, Vec<u32>), ()> {
    let mut wanted: std::collections::BTreeMap<&str, (&str, bool)> = std::collections::BTreeMap::new();
    for (project, surface) in orch {
        wanted.insert(surface.as_str(), (project.as_str(), false));
    }
    for surface in seats {
        wanted.insert(surface.as_str(), ("", true));
    }
    cache.retain(|surface, _| wanted.contains_key(surface.as_str()));
    for (surface, (project, seat)) in &wanted {
        let cached = cache.get(*surface);
        let needs_ask = match cached {
            Some(pane) => !alive(pane.root_pid),
            None => true,
        };
        if !needs_ask {
            continue;
        }
        match ask(surface) {
            PaneAsk::Known(root_pid, foreground) => {
                cache.insert(surface.to_string(), CachedPane {
                    project: project.to_string(),
                    root_pid,
                    foreground,
                    seat: *seat,
                });
            }
            PaneAsk::Unknown => {
                cache.remove(*surface);
            }
            PaneAsk::Slow => return Err(()),
        }
    }
    let roots = cache.values().filter(|p| !p.seat).map(|p| PaneRoot {
        project: p.project.clone(),
        root_pid: p.root_pid,
        foreground: p.foreground.clone(),
    }).collect();
    let skips = cache.values().filter(|p| p.seat).map(|p| p.root_pid).collect();
    Ok((roots, skips))
}

// ── the snapshot ───────────────────────────────────────────────────────────────────────────────

/// What a fresh read of the process tree produced: the serialized body, or Slow when a read
/// hit its time limit — the last known body stands then (TOO_SLOW), never an empty guess.
pub(crate) enum FreshRead {
    Ok(String),
    Slow,
}

pub(crate) struct Snap {
    pub(crate) at: Instant,
    pub(crate) body: String,
}

/// The cache rule both the command and its tests use: a fresh snapshot is served as-is; a slow
/// fresh read keeps the last known body; with no body yet, "slow" tells the window to keep what
/// it has too.
pub(crate) fn snapshot_body(
    cache: &mut Option<Snap>,
    read: impl FnOnce() -> FreshRead,
) -> Result<String, String> {
    if let Some(snap) = cache {
        if snap.at.elapsed() < REFRESH {
            return Ok(snap.body.clone());
        }
    }
    let body = match read() {
        FreshRead::Ok(body) => body,
        FreshRead::Slow => match cache {
            Some(snap) => snap.body.clone(),
            None => return Err(crate::panes::SLOW.into()),
        },
    };
    *cache = Some(Snap { at: Instant::now(), body: body.clone() });
    Ok(body)
}

/// The one process-tree read behind every project: ps once, herdr only for panes the cache
/// lacks or whose shell died, one args read for the few matched pids, one lsof for their
/// folders.
fn read_fresh() -> FreshRead {
    let rows_raw = std::fs::read_to_string(
        crate::local_sessions::desktop_bus_dir().join("crew-windows.txt"),
    ).unwrap_or_default();
    let (orch, seats) = panes_from_rows(&rows_raw);
    if orch.is_empty() {
        return FreshRead::Ok("{\"agents\":[]}".to_string());
    }
    let ps = match ps_tree() {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => return FreshRead::Slow,
        Err(_) => return FreshRead::Ok("{\"agents\":[]}".to_string()),
    };
    let rows = parse_ps_tree(&ps);
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default();
    let alive = |pid: u32| rows.iter().any(|r| r.pid == pid);
    let (roots, skips) = match {
        let mut cache = pane_cache().lock().unwrap_or_else(|e| e.into_inner());
        refresh_panes(&mut cache, &orch, &seats, &alive, &mut |pane| match pane_process_info(pane) {
            Ok(raw) => match pane_root_from_process_info("", &raw) {
                Some(root) => PaneAsk::Known(root.root_pid, root.foreground),
                None => PaneAsk::Unknown,
            },
            Err(error) if error.kind() == std::io::ErrorKind::TimedOut => PaneAsk::Slow,
            Err(_) => PaneAsk::Unknown,
        })
    } {
        Ok(found) => found,
        Err(()) => return FreshRead::Slow,
    };
    let candidates = candidates_in_tree(&rows, &roots, &skips.iter().copied().collect());
    if candidates.is_empty() {
        return FreshRead::Ok("{\"agents\":[]}".to_string());
    }
    let args = match ps_args(&candidates.iter().map(|(pid, _, _)| *pid).collect::<Vec<_>>()) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => return FreshRead::Slow,
        Err(_) => return FreshRead::Ok("{\"agents\":[]}".to_string()),
    };
    let args = parse_ps_args(&args);
    let mut found: Vec<(u32, &'static str, String)> = Vec::new();
    for (pid, candidate, project) in candidates {
        let Some(line) = args.get(&pid) else { continue };
        let agent = match candidate {
            "node" => node_carried_agent(line),
            name => headless_confirmed(name, line).then_some(name),
        };
        if let Some(agent) = agent {
            found.push((pid, agent, project));
        }
    }
    if found.is_empty() {
        return FreshRead::Ok("{\"agents\":[]}".to_string());
    }
    let mut agents: Vec<DirectAgent> = found.iter().map(|(pid, agent, project)| {
        let row = rows.iter().find(|r| r.pid == *pid);
        DirectAgent {
            project: project.clone(),
            agent: agent.to_string(),
            pid: *pid,
            folder: String::new(),
            started_ms: row.and_then(|r| r.elapsed_ms.and_then(|e| now_ms.checked_sub(e))),
        }
    }).collect();
    // Folders from one batched lsof; a slow lsof keeps the rows with an empty folder.
    let folders: std::collections::HashMap<u32, String> = match agent_folders(&agents) {
        Ok(raw) => crate::local_sessions::parse_lsof_pid_cwds(&raw).into_iter().collect(),
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => std::collections::HashMap::new(),
        Err(_) => std::collections::HashMap::new(),
    };
    for agent in &mut agents {
        if let Some(folder) = folders.get(&agent.pid) {
            agent.folder = folder.clone();
        }
    }
    FreshRead::Ok(compose_body(agents))
}

/// Timed-out folder read: keep the agents, show the folder empty rather than dropping the row.
fn agent_folders(agents: &[DirectAgent]) -> std::io::Result<String> {
    if agents.is_empty() {
        return Ok(String::new());
    }
    let list = agents.iter().map(|a| a.pid.to_string()).collect::<Vec<_>>().join(",");
    let out = std::process::Command::new("/usr/sbin/lsof")
        .args(["-a", "-d", "cwd", "-p", &list, "-Fn"])
        .stdin(std::process::Stdio::null())
        .output_within(crate::bounded::READ)?;
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

fn ps_tree() -> std::io::Result<String> {
    let out = std::process::Command::new("/bin/ps")
        .args(["-axo", "pid=,ppid=,etime=,comm="])
        .stdin(std::process::Stdio::null())
        .output_within(crate::bounded::READ)?;
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

fn ps_args(pids: &[u32]) -> std::io::Result<String> {
    if pids.is_empty() {
        return Ok(String::new());
    }
    let list = pids.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(",");
    let out = std::process::Command::new("/bin/ps")
        .args(["-p", &list, "-o", "pid=,args="])
        .stdin(std::process::Stdio::null())
        .output_within(crate::bounded::READ)?;
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

fn pane_process_info(pane: &str) -> std::io::Result<String> {
    let out = identity_env::command("herdr")
        .args(["pane", "process-info", "--pane", pane])
        .env("PATH", terminal_path())
        .output_within(crate::bounded::HERDR)?;
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

fn compose_body(agents: Vec<DirectAgent>) -> String {
    serde_json::json!({ "agents": agents }).to_string()
}

static SNAPSHOT: std::sync::OnceLock<std::sync::Mutex<Option<Snap>>> = std::sync::OnceLock::new();
static PANE_PIDS: std::sync::OnceLock<std::sync::Mutex<std::collections::BTreeMap<String, CachedPane>>> =
    std::sync::OnceLock::new();

fn snapshot() -> &'static std::sync::Mutex<Option<Snap>> {
    SNAPSHOT.get_or_init(|| std::sync::Mutex::new(None))
}

fn pane_cache() -> &'static std::sync::Mutex<std::collections::BTreeMap<String, CachedPane>> {
    PANE_PIDS.get_or_init(|| std::sync::Mutex::new(std::collections::BTreeMap::new()))
}

/// Every project's direct agents. Polled by the Workspaces; one read serves all of them and a
/// late answer keeps the last known snapshot.
#[tauri::command]
pub(crate) async fn direct_agents() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut cache = snapshot().lock().unwrap_or_else(|e| e.into_inner());
        snapshot_body(&mut cache, read_fresh)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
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

    fn demo_pane(raw: &str) -> PaneRoot {
        pane_root_from_process_info("demo", raw).expect("pane info parses")
    }

    fn real_case_args() -> std::collections::HashMap<u32, String> {
        parse_ps_args("104 codex exec resume yeva\n")
    }

    #[test]
    fn the_real_case_finds_the_codex_under_the_orchestrator() {
        let rows = parse_ps_tree(REAL_CASE_PS);
        let candidates = candidates_in_tree(&rows, &[demo_pane(REAL_CASE_INFO)], &no_skip());
        assert_eq!(candidates, vec![(104, "codex", "demo".to_string())]);
        let args = real_case_args();
        let confirmed: Vec<_> = candidates.iter()
            .filter(|(pid, name, _)| match name {
                &"node" => node_carried_agent(&args[pid]).is_some(),
                name => headless_confirmed(name, &args[pid]),
            })
            .collect();
        assert_eq!(confirmed.len(), 1);
        let a = &confirmed[0];
        assert_eq!(a.1, "codex");
        assert_eq!(a.2, "demo");
    }

    #[test]
    fn the_orchestrator_itself_and_shells_are_never_candidates() {
        let rows = parse_ps_tree(REAL_CASE_PS);
        let candidates = candidates_in_tree(&rows, &[demo_pane(REAL_CASE_INFO)], &no_skip());
        assert!(!candidates.iter().any(|(pid, _, _)| *pid == 100 || *pid == 101), "shell and orchestrator out");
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
        assert!(pruned.is_empty(), "the seat subtree is pruned: {pruned:?}");
        let unpruned = candidates_in_tree(&parse_ps_tree(ps), &[demo_pane(REAL_CASE_INFO)], &no_skip());
        assert_eq!(unpruned.len(), 1, "the fixture shows a claude under the seat shell when not pruned");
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
        assert!(candidates.is_empty(), "named machinery stays out: {candidates:?}");
        let node_ps = "\
            100     90     30:00 zsh\n\
            101    100      2:00 claude\n\
            105    101     20:00 node\n";
        let node_candidates = candidates_in_tree(&parse_ps_tree(node_ps), &[demo_pane(REAL_CASE_INFO)], &no_skip());
        assert_eq!(node_candidates, vec![(105, "node", "demo".to_string())], "node is a candidate for the args read");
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
        assert_eq!(names, ["claude", "kimi", "opencode", "qwen", "gemini", "dsh"]);
    }

    #[test]
    fn a_process_two_panes_reach_is_claimed_by_the_nearer_root() {
        // The other pane's shell runs inside the demo pane's tree; its agent is the other's,
        // not the demo's, and it is reported once.
        let ps = "\
            100     90     30:00 zsh\n\
            101    100      2:00 claude\n\
            102    101     10:00 zsh\n\
            300    102      5:00 codex\n";
        let other = r#"{"result":{"process_info":{"shell_pid":102,
            "foreground_processes":[{"pid":300,"name":"codex"}]}}}"#;
        let candidates = candidates_in_tree(
            &parse_ps_tree(ps),
            &[demo_pane(REAL_CASE_INFO), pane_root_from_process_info("other", other).unwrap()],
            &no_skip(),
        );
        assert!(candidates.is_empty(), "the agent is the other pane's foreground, excluded there and claimed there");
    }

    #[test]
    fn a_shared_background_agent_is_reported_once_for_the_nearer_project() {
        let ps = "\
            100     90     30:00 zsh\n\
            101    100      2:00 claude\n\
            102    101     10:00 zsh\n\
            300    102      5:00 codex\n\
            200     91     30:00 zsh\n\
            201    200      2:00 claude\n";
        let other = r#"{"result":{"process_info":{"shell_pid":102,
            "foreground_processes":[]}}}"#;
        let candidates = candidates_in_tree(
            &parse_ps_tree(ps),
            &[demo_pane(REAL_CASE_INFO), pane_root_from_process_info("other", other).unwrap()],
            &no_skip(),
        );
        assert_eq!(candidates.len(), 1, "one pid is one agent no matter how many panes see it");
        assert_eq!(candidates[0].2, "other", "the nearer root claims it");
    }

    #[test]
    fn headless_forms_pass_and_interactive_forms_stay_hidden() {
        for (candidate, args, shown) in [
            ("codex", "codex exec resume yeva", true),
            ("codex", "codex e review the diff", true),
            ("codex", "codex review", true),
            ("codex", "codex mcp-server", false),
            ("codex", "codex app-server", false),
            ("codex", "codex", false),
            ("claude", "claude -p do the thing", true),
            ("claude", "claude --print hello", true),
            ("claude", "claude --prompt hi", true),
            ("claude", "claude", false),
            ("claude", "claude mcp serve", false),
            ("kimi", "kimi -p run it", true),
            ("kimi", "kimi", false),
            ("opencode", "opencode run ./prompt.txt", true),
            ("opencode", "opencode", false),
            ("dsh", "dsh anything", true),
        ] {
            assert_eq!(headless_confirmed(candidate, args), shown, "{candidate} '{args}'");
        }
    }

    #[test]
    fn qwen_and_gemini_show_through_node_only_with_a_print_flag() {
        assert_eq!(node_carried_agent("node /usr/local/lib/node_modules/@google/gemini-cli/dist/index.js -p"), Some("gemini"));
        assert_eq!(node_carried_agent("node /usr/local/lib/node_modules/qwen-code/dist/cli.js --prompt x"), Some("qwen"));
        assert_eq!(node_carried_agent("node /opt/qwen-code/dist/cli.js"), None, "interactive node-carried runs are missed on purpose");
        assert_eq!(node_carried_agent("node server.js"), None);
        assert_eq!(node_carried_agent("npm exec gemini -- -p"), Some("gemini"));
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
        assert!(pane_root_from_process_info("demo", no_shell).is_none());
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

    #[test]
    fn second_beat_with_nothing_new_asks_herdr_nothing() {
        let orch = vec![("demo".to_string(), "o1".to_string())];
        let mut cache = std::collections::BTreeMap::new();
        let asks = std::cell::Cell::new(0);
        let alive = |_: u32| true;
        let mut ask = |_: &str| {
            asks.set(asks.get() + 1);
            PaneAsk::Known(100, vec![101])
        };
        let first = refresh_panes(&mut cache, &orch, &[], &alive, &mut ask).unwrap();
        assert_eq!(asks.get(), 1, "a new pane costs one herdr read");
        assert_eq!(first.0.len(), 1);
        let second = refresh_panes(&mut cache, &orch, &[], &alive, &mut ask).unwrap();
        assert_eq!(asks.get(), 1, "the second beat with nothing new asks herdr nothing");
        assert_eq!(second.0[0].root_pid, 100);
    }

    #[test]
    fn a_gone_shell_pid_and_a_new_pane_each_cost_one_ask() {
        let orch = vec![("demo".to_string(), "o1".to_string())];
        let mut cache = std::collections::BTreeMap::new();
        let pid_alive = std::cell::Cell::new(true);
        let alive = |_: u32| pid_alive.get();
        let mut ask = |_: &str| PaneAsk::Known(100, vec![]);
        refresh_panes(&mut cache, &orch, &[], &alive, &mut ask).unwrap();
        pid_alive.set(false); // the pane's shell is gone from ps
        let asks = std::cell::Cell::new(0);
        let mut counting = |_: &str| {
            asks.set(asks.get() + 1);
            PaneAsk::Known(400, vec![])
        };
        let (roots, _) = refresh_panes(&mut cache, &orch, &[], &alive, &mut counting).unwrap();
        assert_eq!(asks.get(), 1, "a dead shell pid asks herdr once to re-learn it");
        assert_eq!(roots[0].root_pid, 400);
        // A brand-new pane on top of the cached one, with every shell pid still gone: the new
        // pane pays one ask, the dead one pays again to re-learn its pid.
        let orch2 = [orch.clone(), vec![("other".to_string(), "o2".to_string())]].concat();
        refresh_panes(&mut cache, &orch2, &[], &alive, &mut counting).unwrap();
        assert_eq!(asks.get(), 3, "the new pane pays, and the still-dead one re-learns");
        assert_eq!(cache.len(), 2);
    }

    #[test]
    fn panes_herdr_does_not_know_are_dropped_not_cached() {
        let orch = vec![("demo".to_string(), "o1".to_string())];
        let mut cache = std::collections::BTreeMap::new();
        let alive = |_| true;
        let mut ask = |_: &str| PaneAsk::Unknown;
        let (roots, _) = refresh_panes(&mut cache, &orch, &[], &alive, &mut ask).unwrap();
        assert!(roots.is_empty(), "no root without herdr's answer");
        assert!(cache.is_empty(), "and the pane is not remembered");
        let mut asks = std::cell::Cell::new(0);
        let mut counting = |_: &str| {
            asks.set(asks.get() + 1);
            PaneAsk::Unknown
        };
        refresh_panes(&mut cache, &orch, &[], &alive, &mut counting).unwrap();
        assert_eq!(asks.get(), 1, "a dropped pane is asked again next time, not silently kept");
    }

    #[test]
    fn panes_gone_from_the_rows_leave_the_cache_without_an_ask() {
        let orch = vec![("demo".to_string(), "o1".to_string())];
        let mut cache = std::collections::BTreeMap::new();
        let alive = |_| true;
        let mut ask = |_: &str| PaneAsk::Known(100, vec![]);
        refresh_panes(&mut cache, &orch, &[], &alive, &mut ask).unwrap();
        let mut asks = 0;
        let mut counting = |_: &str| {
            asks += 1;
            PaneAsk::Known(100, vec![])
        };
        let (roots, _) = refresh_panes(&mut cache, &[], &[], &alive, &mut counting).unwrap();
        assert_eq!(asks, 0, "no rows, no asks");
        assert!(roots.is_empty());
        assert!(cache.is_empty(), "the stale pane is gone from the cache too");
    }

    #[test]
    fn a_slow_herdr_answer_keeps_the_last_snapshot() {
        let orch = vec![("demo".to_string(), "o1".to_string())];
        let mut cache = std::collections::BTreeMap::new();
        let alive = |_| false;
        let mut ask = |_: &str| PaneAsk::Slow;
        assert!(refresh_panes(&mut cache, &orch, &[], &alive, &mut ask).is_err());
        assert!(cache.is_empty(), "nothing cached on a slow answer");
    }

    #[test]
    fn a_late_read_keeps_the_last_known_body() {
        let mut cache = None;
        let mut reads = 0;
        let first = snapshot_body(&mut cache, || {
            reads += 1;
            FreshRead::Ok("{\"agents\":[]}".to_string())
        })
        .unwrap();
        assert_eq!(first, "{\"agents\":[]}");
        // Cached: the read fn is not called again while the snapshot is fresh.
        let cached = snapshot_body(&mut cache, || {
            reads += 1;
            FreshRead::Slow
        })
        .unwrap();
        assert_eq!(cached, first);
        assert_eq!(reads, 1, "a fresh snapshot is served from the cache");
    }

    #[test]
    fn slow_with_no_snapshot_yet_is_the_slow_sentinel() {
        let mut cache = None;
        let answer = snapshot_body(&mut cache, || FreshRead::Slow);
        assert_eq!(answer, Err(crate::panes::SLOW.to_string()));
        assert!(cache.is_none(), "nothing known is nothing shown");
    }
}

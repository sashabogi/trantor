//! Agents an orchestrator runs outside Trantor (#18107): a headless coding agent under an
//! orchestrator pane's process shows in that project's Workspace. One `ps` read serves every
//! project, at most every REFRESH, off the UI thread; a late answer keeps the last snapshot.
//! Args are decided in memory, never logged; herdr re-answers new panes, changed rows, dead pids.
use crate::bounded::Bounded as _;
#[allow(unused_imports)]
use super::*;

/// How often the process tree may be re-read, whichever project asks.
pub(crate) const REFRESH: Duration = Duration::from_secs(10);
/// An "unknown pane" answer is re-asked after this long, not every beat.
pub(crate) const UNKNOWN_RETRY: Duration = Duration::from_secs(600);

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

/// codex options that consume the next word as their value — `codex -m opus exec` spells its
/// subcommand after the value, so a bare "first non-flag token" reads "opus". Mirrors
/// AGENTS.codex.values in lib/direct-agent.mjs (#18106).
const CODEX_VALUE_OPTIONS: &[&str] = &[
    "-c", "--config", "-m", "--model", "-p", "--profile", "-s", "--sandbox", "-C", "--cd",
    "-a", "--ask-for-approval", "-i", "--image", "--add-dir", "--enable", "--disable",
    "--remote", "--remote-auth-token-env", "--local-provider", "--env",
];

/// The subcommand of a codex argv: skips flags and the values of value-taking options.
pub(crate) fn codex_subcommand(args: &str) -> Option<&str> {
    let mut tokens = args.split_whitespace().skip(1);
    while let Some(token) = tokens.next() {
        if token == "--" {
            return tokens.next();
        }
        if CODEX_VALUE_OPTIONS.contains(&token) {
            tokens.next();
            continue;
        }
        if token.starts_with('-') {
            continue;
        }
        return Some(token);
    }
    None
}

/// The headless print flag, as a word: -p, --print, --prompt, each also spelled `--flag=value`.
fn has_headless_flag(args: &str) -> bool {
    args.split_whitespace().take_while(|t| *t != "--").any(|token| {
        matches!(token, "-p" | "--print" | "--prompt")
            || token.starts_with("--print=")
            || token.starts_with("--prompt=")
            || token.starts_with("-p=")
    })
}

/// A name-matched process is a direct agent only in its headless form: `codex exec|e|review`,
/// `opencode run`, or claude/kimi/qwen/gemini with a print flag; dsh is headless by
/// construction. Interactive runs — the orchestrator itself, TUIs, app-servers, `claude mcp`,
/// `--help` — fail this check, so no pid list is needed to hide the pane's own agent.
pub(crate) fn headless_confirmed(candidate: &str, args: &str) -> bool {
    match candidate {
        "dsh" => true,
        "codex" => {
            let tokens: Vec<&str> = args.split_whitespace().collect();
            if tokens.iter().take_while(|t| **t != "--").any(|t| matches!(*t, "--help" | "-h" | "--version" | "-V")) {
                return false;
            }
            matches!(codex_subcommand(args), Some("exec" | "e" | "review"))
        }
        "opencode" => {
            let mut tokens = args.split_whitespace().skip(1);
            let first = tokens.find(|token| !token.starts_with('-'));
            first == Some("run")
        }
        "claude" | "kimi" | "qwen" | "gemini" => has_headless_flag(args),
        _ => false,
    }
}

/// qwen and gemini run as node: the CLI name appears in the arguments, and only the
/// print-flagged form counts — an interactive one is missed on purpose, being otherwise
/// indistinguishable from any node script. The flag may sit behind a wrapper's `--`
/// (`npm exec gemini -- -p`), so the whole argv is scanned.
pub(crate) fn node_carried_agent(args: &str) -> Option<&'static str> {
    let flagged = args.split_whitespace().any(|token| {
        matches!(token, "-p" | "--print" | "--prompt")
            || token.starts_with("--print=")
            || token.starts_with("--prompt=")
            || token.starts_with("-p=")
    });
    if !flagged {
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

/// An orchestrator pane's process tree: everything under `root_pid` is the pane's own work.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PaneRoot {
    pub(crate) project: String,
    pub(crate) root_pid: u32,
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

/// What `direct_agents` answers. The fixture DirectAgents.fixture.json next to the hook holds
/// exactly this shape; a Rust test below keeps the two sides on one contract.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub(crate) struct DirectAgentsSnapshot {
    pub(crate) agents: Vec<DirectAgent>,
}

/// The name-matched candidate pids under the given panes, from one process snapshot, each with
/// the project of the pane that claims it. Shells are walked through, a pid in `skip_subtrees`
/// prunes that subtree (a seat inside this tree stays a seat), and a pid two panes reach is
/// claimed by the nearer root. The headless check on the args decides afterwards.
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
        let Some(row) = by_pid.get(&pid) else { continue };
        let Some(candidate) = agent_name(&row.name) else { continue };
        out.push((pid, candidate, pane.project.clone()));
    }
    out.sort_by_key(|(pid, _, _)| *pid);
    out
}

/// The answer a pane pid lookup owes: the pane's shell pid from herdr's process-info, Unknown
/// when herdr has no such pane, Slow when herdr did not answer in time.
pub(crate) enum PaneAsk {
    Known(u32),
    Unknown,
    Slow,
}

pub(crate) fn pane_root_from_process_info(project: &str, raw: &str) -> Option<PaneRoot> {
    let v: serde_json::Value = serde_json::from_str(raw).ok()?;
    let info = v.get("result")?.get("process_info")?;
    let root_pid = crate::succession::pid_field(info, "shell_pid")?;
    // foreground_processes is deliberately not read: a codex exec that was in the pane's
    // foreground group when the app started must still show, and the orchestrator's own
    // interactive process fails headless_confirmed by its args anyway.
    Some(PaneRoot { project: project.to_string(), root_pid })
}

/// What the pane cache remembers between refreshes, so herdr is asked once per pane, not once
/// per beat. An Unknown answer is remembered too — re-asked on a changed row, UNKNOWN_RETRY.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CachedPane {
    pub(crate) project: String,
    pub(crate) seat: bool,
    pub(crate) row: String,
    pub(crate) state: CachedState,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum CachedState {
    Known { root_pid: u32 },
    Unknown { since: Instant },
}

/// Panes from crew-windows.txt rows: the latest row per pane, orchestrators separated from
/// seats and helpers. Only orchestrators are walked for direct agents; a seat or helper pane
/// whose shell shows up inside an orchestrator's tree prunes that subtree — its agents are
/// Trantor seats, already shown as such.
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

fn row_of(raw: &str, surface: &str) -> String {
    raw.lines()
        .find(|line| line.split('\t').nth(3).map(str::trim) == Some(surface))
        .unwrap_or_default()
        .to_string()
}

/// Reconcile the pane cache with the rows and the live process snapshot. herdr is asked only
/// for a pane the cache lacks, whose crew-windows row changed, whose known shell pid left ps,
/// beat. Returns the orch roots and the seat subtree pids to prune.
pub(crate) fn refresh_panes(
    cache: &mut std::collections::BTreeMap<String, CachedPane>,
    orch: &[(String, String)],
    seats: &[String],
    rows_raw: &str,
    alive: &dyn Fn(u32) -> bool,
    now: Instant,
    ask: &mut dyn FnMut(&str) -> PaneAsk,
) -> Result<(Vec<PaneRoot>, Vec<u32>), ()> {
    let mut wanted: std::collections::BTreeMap<String, (String, bool)> = std::collections::BTreeMap::new();
    for (project, surface) in orch {
        wanted.insert(surface.clone(), (project.clone(), false));
    }
    for surface in seats {
        wanted.insert(surface.clone(), (String::new(), true));
    }
    cache.retain(|surface, _| wanted.contains_key(surface));
    for (surface, (project, seat)) in &wanted {
        let row = row_of(rows_raw, surface);
        let cached = cache.get(surface);
        let needs_ask = match cached {
            None => true,
            Some(pane) => {
                pane.row != row
                    || match pane.state {
                        CachedState::Known { root_pid } => !alive(root_pid),
                        CachedState::Unknown { since } => now.saturating_duration_since(since) >= UNKNOWN_RETRY,
                    }
            }
        };
        if !needs_ask {
            continue;
        }
        let state = match ask(surface) {
            PaneAsk::Known(root_pid) => CachedState::Known { root_pid },
            PaneAsk::Unknown => CachedState::Unknown { since: now },
            PaneAsk::Slow => return Err(()),
        };
        cache.insert(surface.clone(), CachedPane {
            project: project.clone(),
            seat: *seat,
            row,
            state,
        });
    }
    let roots = cache.values()
        .filter_map(|p| match p.state {
            CachedState::Known { root_pid } if !p.seat => Some(PaneRoot { project: p.project.clone(), root_pid }),
            _ => None,
        })
        .collect();
    let skips = cache.values()
        .filter_map(|p| match p.state {
            CachedState::Known { root_pid } if p.seat => Some(root_pid),
            _ => None,
        })
        .collect();
    Ok((roots, skips))
}

// ── the snapshot ───────────────────────────────────────────────────────────────────────────────

/// What a fresh read of the process tree produced: the snapshot, or Slow when a read hit its
/// time limit — the last known snapshot stands then (TOO_SLOW), never an empty guess.
pub(crate) enum FreshRead {
    Ok(DirectAgentsSnapshot),
    Slow,
}

pub(crate) struct Snap {
    pub(crate) at: Instant,
    pub(crate) snapshot: DirectAgentsSnapshot,
}

/// The cache rule both the command and its tests use: a fresh snapshot is served as-is; a slow
/// fresh read keeps the last known one; with nothing known yet, "slow" tells the window to
/// keep what it has too.
pub(crate) fn snapshot_body(
    cache: &mut Option<Snap>,
    read: impl FnOnce() -> FreshRead,
) -> Result<DirectAgentsSnapshot, String> {
    if let Some(snap) = cache {
        if snap.at.elapsed() < REFRESH {
            return Ok(snap.snapshot.clone());
        }
    }
    let snapshot = match read() {
        FreshRead::Ok(snapshot) => snapshot,
        FreshRead::Slow => match cache {
            Some(snap) => snap.snapshot.clone(),
            None => return Err(crate::panes::SLOW.into()),
        },
    };
    *cache = Some(Snap { at: Instant::now(), snapshot: snapshot.clone() });
    Ok(snapshot)
}

/// The one process-tree read behind every project: ps once, herdr only for panes the cache
/// wants, one args read for the few matched pids, one lsof for their folders.
fn read_fresh() -> FreshRead {
    let rows_raw = std::fs::read_to_string(
        crate::local_sessions::desktop_bus_dir().join("crew-windows.txt"),
    ).unwrap_or_default();
    let (orch, seats) = panes_from_rows(&rows_raw);
    if orch.is_empty() {
        return FreshRead::Ok(DirectAgentsSnapshot { agents: Vec::new() });
    }
    let ps = match ps_tree() {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => return FreshRead::Slow,
        Err(_) => return FreshRead::Ok(DirectAgentsSnapshot { agents: Vec::new() }),
    };
    let rows = parse_ps_tree(&ps);
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default();
    let alive = |pid: u32| rows.iter().any(|r| r.pid == pid);
    let (roots, skips) = match {
        let mut cache = pane_cache().lock().unwrap_or_else(|e| e.into_inner());
        refresh_panes(&mut cache, &orch, &seats, &rows_raw, &alive, Instant::now(), &mut |pane| {
            match pane_process_info(pane) {
                Ok(raw) => match pane_root_from_process_info("", &raw) {
                    Some(root) => PaneAsk::Known(root.root_pid),
                    None => PaneAsk::Unknown,
                },
                Err(error) if error.kind() == std::io::ErrorKind::TimedOut => PaneAsk::Slow,
                Err(_) => PaneAsk::Unknown,
            }
        })
    } {
        Ok(found) => found,
        Err(()) => return FreshRead::Slow,
    };
    let candidates = candidates_in_tree(&rows, &roots, &skips.iter().copied().collect());
    if candidates.is_empty() {
        return FreshRead::Ok(DirectAgentsSnapshot { agents: Vec::new() });
    }
    let args_raw = match ps_args(&candidates.iter().map(|(pid, _, _)| *pid).collect::<Vec<_>>()) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => return FreshRead::Slow,
        Err(_) => return FreshRead::Ok(DirectAgentsSnapshot { agents: Vec::new() }),
    };
    let args = parse_ps_args(&args_raw);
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
        return FreshRead::Ok(DirectAgentsSnapshot { agents: Vec::new() });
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
    FreshRead::Ok(DirectAgentsSnapshot { agents })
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
pub(crate) async fn direct_agents() -> Result<DirectAgentsSnapshot, String> {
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
        ] {
            assert_eq!(headless_confirmed(candidate, args), shown, "{candidate} '{args}'");
        }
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
            FreshRead::Slow
        })
        .unwrap();
        assert_eq!(cached, empty);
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

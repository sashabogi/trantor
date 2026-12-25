//! Agents an orchestrator runs outside Trantor (#18107): a headless coding agent under an
//! orchestrator pane's process shows in that project's Workspace. One `ps` read serves every
//! project, at most every REFRESH, off the UI thread; a late answer keeps the last snapshot.
//! Args are decided in memory, never logged; herdr re-answers new panes, changed rows, dead pids.
use crate::bounded::Bounded as _;
#[allow(unused_imports)]
use super::*;

/// How long a read snapshot is served before the next call re-reads: about half the poll beat,
/// so a row never waits two full cycles.
pub(crate) const REFRESH: Duration = Duration::from_secs(5);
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
    // Windows spells its executables claude.exe and opencode.exe
    let low = base.strip_suffix(".exe").unwrap_or(base).to_ascii_lowercase();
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
        // the CLI binary is ~/.kimi-code/bin/kimi but the process names itself "kimi-code"
        "kimi" | "kimi-code" => "kimi",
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
/// Returns the token index too, so `codex review` can tell a bare subcommand from one followed
/// by a prompt.
fn find_subcommand<'a>(tokens: &[&'a str], values: &[&str]) -> Option<(usize, &'a str)> {
    let mut i = 0;
    while i < tokens.len() {
        let token = tokens[i];
        if token == "--" {
            return tokens.get(i + 1).map(|sub| (i + 1, *sub));
        }
        if values.contains(&token) {
            i += 2;
            continue;
        }
        if token.starts_with('-') {
            i += 1;
            continue;
        }
        return Some((i, token));
    }
    None
}

pub(crate) fn codex_subcommand(args: &str) -> Option<&str> {
    let tokens: Vec<&str> = args.split_whitespace().skip(1).collect();
    find_subcommand(&tokens, CODEX_VALUE_OPTIONS).map(|(_, sub)| sub)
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
/// `opencode run`, or claude/kimi/qwen/gemini with a print flag; dsh is
/// headless by construction. Interactive runs — the orchestrator itself, TUIs, app-servers,
/// `claude mcp`, `--help` — fail this check, so no pid list hides the pane's own agent.
pub(crate) fn headless_confirmed(candidate: &str, args: &str) -> bool {
    let help_or_version = || {
        args.split_whitespace()
            .take_while(|t| *t != "--")
            .skip(1)
            .any(|t| matches!(t, "--help" | "-h" | "--version" | "-V"))
    };
    match candidate {
        "dsh" => !help_or_version(),
        "codex" => {
            if help_or_version() {
                return false;
            }
            let tokens: Vec<&str> = args.split_whitespace().skip(1).collect();
            match find_subcommand(&tokens, CODEX_VALUE_OPTIONS) {
                Some((_, "exec" | "e" | "review")) => true,
                _ => false,
            }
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

/// node processes carry the CLI in their script path, not their name: dsh, and CLIs installed
/// through npm. A path component must name the package — `gemini-app/server.js` is not
/// gemini-cli, and its `-p 3000` is a port, not a print flag. Mirrors the package map in
/// lib/direct-agent.mjs (#18106); the headless rules of the found agent then apply as usual.
const NODE_PACKAGES: &[(&str, &str)] = &[
    ("claude-code", "claude"),
    ("gemini-cli", "gemini"),
    ("qwen-code", "qwen"),
    ("opencode-ai", "opencode"),
    ("kimi-code", "kimi"),
    ("dsh", "dsh"),
];

/// node flags that consume the next word, so the script is not mistaken for them.
const NODE_VALUE_OPTIONS: &[&str] = &["-r", "--require", "--import", "-e", "--eval", "-p", "--print"];

pub(crate) fn node_carried_agent(args: &str) -> Option<&'static str> {
    let tokens: Vec<&str> = args.split_whitespace().collect();
    // argv[0] is node itself; skip its flags and their values to reach the script (argv[1]).
    let mut i = 1;
    while i < tokens.len() {
        let token = tokens[i];
        if token.starts_with('-') {
            if NODE_VALUE_OPTIONS.contains(&token) {
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        break;
    }
    let script = tokens.get(i)?;
    // Started from PATH, ps shows the link (/opt/homebrew/bin/gemini), not the package behind it.
    let linked = match script.rsplit('/').next() {
        Some("gemini") => Some("gemini"),
        Some("qwen") => Some("qwen"),
        _ => None,
    };
    let agent = linked.or_else(|| NODE_PACKAGES.iter()
        .find(|(package, _)| script.split('/').any(|component| component == *package))
        .map(|(_, agent)| *agent))?;
    headless_confirmed(agent, args).then_some(agent)
}

/// kimi-code replaces its arguments with its name, so a print flag never shows. Under another
/// coding agent it is a run of its own; alone in the pane it is the orchestrator.
pub(crate) fn renamed_kimi_run(rows: &[ProcRow], pid: u32, args: &str) -> bool {
    if args.trim() != "kimi-code" {
        return false;
    }
    let row_of = |pid: u32| rows.iter().find(|r| r.pid == pid);
    let mut at = row_of(pid).map(|r| r.ppid);
    // A process tree is shallow; the limit only guards against a torn ps read that loops.
    for _ in 0..64 {
        let Some(row) = at.and_then(row_of) else { return false };
        match agent_name(&row.name) {
            Some("kimi") => return false,
            Some("node") | None => at = Some(row.ppid),
            Some(_) => return true,
        }
    }
    false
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
/// time limit. `Slow(Some(pids))` means a fresh ps WAS read, so agents whose pid is gone drop
/// out of the stale snapshot instead of freezing the list; `Slow(None)` keeps it whole.
pub(crate) enum FreshRead {
    Ok(DirectAgentsSnapshot),
    Slow(Option<Vec<u32>>),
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
        FreshRead::Slow(alive) => {
            let Some(snap) = cache else { return Err(crate::panes::SLOW.into()) };
            let mut served = snap.snapshot.clone();
            if let Some(alive) = alive {
                // A fresh ps exists: the gone stay gone even while herdr is slow. The cache
                // keeps its old stamp, so the next call retries the slow read.
                served.agents.retain(|agent| alive.contains(&agent.pid));
            }
            return Ok(served);
        }
    };
    *cache = Some(Snap { at: Instant::now(), snapshot: snapshot.clone() });
    Ok(snapshot)
}

/// gemini re-execs itself as a child with the same arguments: one run would be two rows. The
/// parent and the child carry the same agent name — keep the parent, drop the re-exec.
pub(crate) fn dedupe_respawns(rows: &[ProcRow], agents: &mut Vec<DirectAgent>) {
    let ppid_of: std::collections::HashMap<u32, u32> =
        rows.iter().map(|r| (r.pid, r.ppid)).collect();
    // The confirmed agents themselves, keyed by (pid, name): an agent whose parent is the same
    // agent is a re-exec, not a second run.
    let confirmed: std::collections::HashSet<(u32, String)> = agents.iter()
        .map(|a| (a.pid, a.agent.clone()))
        .collect();
    agents.retain(|agent| {
        let Some(parent) = ppid_of.get(&agent.pid) else { return true };
        !confirmed.contains(&(*parent, agent.agent.clone()))
    });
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
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => return FreshRead::Slow(None),
        Err(_) => return FreshRead::Ok(DirectAgentsSnapshot { agents: Vec::new() }),
    };
    let rows = parse_ps_tree(&ps);
    let alive_pids: Vec<u32> = rows.iter().map(|r| r.pid).collect();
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
        Err(()) => return FreshRead::Slow(Some(alive_pids)),
    };
    let candidates = candidates_in_tree(&rows, &roots, &skips.iter().copied().collect());
    if candidates.is_empty() {
        return FreshRead::Ok(DirectAgentsSnapshot { agents: Vec::new() });
    }
    let args_raw = match ps_args(&candidates.iter().map(|(pid, _, _)| *pid).collect::<Vec<_>>()) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => return FreshRead::Slow(Some(alive_pids)),
        Err(_) => return FreshRead::Ok(DirectAgentsSnapshot { agents: Vec::new() }),
    };
    let args = parse_ps_args(&args_raw);
    let mut found: Vec<(u32, &'static str, String)> = Vec::new();
    for (pid, candidate, project) in candidates {
        let Some(line) = args.get(&pid) else { continue };
        let agent = match candidate {
            "node" => node_carried_agent(line),
            name => (headless_confirmed(name, line) || (name == "kimi" && renamed_kimi_run(&rows, pid, line))).then_some(name),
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
    dedupe_respawns(&rows, &mut agents);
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
#[path = "direct_agents_tests.rs"]
mod tests;

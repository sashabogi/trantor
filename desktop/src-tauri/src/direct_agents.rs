//! Agents an orchestrator runs outside Trantor (#18107): a headless coding agent under an
//! orchestrator pane's process shows in that project's Workspace. One `ps` read serves every
//! project, at most every REFRESH, off the UI thread; a late answer keeps the last snapshot.
//! The command line is never read, returned or logged — the name decides, the pid only locates.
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

/// The headless coding agents an orchestrator may run directly, by executable name. Never the
/// machinery around them: trantor/scrooge themselves, MCP servers, code-mode hosts. The pane's
/// own foreground process (the orchestrator) is excluded by pid at the walk, not here.
pub(crate) fn agent_name(comm: &str) -> Option<&'static str> {
    let base = comm.trim().trim_start_matches('-').rsplit('/').next()?.trim();
    if base.is_empty() || matches!(base, "trantor" | "scrooge" | "herdr") {
        return None;
    }
    let low = base.to_ascii_lowercase();
    if low.contains("mcp") || low.contains("code-mode") || low.ends_with("-host") {
        return None;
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

/// An orchestrator pane's process tree: everything under `root_pid` is the pane's own work;
/// `foreground` holds the pane's own agent, which is never reported as a direct agent.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PaneRoot {
    pub(crate) project: String,
    pub(crate) root_pid: u32,
    pub(crate) foreground: Vec<u32>,
}

/// `herdr pane process-info` → the pane's tree root and foreground pids. None when herdr's
/// reply carries no shell pid: without a root there is nothing to walk, and guessing one could
/// attribute a stranger's agent to the project.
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

/// Every direct agent under the given panes, from one process snapshot. `folders` maps a pid to
/// its working folder (one batched lsof read); shells are walked through, the pane's foreground
/// process (the orchestrator itself) is skipped, a pid in `skip_subtrees` prunes that subtree (a
/// seat inside this tree stays a seat), and an agent two panes reach is claimed by the nearer root.
pub(crate) fn direct_agents_in_tree(
    rows: &[ProcRow],
    panes: &[PaneRoot],
    now_ms: u64,
    folders: &dyn Fn(u32) -> Option<String>,
    skip_subtrees: &std::collections::HashSet<u32>,
) -> Vec<DirectAgent> {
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
    let mut out: Vec<DirectAgent> = Vec::new();
    for (pid, (index, _)) in owner {
        let pane = &panes[index];
        if pane.foreground.contains(&pid) {
            continue;
        }
        let Some(row) = by_pid.get(&pid) else { continue };
        let Some(agent) = agent_name(&row.name) else { continue };
        out.push(DirectAgent {
            project: pane.project.clone(),
            agent: agent.to_string(),
            pid,
            folder: folders(pid).unwrap_or_default(),
            started_ms: row.elapsed_ms.and_then(|e| now_ms.checked_sub(e)),
        });
    }
    out.sort_by(|a, b| a.project.cmp(&b.project).then(a.agent.cmp(&b.agent)).then(a.pid.cmp(&b.pid)));
    out
}

// ── the directAgents policy ────────────────────────────────────────────────────────────────────

pub(crate) const LEVELS: &[&str] = &["block", "warn", "allow"];

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct DirectAgentsPolicy {
    pub(crate) default: String,
    pub(crate) projects: std::collections::BTreeMap<String, String>,
}

/// The `directAgents` key of autonomy.json. Missing or unreadable means block, so a fresh
/// install never lets an orchestrator's hand-run agent slip past unnoticed.
pub(crate) fn parse_policy(raw: Option<&str>) -> DirectAgentsPolicy {
    let mut policy = DirectAgentsPolicy {
        default: "block".to_string(),
        projects: std::collections::BTreeMap::new(),
    };
    let Some(raw) = raw else { return policy };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else { return policy };
    let Some(direct) = value.get("directAgents") else { return policy };
    if let Some(level) = direct.get("default").and_then(|v| v.as_str()) {
        if LEVELS.contains(&level) {
            policy.default = level.to_string();
        }
    }
    if let Some(projects) = direct.get("projects").and_then(|v| v.as_object()) {
        for (project, level) in projects {
            if let Some(level) = level.as_str() {
                if LEVELS.contains(&level) {
                    policy.projects.insert(project.clone(), level.to_string());
                }
            }
        }
    }
    policy
}

pub(crate) fn resolve_policy<'a>(policy: &'a DirectAgentsPolicy, project: &str) -> &'a str {
    policy.projects.get(project).map(String::as_str).unwrap_or(&policy.default)
}

fn autonomy_path() -> std::path::PathBuf {
    crate::local_sessions::desktop_bus_dir().join("autonomy.json")
}

fn read_policy_file() -> Option<String> {
    std::fs::read_to_string(autonomy_path()).ok()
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

/// The one process-tree read behind every project: ps once, one herdr process-info per
/// orchestrator pane, one lsof for the matched agents' folders, plus the policy file.
fn read_fresh() -> FreshRead {
    let rows_raw = std::fs::read_to_string(
        crate::local_sessions::desktop_bus_dir().join("crew-windows.txt"),
    ).unwrap_or_default();
    let (panes, seat_panes) = panes_from_rows(&rows_raw);
    if panes.is_empty() {
        // Nobody to walk: the policy still ships, and no ps read is spent.
        return FreshRead::Ok(compose_body(Vec::new(), parse_policy(read_policy_file().as_deref())));
    }
    let ps = match ps_tree() {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => return FreshRead::Slow,
        Err(_) => return FreshRead::Ok(compose_body(Vec::new(), parse_policy(read_policy_file().as_deref()))),
    };
    let rows = parse_ps_tree(&ps);
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default();
    let mut roots = Vec::new();
    for (project, pane) in &panes {
        match pane_process_info(pane) {
            Ok(raw) => {
                if let Some(root) = pane_root_from_process_info(project, &raw) {
                    roots.push(root);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::TimedOut => return FreshRead::Slow,
            Err(_) => {}
        }
    }
    // A seat or helper pane inside an orchestrator's tree stays a seat: prune its subtree. One
    // herdr read per seat pane, on the same cached beat as everything else here.
    let mut skip_subtrees: std::collections::HashSet<u32> = std::collections::HashSet::new();
    for pane in &seat_panes {
        match pane_process_info(pane) {
            Ok(raw) => {
                if let Some(root) = pane_root_from_process_info("", &raw) {
                    skip_subtrees.insert(root.root_pid);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::TimedOut => return FreshRead::Slow,
            Err(_) => {}
        }
    }
    // Match first with no folders, then fill them from one batched lsof: the tree is walked once.
    let mut found = direct_agents_in_tree(&rows, &roots, now_ms, &|_| None, &skip_subtrees);
    let folders: std::collections::HashMap<u32, String> = match agent_folders(&found) {
        Ok(raw) => crate::local_sessions::parse_lsof_pid_cwds(&raw).into_iter().collect(),
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => std::collections::HashMap::new(),
        Err(_) => std::collections::HashMap::new(),
    };
    for agent in &mut found {
        if let Some(folder) = folders.get(&agent.pid) {
            agent.folder = folder.clone();
        }
    }
    FreshRead::Ok(compose_body(found, parse_policy(read_policy_file().as_deref())))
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

fn pane_process_info(pane: &str) -> std::io::Result<String> {
    let out = identity_env::command("herdr")
        .args(["pane", "process-info", "--pane", pane])
        .env("PATH", terminal_path())
        .output_within(crate::bounded::HERDR)?;
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

fn compose_body(agents: Vec<DirectAgent>, policy: DirectAgentsPolicy) -> String {
    let projects: Vec<&str> = agents.iter().map(|a| a.project.as_str()).collect::<std::collections::BTreeSet<_>>().into_iter().collect();
    let policies: std::collections::BTreeMap<&str, &str> = projects
        .iter()
        .map(|p| (*p, resolve_policy(&policy, p)))
        .collect();
    serde_json::json!({ "agents": agents, "policies": policies }).to_string()
}

static SNAPSHOT: std::sync::OnceLock<std::sync::Mutex<Option<Snap>>> = std::sync::OnceLock::new();

fn snapshot() -> &'static std::sync::Mutex<Option<Snap>> {
    SNAPSHOT.get_or_init(|| std::sync::Mutex::new(None))
}

/// Every project's direct agents plus each one's resolved policy. Polled by the Workspaces;
/// one read serves all of them and a late answer keeps the last known snapshot.
#[tauri::command]
pub(crate) async fn direct_agents() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut cache = snapshot().lock().unwrap_or_else(|e| e.into_inner());
        snapshot_body(&mut cache, read_fresh)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The directAgents key, as written: {"default": "block", "projects": {...}}.
#[tauri::command]
pub(crate) fn direct_agents_policy_get() -> Result<String, String> {
    let policy = parse_policy(read_policy_file().as_deref());
    serde_json::to_string(&serde_json::json!({
        "default": policy.default,
        "projects": policy.projects,
    }))
    .map_err(|e| e.to_string())
}

/// Set the default (project None) or one project's directAgents level. The whole autonomy.json
/// is preserved except the directAgents key; a file that exists but is not JSON is refused, never
/// overwritten, because it holds the operator's other dials.
#[tauri::command]
pub(crate) fn direct_agents_policy_set(project: Option<String>, level: String) -> Result<String, String> {
    if !LEVELS.contains(&level.as_str()) {
        return Err(format!("level must be one of {}", LEVELS.join(", ")));
    }
    let path = autonomy_path();
    let raw = std::fs::read_to_string(&path).unwrap_or_default();
    let mut value: serde_json::Value = if raw.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(&raw)
            .map_err(|e| format!("{} exists but is not readable JSON ({e}); fix it by hand", path.display()))?
    };
    let direct = value
        .as_object_mut()
        .expect("a fresh JSON value is an object")
        .entry("directAgents")
        .or_insert_with(|| serde_json::json!({ "default": "block", "projects": {} }));
    if !direct.is_object() {
        *direct = serde_json::json!({ "default": "block", "projects": {} });
    }
    match project.as_deref().map(str::trim) {
        Some(p) if !p.is_empty() => {
            direct["projects"][p] = serde_json::Value::String(level);
        }
        _ => {
            direct["default"] = serde_json::Value::String(level);
        }
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&path, serde_json::to_string_pretty(&value).map_err(|e| e.to_string())? + "\n")
        .map_err(|e| format!("writing {}: {e}", path.display()))?;
    direct_agents_policy_get()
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

    #[test]
    fn the_real_case_finds_the_codex_under_the_orchestrator() {
        let rows = parse_ps_tree(REAL_CASE_PS);
        let agents = direct_agents_in_tree(&rows, &[demo_pane(REAL_CASE_INFO)], NOW, &|_| None, &no_skip());
        assert_eq!(agents.len(), 1);
        let a = &agents[0];
        assert_eq!(a.project, "demo");
        assert_eq!(a.agent, "codex");
        assert_eq!(a.pid, 104);
        assert_eq!(a.started_ms, Some(NOW - 23 * 60_000));
    }

    #[test]
    fn folders_come_from_the_batched_lsof_map() {
        let rows = parse_ps_tree(REAL_CASE_PS);
        let folders = |pid: u32| (pid == 104).then(|| "/home/op/3d/codex-yeva".to_string());
        let agents = direct_agents_in_tree(&rows, &[demo_pane(REAL_CASE_INFO)], NOW, &folders, &no_skip());
        assert_eq!(agents[0].folder, "/home/op/3d/codex-yeva");
    }

    #[test]
    fn the_orchestrator_itself_and_shells_are_never_reported() {
        let rows = parse_ps_tree(REAL_CASE_PS);
        let agents = direct_agents_in_tree(&rows, &[demo_pane(REAL_CASE_INFO)], NOW, &|_| None, &no_skip());
        assert!(!agents.iter().any(|a| a.pid == 100 || a.pid == 101), "shell and orchestrator out");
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
        // Without the prune the seat's claude would surface as a direct agent.
        let pruned = direct_agents_in_tree(&parse_ps_tree(ps), &[demo_pane(REAL_CASE_INFO)], NOW, &|_| None, &[102].into_iter().collect());
        assert!(pruned.is_empty(), "the seat subtree is pruned: {pruned:?}");
        let unpruned = direct_agents_in_tree(&parse_ps_tree(ps), &[demo_pane(REAL_CASE_INFO)], NOW, &|_| None, &no_skip());
        assert_eq!(unpruned.len(), 1, "the fixture shows a claude under the seat shell when not pruned");
    }

    #[test]
    fn mcp_servers_and_code_mode_helpers_are_not_agents() {
        let ps = "\
            100     90     30:00 zsh\n\
            101    100      2:00 claude\n\
            105    101     20:00 node\n\
            106    101     19:00 codex-mcp-server\n\
            107    101     18:00 codex-code-mode-host\n\
            108    101     17:00 trantor\n\
            109    101     16:00 scrooge\n";
        let agents = direct_agents_in_tree(&parse_ps_tree(ps), &[demo_pane(REAL_CASE_INFO)], NOW, &|_| None, &no_skip());
        assert!(agents.is_empty(), "no agent, mcp server, helper or trantor machinery: {agents:?}");
    }

    #[test]
    fn every_headless_form_is_found_and_qwen_code_is_qwen() {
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
        let agents = direct_agents_in_tree(&parse_ps_tree(ps), &[demo_pane(REAL_CASE_INFO)], NOW, &|_| None, &no_skip());
        let names: Vec<&str> = agents.iter().map(|a| a.agent.as_str()).collect();
        assert_eq!(names, ["claude", "dsh", "gemini", "kimi", "opencode", "qwen"]);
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
        let agents = direct_agents_in_tree(
            &parse_ps_tree(ps),
            &[demo_pane(REAL_CASE_INFO), pane_root_from_process_info("other", other).unwrap()],
            NOW,
            &|_| None,
            &no_skip(),
        );
        assert!(agents.is_empty(), "the agent is the other pane's foreground, excluded there and claimed there");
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
        let agents = direct_agents_in_tree(
            &parse_ps_tree(ps),
            &[demo_pane(REAL_CASE_INFO), pane_root_from_process_info("other", other).unwrap()],
            NOW,
            &|_| None,
            &no_skip(),
        );
        assert_eq!(agents.len(), 1, "one pid is one agent no matter how many panes see it");
        assert_eq!(agents[0].project, "other", "the nearer root claims it");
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
    fn policy_missing_unreadable_or_wrong_means_block() {
        for raw in [None, Some(""), Some("not json"), Some("{}"), Some(r#"{"directAgents":"no"}"#)] {
            let policy = parse_policy(raw);
            assert_eq!(policy.default, "block", "{raw:?}");
            assert!(policy.projects.is_empty());
        }
    }

    #[test]
    fn policy_reads_default_projects_and_ignores_bad_levels() {
        let raw = r#"{"directAgents":{"default":"warn","projects":{"demo":"allow","bogus":"yes","misc":"block"}}}"#;
        let policy = parse_policy(Some(raw));
        assert_eq!(policy.default, "warn");
        assert_eq!(policy.projects.get("demo"), Some(&"allow".to_string()));
        assert_eq!(policy.projects.get("misc"), Some(&"block".to_string()));
        assert!(!policy.projects.contains_key("bogus"));
        assert_eq!(resolve_policy(&policy, "demo"), "allow");
        assert_eq!(resolve_policy(&policy, "other"), "warn");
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

    #[test]
    fn policy_round_trips_through_the_file() {
        let _lock = crate::local_sessions::BUS_DIR_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let prior = std::env::var("AGENT_BUS_DIR").ok();
        let dir = std::env::temp_dir().join(format!("direct-agents-policy-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::env::set_var("AGENT_BUS_DIR", &dir);
        let result = std::panic::catch_unwind(|| {
            let got = direct_agents_policy_set(None, "warn".to_string()).unwrap();
            let got: serde_json::Value = serde_json::from_str(&got).unwrap();
            assert_eq!(got["default"], "warn");
            direct_agents_policy_set(Some("demo".to_string()), "allow".to_string()).unwrap();
            let got = direct_agents_policy_get().unwrap();
            let got: serde_json::Value = serde_json::from_str(&got).unwrap();
            assert_eq!(got["default"], "warn");
            assert_eq!(got["projects"]["demo"], "allow");
            assert_eq!(resolve_policy(&parse_policy(read_policy_file().as_deref()), "demo"), "allow");
            assert_eq!(resolve_policy(&parse_policy(read_policy_file().as_deref()), "other"), "warn");
            assert!(direct_agents_policy_set(Some("demo".into()), "sometimes".into()).is_err());
            // A pre-existing autonomy.json keeps its other keys.
            std::fs::write(dir.join("autonomy.json"), r#"{"version":1,"defaults":{"commit":true},"projects":{}}"#).unwrap();
            direct_agents_policy_set(None, "block".to_string()).unwrap();
            let kept: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("autonomy.json")).unwrap()).unwrap();
            assert_eq!(kept["defaults"]["commit"], true, "the dials survive a directAgents write");
            assert_eq!(kept["directAgents"]["default"], "block");
            // A corrupt file is refused, not clobbered.
            std::fs::write(dir.join("autonomy.json"), "{not json").unwrap();
            assert!(direct_agents_policy_set(None, "allow".to_string()).is_err());
            assert_eq!(std::fs::read_to_string(dir.join("autonomy.json")).unwrap(), "{not json");
        });
        match prior {
            Some(p) => std::env::set_var("AGENT_BUS_DIR", p),
            None => std::env::remove_var("AGENT_BUS_DIR"),
        }
        let _ = std::fs::remove_dir_all(&dir);
        if let Err(payload) = result { std::panic::resume_unwind(payload) }
    }
}

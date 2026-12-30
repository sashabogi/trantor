use crate::bounded::Bounded as _;
#[allow(unused_imports)]
use super::*;

/// Parse `lsof -Fn` field output (p<pid> / fcwd / n<path>) into cwd paths.
pub(crate) fn lsof_cwds(out: &str) -> Vec<String> {
    out.lines()
        .filter(|l| l.starts_with('n'))
        .map(|l| l[1..].to_string())
        .collect()
}

/// A cwd is a project when it sits DIRECTLY under the dev root (or IS a project dir): the project
/// is the first path component after the root, so a session deep in a monorepo still maps to it.
pub(crate) fn project_of_cwd(cwd: &str, root: &str) -> Option<String> {
    let rel = cwd.strip_prefix(root)?.trim_start_matches('/');
    let first = rel.split('/').next()?.trim();
    if first.is_empty() || first.starts_with('.') {
        return None;
    }
    // The directory name is a label once the checkout records its id (#6724): a session whose
    // directory was renamed still lights the project the list shows.
    Some(identity::project_id_of(&Path::new(root).join(first)).unwrap_or_else(|| first.to_string()))
}

/// A project a session is open for, plus herdr's lifecycle status when one was resolved from the
/// orch pane ("working" | "idle" | "blocked" | "done" | "unknown"). `None` means this project's
/// presence is process-truth only (no herdr pane answered) — the UI shows a plain open dot rather
/// than a status word.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct LocalSessionRow {
    pub(crate) project: String,
    pub(crate) status: Option<String>,
    /// Freshest transcript write for the project, epoch ms — the same mtime `trantor retire`'s
    /// idleMsFor stats (lib/retire-panes.mjs). #9813: ACTIVE NOW breaks rank ties by recency so
    /// a project worked on minutes ago does not drop below week-old ones the moment its turn
    /// ends. None when no transcript is on disk: no evidence, no claim.
    #[serde(rename = "lastTurnMs")]
    pub(crate) last_turn_ms: Option<u64>,
    /// Background sub-agents this session's CURRENT process could still be running (#10007):
    /// launched, no completion in the transcript, launch after the process started. `None` when
    /// there is no live pane, session id, process start, or manifest — no evidence, no claim.
    #[serde(rename = "inFlight")]
    pub(crate) in_flight: Option<u32>,
}

/// Every project with an orch row in `crew-windows.txt`, mapped to its pane id. Last row wins per
/// project (same rule as `orch_pane_from_rows`, which reads the SAME file for the one-project
/// case) — a project can only ever have one live orch pane at a time.
pub(crate) fn orch_projects_from_rows(raw: &str) -> Vec<(String, String)> {
    let mut map: BTreeMap<String, String> = BTreeMap::new();
    for l in raw.lines() {
        let f: Vec<&str> = l.split('\t').collect();
        if f.len() >= 4 && f[1] == "orch" && !f[3].trim().is_empty() {
            map.insert(f[0].to_string(), f[3].trim().to_string());
        }
    }
    map.into_iter().collect()
}

/// Pure merge, unit-tested: PROCESS-truth projects (no status) plus herdr-confirmed projects
/// (status is whatever herdr's `agent.get` answered). herdr's status wins when a project has
/// both, since it actually knows idle from mid-turn; a project process truth never saw at all
/// still counts as open on herdr's word alone — that's the #6163 fix.
pub(crate) fn merge_local_sessions(
    process_projects: Vec<String>,
    herdr_open: Vec<(String, String)>,
) -> Vec<LocalSessionRow> {
    let mut map: BTreeMap<String, Option<String>> = BTreeMap::new();
    for p in process_projects {
        map.entry(p).or_insert(None);
    }
    for (p, status) in herdr_open {
        map.insert(p, Some(status));
    }
    map.into_iter()
        .map(|(project, status)| LocalSessionRow { project, status, last_turn_ms: None, in_flight: None })
        .collect()
}

/// The freshest transcript write in a project's claude-projects dir, in epoch ms. Pure over the
/// directory: newest `.jsonl` mtime wins, and a missing dir or a dir with no transcripts yields
/// None — the same "no transcript = no evidence = null" rule idleMsFor applies to one file.
pub(crate) fn newest_transcript_mtime_ms(tdir: &Path) -> Option<u64> {
    let entries = std::fs::read_dir(tdir).ok()?;
    let mut newest: Option<std::time::SystemTime> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue; // a dir named *.jsonl is not a transcript
        }
        let Ok(mtime) = meta.modified() else { continue };
        if newest.map_or(true, |cur| mtime > cur) {
            newest = Some(mtime);
        }
    }
    newest.map(|t| {
        t.duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    })
}

/// `ps -o etime=` output → the process's age in ms (#10007 stale guard). macOS formats: `SS`,
/// `MM:SS`, `HH:MM:SS`, `DD-HH:MM:SS`. A mangled answer is no answer: None, and the caller claims
/// nothing rather than skipping the guard.
pub(crate) fn parse_ps_elapsed_ms(raw: &str) -> Option<u64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let (days, rest) = match s.split_once('-') {
        Some((d, r)) => (d.parse::<u64>().ok()?, r),
        None => (0, s),
    };
    let f: Vec<u64> = rest.split(':').map(|v| v.parse().ok()).collect::<Option<Vec<_>>>()?;
    let (sec, min, hr) = match f.as_slice() {
        [sec] => (*sec, 0, 0),
        [min, sec] => (*sec, *min, 0),
        [hr, min, sec] => (*sec, *min, *hr),
        _ => return None,
    };
    Some(((days * 24 + hr) * 3600 + min * 60 + sec) * 1000)
}

/// `counts.inFlight` out of `trantor agents <sid> --json` (#10007). None when the payload is not
/// the manifest shape — an unreadable answer is no answer, never zero.
pub(crate) fn in_flight_from_agents_json(raw: &str) -> Option<u32> {
    let v: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    v.get("counts")?
        .get("inFlight")?
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
}

/// herdr lifecycle words that already light the row as working — recounting background
/// sub-agents for one spends a node spawn to learn nothing the row doesn't already show
/// (#10048). herdr says "working"; "busy" is the same word in other muxers' vocabularies.
pub(crate) fn is_busy_status(status: Option<&str>) -> bool {
    matches!(status, Some("working") | Some("busy"))
}

/// One cached `trantor agents` answer (#10048): the manifest count observed while the session's
/// transcript was exactly this long, exactly this fresh, counted from exactly this bucketed
/// since. Any of those changing means the count can have changed.
#[derive(Debug, Clone, PartialEq, Eq)]
struct InFlightCacheEntry {
    sid: String,
    transcript_len: u64,
    transcript_mtime_ms: u64,
    since_ms: u64,
    in_flight: Option<u32>,
}

/// Process-wide, pane-keyed memo of the last `trantor agents` answer per pane (#10048). The poll
/// runs every 15s; without this, every poll pays a node spawn plus a 15-50MB transcript parse
/// per pane with sub-agents.
static IN_FLIGHT_CACHE: std::sync::Mutex<BTreeMap<String, InFlightCacheEntry>> =
    std::sync::Mutex::new(BTreeMap::new());

/// `since` is the pane process's start — a FIXED moment each poll re-derives with ~1s of
/// etime-rounding jitter, so an exact key would miss nearly every poll. Bucketing keeps one
/// process in one bucket; a real swap changes sid and the transcript stamp too, so the stale
/// guard can never ride a stale bucket across a session change.
const SINCE_BUCKET_MS: u64 = 600_000;

fn bucket_since(since_ms: u64) -> u64 {
    since_ms - since_ms % SINCE_BUCKET_MS
}

/// (len, mtime epoch ms) of one transcript file; a missing or unreadable file stamps (0, 0),
/// which is still a stable key — the count just recomputes whenever the file appears.
fn transcript_stamp(path: &Path) -> (u64, u64) {
    let Ok(meta) = std::fs::metadata(path) else {
        return (0, 0);
    };
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    (meta.len(), mtime)
}

/// Panes the poll no longer listed (pane closed, project gone) would keep their entries
/// forever; drop everything not in the live set so the map stays the size of the pane list.
pub(crate) fn evict_in_flight_cache(live_panes: &[String]) {
    IN_FLIGHT_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|pane, _| live_panes.iter().any(|p| p == pane));
}

/// Live background sub-agents for one herdr pane's session, or None when any link is missing.
/// The in-flight RULE lives once, in the trantor CLI (`trantor agents <sid> --json`); `--since`
/// anchors it on the pane's foreground process start. #10048: a working pane skips the count
/// entirely, and everyone else respawns only when sid, the transcript stamp, or the bucket moved.
pub(crate) fn pane_in_flight(
    project: &str,
    pane: &str,
    sid: &str,
    now_ms: u64,
    status: Option<&str>,
    process_info: &str,
) -> Option<u32> {
    if is_busy_status(status) {
        return None;
    }
    let tdir = project_dir(project).map(|d| transcript_dir_for_project_dir(&d))?;
    let pid = foreground_pid_from_process_info(process_info)?;
    let etime = shell_stdout("/bin/ps", &["-p", &pid.to_string(), "-o", "etime="]);
    pane_in_flight_with(
        &tdir,
        pane,
        sid,
        now_ms,
        status,
        process_info,
        &etime,
        &|sid, since| {
            trantor_cli::command()
                .args(["agents", sid, "--json", "--since", &since.to_string()])
                .output_within(crate::bounded::READ)
                .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
                .unwrap_or_default()
        },
    )
}

/// The seam `pane_in_flight` shells around, with every side effect injectable so tests can
/// count `trantor agents` spawns: process-info and etime arrive as captured strings and the
/// agents call arrives as `run_agents` (#10048 gate).
pub(crate) fn pane_in_flight_with(
    tdir: &Path,
    pane: &str,
    sid: &str,
    now_ms: u64,
    status: Option<&str>,
    process_info: &str,
    etime_raw: &str,
    run_agents: &dyn Fn(&str, u64) -> String,
) -> Option<u32> {
    if is_busy_status(status) {
        return None;
    }
    if !tdir.join(sid).join("subagents").is_dir() {
        return None;
    }
    // The pid's existence is the gate; the pane-in-flight math never needs the number itself.
    foreground_pid_from_process_info(process_info)?;
    let elapsed_ms = parse_ps_elapsed_ms(etime_raw)?;
    let since = bucket_since(now_ms.checked_sub(elapsed_ms)?);
    let (len, mtime) = transcript_stamp(&tdir.join(format!("{sid}.jsonl")));
    let mut cache = IN_FLIGHT_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(hit) = cache.get(pane) {
        if hit.sid == sid
            && hit.transcript_len == len
            && hit.transcript_mtime_ms == mtime
            && hit.since_ms == since
        {
            return hit.in_flight;
        }
    }
    let in_flight = in_flight_from_agents_json(&run_agents(sid, since));
    cache.insert(
        pane.to_string(),
        InFlightCacheEntry {
            sid: sid.to_string(),
            transcript_len: len,
            transcript_mtime_ms: mtime,
            since_ms: since,
            in_flight,
        },
    );
    in_flight
}

/// Projects with a live session: interactive `claude` windows and crew-runner seats on THIS
/// machine (process truth) plus any project whose orch pane herdr can still name an agent for.
#[tauri::command]
pub(crate) fn local_sessions() -> Vec<LocalSessionRow> {
    let root = crate::identity::dev_root().to_string_lossy().into_owned();
    let sh = |bin: &str, args: &[&str]| -> String {
        std::process::Command::new(bin)
            .args(args)
            .output_within(crate::bounded::READ)
            .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
            .unwrap_or_default()
    };
    let mut out: Vec<String> = Vec::new();

    // interactive claude windows
    let pids: Vec<String> = sh("/usr/bin/pgrep", &["-x", "claude"])
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    if !pids.is_empty() {
        let list = pids.join(",");
        for cwd in lsof_cwds(&sh(
            "/usr/sbin/lsof",
            &["-a", "-d", "cwd", "-p", &list, "-Fn"],
        )) {
            if let Some(p) = project_of_cwd(&cwd, &root) {
                out.push(p);
            }
        }
    }

    // crew seats: `node …/crew-runner.mjs <agent> <projectDir>`
    for (_, name) in parse_crew_runner_rows(&sh("/usr/bin/pgrep", &["-fl", "crew-runner.mjs"])) {
        if !name.starts_with('.') {
            out.push(name);
        }
    }

    out.sort();
    out.dedup();

    // herdr truth: a tracked orch pane counts only while process-info can read it; a restored
    // layout row whose agent.get still says idle is a ghost, not a running session. One agent.get
    // per readable pane carries status AND session id; the #10007 count rides it (cheap skips
    // first), memoized per pane on the transcript stamp and skipped entirely for working panes.
    let rows = std::fs::read_to_string(desktop_bus_dir().join("crew-windows.txt")).unwrap_or_default();
    let orch_rows =
        std::fs::read_to_string(desktop_bus_dir().join("orch-sessions.txt")).unwrap_or_default();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let mut herdr_open: Vec<(String, String)> = Vec::new();
    let mut live_panes: Vec<String> = Vec::new();
    let mut in_flight_of: BTreeMap<String, u32> = BTreeMap::new();
    for (project, pane) in orch_projects_from_rows(&rows) {
        if !herdr_pane_alive(&pane) { continue; }
        live_panes.push(pane.clone());
        let process_info = shell_stdout("herdr", &["pane", "process-info", "--pane", &pane]);
        if !pane_process_info_readable(&process_info) {
            continue;
        }
        let (status, sid) = herdr::agent_status_and_session(&pane);
        let sid = sid.or_else(|| orch_session_id_from_rows(&orch_rows, &project));
        if let (Some(sid), Some(status)) = (sid, status) {
            // herdr said working: the row is working either way, so the pane pays no
            // transcript-cache check and no `trantor agents` spawn (#10048).
            if let Some(n) = pane_in_flight(&project, &pane, &sid, now_ms, Some(&status), &process_info) {
                in_flight_of.insert(project.clone(), n);
            }
            herdr_open.push((project, status));
        }
    }
    evict_in_flight_cache(&live_panes);

    let mut rows = merge_local_sessions(out, herdr_open);
    for r in &mut rows {
        r.last_turn_ms = project_dir(&r.project)
            .as_deref()
            .map(transcript_dir_for_project_dir)
            .and_then(|tdir| newest_transcript_mtime_ms(&tdir));
        r.in_flight = in_flight_of.get(&r.project).copied();
    }
    rows
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TranscriptCandidate {
    pub(crate) session_id: String,
    pub(crate) active_ago_sec: u64,
    pub(crate) transcript: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct ProjectSessionRow {
    pub(crate) kind: String,
    pub(crate) pid: Option<u32>,
    #[serde(rename = "sessionId")]
    pub(crate) session_id: Option<String>,
    pub(crate) state: Option<String>,
    #[serde(rename = "activeAgoSec")]
    pub(crate) active_ago_sec: Option<u64>,
    pub(crate) transcript: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct ProjectSessionsPayload {
    pub(crate) sessions: Vec<ProjectSessionRow>,
}

pub(crate) fn orch_session_id_from_rows(raw: &str, project: &str) -> Option<String> {
    raw.lines()
        .filter_map(|line| {
            let mut it = line.split('\t');
            if it.next()?.trim() != project {
                return None;
            }
            let sid = it.next()?.trim();
            if sid.is_empty() {
                None
            } else {
                Some(sid.to_string())
            }
        })
        .next_back()
}

pub(crate) fn pane_state_from_agent_list(raw: &str, pane: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    for a in v
        .get("result")
        .and_then(|r| r.get("agents"))
        .and_then(|a| a.as_array())?
    {
        if a.get("pane_id").and_then(|p| p.as_str()) == Some(pane) {
            return Some(
                a.get("agent_status")
                    .and_then(|s| s.as_str())
                    .unwrap_or("unknown")
                    .to_string(),
            );
        }
    }
    None
}

pub(crate) fn parse_lsof_pid_cwds(raw: &str) -> Vec<(u32, String)> {
    let mut pid: Option<u32> = None;
    let mut out = Vec::new();
    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix('p') {
            pid = rest.trim().parse::<u32>().ok();
        } else if let (Some(rest), Some(current_pid)) = (line.strip_prefix('n'), pid) {
            out.push((current_pid, rest.to_string()));
        }
    }
    out
}

/// `pgrep -fl crew-runner.mjs` rows that are a runner: pid, then argv ending `…/crew-runner.mjs <agent> <dir>`.
/// #14239: a CLI whose prompt mentions the runner prints its argv over many lines; those are not seats.
pub(crate) fn parse_crew_runner_rows(raw: &str) -> Vec<(u32, String)> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        let [pid, .., script, _agent, dir] = fields.as_slice() else {
            continue;
        };
        let Ok(pid) = pid.parse::<u32>() else {
            continue;
        };
        if !script.ends_with("crew-runner.mjs") || !dir.starts_with('/') {
            continue;
        }
        if let Some(name) = std::path::Path::new(dir).file_name().and_then(|n| n.to_str()) {
            if !name.is_empty() {
                out.push((pid, name.to_string()));
            }
        }
    }
    out
}

pub(crate) fn parse_crew_runner_pids(raw: &str, project: &str) -> Vec<u32> {
    let mut out: Vec<u32> = parse_crew_runner_rows(raw)
        .into_iter()
        .filter_map(|(pid, name)| (name == project).then_some(pid))
        .collect();
    out.sort();
    out.dedup();
    out
}

pub(crate) fn transcript_dir_for_project_dir(dir: &Path) -> PathBuf {
    let slug: String = dir
        .to_string_lossy()
        .chars()
        .map(|c| if c == '/' || c == '.' { '-' } else { c })
        .collect();
    let home = std::env::var("HOME").unwrap_or_default();
    Path::new(&home).join(".claude/projects").join(slug)
}

pub(crate) fn recent_transcript_candidates(dir: &Path) -> Vec<TranscriptCandidate> {
    const RECENT: Duration = Duration::from_secs(60 * 60);
    let tdir = transcript_dir_for_project_dir(dir);
    let now = SystemTime::now();
    let Ok(entries) = std::fs::read_dir(&tdir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let Ok(mtime) = meta.modified() else { continue };
        let Ok(age) = now.duration_since(mtime) else {
            continue;
        };
        if age > RECENT {
            continue;
        }
        let Some(session_id) = path
            .file_stem()
            .and_then(|s| s.to_str())
            .map(|s| s.to_string())
        else {
            continue;
        };
        out.push(TranscriptCandidate {
            session_id,
            active_ago_sec: age.as_secs(),
            transcript: path.to_string_lossy().to_string(),
        });
    }
    out.sort_by(|a, b| a.active_ago_sec.cmp(&b.active_ago_sec));
    out
}

pub(crate) fn project_sessions_json(
    project: &str,
    crew_rows: &str,
    orch_rows: &str,
    agent_list: &str,
    pane_process_info: Option<&str>,
    terminal_pids: Vec<u32>,
    transcripts: Vec<TranscriptCandidate>,
    seat_pids: Vec<u32>,
) -> String {
    let pane = orch_pane_from_rows(crew_rows, project);
    let pane_pid = pane_process_info.and_then(foreground_pid_from_process_info);
    let mut sessions = Vec::new();

    if let Some(pane_id) = pane {
        sessions.push(ProjectSessionRow {
            kind: "pane".into(),
            pid: pane_pid,
            session_id: orch_session_id_from_rows(orch_rows, project),
            state: pane_state_from_agent_list(agent_list, &pane_id)
                .or_else(|| Some("unknown".into())),
            active_ago_sec: None,
            transcript: None,
        });
    }

    let mut terminal_pids: Vec<u32> = terminal_pids
        .into_iter()
        .filter(|pid| Some(*pid) != pane_pid)
        .collect();
    terminal_pids.sort();
    terminal_pids.dedup();
    if terminal_pids.is_empty() {
        // A recent JSONL proves a conversation exists on disk, not that a Terminal session is
        // running now. Visibility/takeover V1 is process truth first, so disk-only transcripts do
        // not become terminal rows.
    } else if transcripts.is_empty() {
        for pid in terminal_pids {
            sessions.push(ProjectSessionRow {
                kind: "terminal".into(),
                pid: Some(pid),
                session_id: None,
                state: None,
                active_ago_sec: None,
                transcript: None,
            });
        }
    } else {
        for (idx, c) in transcripts.into_iter().enumerate() {
            sessions.push(ProjectSessionRow {
                kind: "terminal".into(),
                pid: terminal_pids
                    .get(idx)
                    .copied()
                    .or_else(|| terminal_pids.first().copied()),
                session_id: Some(c.session_id),
                state: None,
                active_ago_sec: Some(c.active_ago_sec),
                transcript: Some(c.transcript),
            });
        }
    }

    for pid in seat_pids {
        sessions.push(ProjectSessionRow {
            kind: "seat".into(),
            pid: Some(pid),
            session_id: None,
            state: None,
            active_ago_sec: None,
            transcript: None,
        });
    }

    serde_json::to_string(&ProjectSessionsPayload { sessions })
        .unwrap_or_else(|_| "{\"sessions\":[]}".into())
}

pub(crate) fn shell_stdout(bin: &str, args: &[&str]) -> String {
    identity_env::command(bin)
        .args(args)
        .env("PATH", terminal_path())
        .output_within(crate::bounded::READ)
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default()
}

/// A pane row can outlive its terminal after a restore. `pane read` is the authoritative
/// liveness probe: a failed read means the pane cannot receive a Wake, even if agent.list says idle.
pub(crate) fn herdr_pane_alive(pane: &str) -> bool {
    herdr_pane_answers(pane).unwrap_or(false)
}

/// The same question, with a herdr that is too slow told apart from a dead pane.
pub(crate) fn herdr_pane_answers(pane: &str) -> std::io::Result<bool> {
    let gate = crate::pane_access::gate(pane);
    let _held = crate::lock_or_recover(&gate);
    if pane.trim().is_empty() || pane.contains('\0') { return Ok(false); }
    identity_env::command("herdr")
        .args(["pane", "read", pane, "--source", "recent-unwrapped"])
        .env("PATH", terminal_path())
        .output_within(crate::bounded::HERDR)
        .map(|out| out.status.success())
}

#[tauri::command]
pub(crate) fn project_sessions(project: String) -> String {
    let project = project.trim().to_string();
    if project.is_empty() || project.contains('/') || project.contains("..") {
        return "{\"sessions\":[]}".into();
    }

    let crew_rows =
        std::fs::read_to_string(desktop_bus_dir().join("crew-windows.txt")).unwrap_or_default();
    let orch_rows =
        std::fs::read_to_string(desktop_bus_dir().join("orch-sessions.txt")).unwrap_or_default();
    let pane = orch_pane_from_rows(&crew_rows, &project);
    let agent_list = pane
        .as_ref()
        .map(|_| shell_stdout("herdr", &["agent", "list"]))
        .unwrap_or_default();
    let pane_process_info = pane.as_ref().and_then(|pane_id| {
        let raw = shell_stdout("herdr", &["pane", "process-info", "--pane", pane_id]);
        if raw.trim().is_empty() {
            None
        } else {
            Some(raw)
        }
    });

    let dir = project_dir(&project);
    let (terminal_pids, transcripts) = if let Some(dir) = dir.as_ref() {
        let wanted = dir.to_string_lossy().to_string();
        let pids: Vec<String> = shell_stdout("/usr/bin/pgrep", &["-x", "claude"])
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect();
        let terminal_pids = if pids.is_empty() {
            Vec::new()
        } else {
            let list = pids.join(",");
            parse_lsof_pid_cwds(&shell_stdout(
                "/usr/sbin/lsof",
                &["-a", "-d", "cwd", "-p", &list, "-Fn"],
            ))
            .into_iter()
            .filter_map(|(pid, cwd)| if cwd == wanted { Some(pid) } else { None })
            .collect()
        };
        (terminal_pids, recent_transcript_candidates(dir))
    } else {
        (Vec::new(), Vec::new())
    };
    let seat_pids = parse_crew_runner_pids(
        &shell_stdout("/usr/bin/pgrep", &["-fl", "crew-runner.mjs"]),
        &project,
    );

    project_sessions_json(
        &project,
        &crew_rows,
        &orch_rows,
        &agent_list,
        pane_process_info.as_deref(),
        terminal_pids,
        transcripts,
        seat_pids,
    )
}

// ── herdr bridge ───────────────────────────────────────────────────────────────────────────────

pub(crate) fn desktop_bus_dir() -> PathBuf {
    std::env::var("AGENT_BUS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            let home = std::env::var("HOME").unwrap_or_default();
            PathBuf::from(home).join(".agent-bus")
        })
}

/// Serializes every test that repoints the process-wide `AGENT_BUS_DIR` env var: set_var/remove_var
/// mutate one environ block non-atomically. Hold it for the whole test body and restore the PRIOR
/// value, never a bare remove_var.
#[cfg(test)]
pub(crate) static BUS_DIR_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) fn find_herdr_binary() -> Option<PathBuf> {
    let home = std::env::var("HOME").unwrap_or_default();
    let local = PathBuf::from(&home).join(".local/bin/herdr");
    if local.is_file() {
        return Some(local);
    }
    for dir in terminal_path().split(':') {
        if dir.is_empty() {
            continue;
        }
        let p = Path::new(dir).join("herdr");
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct HerdrSeat {
    pub(crate) project: String,
    pub(crate) agent: String,
    pub(crate) surface: String,
    /// "herdr" for a crew seat, "orch" for the operator's own orchestrator pane. The pane strip
    /// needs the difference: an orchestrator is the person's session, not a worker to supervise.
    pub(crate) kind: String,
}

pub(crate) fn parse_herdr_seats(raw: &str) -> Vec<HerdrSeat> {
    let mut by_seat: BTreeMap<(String, String), HerdrSeat> = BTreeMap::new();
    for line in raw.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let fields: Vec<&str> = line.split('\t').collect();
        if fields.len() < 4 {
            continue;
        }
        let project = fields[0].trim();
        let kind = fields[1].trim();
        let agent = fields[2].trim();
        let surface = fields[3].trim();
        // `orch` rides the same file as the crew seats (crew.sh records both). Dropping it here is
        // what made `trantor open` land a live pane the app could never show.
        if (kind != "herdr" && kind != "orch" && kind != "helper")
            || project.is_empty()
            || agent.is_empty()
            || surface.is_empty()
        {
            continue;
        }
        // crew.sh writes the orchestrator's agent column as the literal `__orch__` placeholder;
        // nobody should have to read that in a tab.
        let agent = if kind == "orch" {
            "orchestrator"
        } else {
            agent
        };
        by_seat.insert(
            (project.to_string(), if kind == "helper" { format!("helper:{surface}") } else { agent.to_string() }),
            HerdrSeat {
                project: project.to_string(),
                agent: agent.to_string(),
                surface: surface.to_string(),
                kind: kind.to_string(),
            },
        );
    }
    by_seat.into_values().collect()
}

#[derive(Serialize)]
struct HerdrSeatState {
    #[serde(flatten)]
    seat: HerdrSeat,
    status: Option<String>,
    /// #15459: whether herdr reports an agent in this row's pane; None when herdr is unreachable.
    /// A stale row from an old local crew keeps a bare shell, which is no seat surface.
    live: Option<bool>,
    /// The working orchestrator only waits for an API that does not answer (#18736).
    #[serde(skip_serializing_if = "Option::is_none")]
    retry: Option<crate::api_retry::Retry>,
}

#[tauri::command]
pub(crate) async fn herdr_seats() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(read_herdr_seats)
        .await
        .map_err(|error| format!("herdr seats worker: {error}"))?
}

fn read_herdr_seats() -> Result<String, String> {
    #[cfg(target_os = "macos")]
    debug_assert!(objc2::MainThreadMarker::new().is_none());
    // One state file, one recorder: crew.sh records herdr seats into the SAME crew-windows.txt as
    // every other mux (kind column = "herdr"); a separate file was drift waiting to happen.
    let path = desktop_bus_dir().join("crew-windows.txt");
    let raw = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("could not read herdr seat map: {e}")),
    };
    let seats = parse_herdr_seats(&raw);
    // #14775: one agent.list per refresh, never an agent.get per row. Rows whose pane is a bare
    // shell now (every other project's orchestrator after a reboot) used to fail one call each.
    let statuses = if seats.is_empty() { None } else { herdr::agent_statuses() };
    let mut states = herdr_seat_states(seats, statuses.as_ref());
    for row in states.iter_mut().filter(|r| r.seat.kind == "orch" && r.status.as_deref() == Some("working")) {
        row.retry = crate::api_retry::orchestrator_retry(&row.seat.project, &row.seat.surface);
    }
    serde_json::to_string(&states).map_err(|e| e.to_string())
}

/// Pure half of herdr_seats. `statuses` is herdr's pane -> state map, None when herdr is unreachable.
fn herdr_seat_states(
    seats: Vec<HerdrSeat>,
    statuses: Option<&std::collections::HashMap<String, String>>,
) -> Vec<HerdrSeatState> {
    let status_of = |pane: &str| statuses.and_then(|m| m.get(pane).cloned());
    seats
        .into_iter()
        .filter_map(|seat| {
            // #14264: a helper has no hub peer, so its pane is its liveness: no status, no row.
            // #14365: the orchestrator never publishes a working status to the hub, so its pane's
            // status is read too (best effort: a pane with no agent still shows its row).
            let status = match seat.kind.as_str() {
                "helper" => Some(status_of(&seat.surface)?),
                "orch" => status_of(&seat.surface),
                _ => None,
            };
            let live = statuses.map(|m| m.contains_key(&seat.surface));
            Some(HerdrSeatState { seat, status, live, retry: None })
        })
        .collect()
}


/// Projects whose orchestrator PANE survived while the conversation inside did not (#5401): herdr
/// restores panes, not the claude processes in them. Queried at app LAUNCH only, never polled.
/// The pane handle doubles as the session id a dismissal is keyed on (#6476).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestorableSession {
    pub(crate) project: String,
    pub(crate) session_id: String,
}

#[tauri::command]
pub(crate) fn orch_restorables() -> Result<Vec<RestorableSession>, String> {
    let rows =
        std::fs::read_to_string(desktop_bus_dir().join("crew-windows.txt")).unwrap_or_default();
    let out = identity_env::command("herdr")
        .args(["agent", "list"])
        .env("PATH", terminal_path())
        .output_within(crate::bounded::HERDR)
        .map_err(|e| format!("herdr: {e}"))?;
    let v: serde_json::Value = serde_json::from_str(String::from_utf8_lossy(&out.stdout).trim())
        .unwrap_or(serde_json::Value::Null);
    let live: std::collections::HashSet<String> = v
        .get("result")
        .and_then(|r| r.get("agents"))
        .and_then(|a| a.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| {
                    x.get("pane_id")
                        .and_then(|p| p.as_str())
                        .map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(restorables_from(&rows, &live))
}

/// The pure half of orch_restorables: orch rows whose pane hosts no live agent. A ghost row
/// (pane gone entirely) is still restorable — `trantor open` heals it and resumes from the
/// transcript. Deduped per project (first row wins); row order preserved.
pub(crate) fn restorables_from(rows: &str, live_panes: &std::collections::HashSet<String>) -> Vec<RestorableSession> {
    let mut out: Vec<RestorableSession> = Vec::new();
    for line in rows.lines() {
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() == 4
            && f[1] == "orch"
            && !f[0].is_empty()
            && !live_panes.contains(f[3])
            && !out.iter().any(|r| r.project == f[0])
        {
            out.push(RestorableSession { project: f[0].to_string(), session_id: f[3].to_string() });
        }
    }
    out
}


#[cfg(test)]
mod session_tests {
    use super::*;

    fn seat(project: &str, kind: &str, surface: &str) -> HerdrSeat {
        HerdrSeat { project: project.into(), agent: "a".into(), surface: surface.into(), kind: kind.into() }
    }

    #[test]
    fn herdr_seat_states_read_one_status_map_for_every_row() {
        let map: std::collections::HashMap<String, String> =
            [("w2R:p2N".to_string(), "working".to_string()), ("w9:pH".to_string(), "idle".to_string())].into();
        let out = herdr_seat_states(
            vec![
                seat("trantor", "orch", "w2R:p2N"),
                seat("example-nested", "orch", "w2Q:pE"),
                seat("trantor", "herdr", "w2R:p2D"),
                seat("x", "helper", "w9:pH"),
                seat("x", "helper", "w9:pGone"),
            ],
            Some(&map),
        );
        let got: Vec<_> = out.iter().map(|s| (s.seat.surface.as_str(), s.status.as_deref())).collect();
        assert_eq!(
            got,
            vec![
                ("w2R:p2N", Some("working")),
                ("w2Q:pE", None),
                ("w2R:p2D", None),
                ("w9:pH", Some("idle")),
            ],
            "a live orchestrator keeps its state, a bare-shell orch row keeps its row, a dead helper drops"
        );
    }

    // #15459: an old local crew row whose pane lost its agent says so, so a remote seat is not
    // answered with that pane's bare shell.
    #[test]
    fn herdr_seat_states_mark_whether_the_pane_holds_an_agent() {
        let map: std::collections::HashMap<String, String> = [("w6:p1".to_string(), "working".to_string())].into();
        let out = herdr_seat_states(vec![seat("ibkr", "herdr", "w2V:pV"), seat("ibkr", "herdr", "w6:p1")], Some(&map));
        let got: Vec<_> = out.iter().map(|s| (s.seat.surface.as_str(), s.live)).collect();
        assert_eq!(got, vec![("w2V:pV", Some(false)), ("w6:p1", Some(true))]);
        let unknown = herdr_seat_states(vec![seat("ibkr", "herdr", "w2V:pV")], None);
        assert_eq!(unknown[0].live, None, "herdr unreachable is no answer, not a dead pane");
    }

    #[test]
    fn herdr_seat_states_without_herdr_keep_crew_and_orch_rows() {
        let out = herdr_seat_states(
            vec![seat("trantor", "orch", "w2R:p2N"), seat("trantor", "herdr", "w2R:p2D"), seat("x", "helper", "w9:pH")],
            None,
        );
        let got: Vec<_> = out.iter().map(|s| (s.seat.surface.as_str(), s.status.as_deref())).collect();
        assert_eq!(got, vec![("w2R:p2N", None), ("w2R:p2D", None)]);
    }

    // #14264: pane identity preserves helpers with duplicate labels and crew names.
    #[test]
    fn helper_rows_keep_each_pane_and_label() {
        let rows = "p\thelper\treview\tw1:p1\thelper\t\np\thelper\treview\tw1:p2\thelper\t\np\therdr\treview\tw1:p3\np\thelper\treview\tw1:p1\thelper\t";
        let seats = parse_herdr_seats(rows);
        assert_eq!(seats.len(), 3);
        let helpers: Vec<_> = seats.iter().filter(|s| s.kind == "helper").collect();
        assert_eq!(helpers.len(), 2);
        assert!(helpers.iter().all(|s| s.project == "p" && s.agent == "review"));
        assert_eq!(helpers[0].surface, "w1:p1");
        assert_eq!(helpers[1].surface, "w1:p2");
        assert!(parse_herdr_seats("p\thelper\t\tw1:p1\thelper").is_empty());
    }

    // #10007 — `ps -o etime=` speaks macOS's four shapes; anything else is no answer.
    #[test]
    fn ps_elapsed_parses_every_macos_shape_and_refuses_garbage() {
        assert_eq!(parse_ps_elapsed_ms("42"), Some(42_000));
        assert_eq!(parse_ps_elapsed_ms("05:30"), Some(330_000));
        assert_eq!(parse_ps_elapsed_ms("1:02:03"), Some(3_723_000));
        assert_eq!(parse_ps_elapsed_ms("2-03:04:05"), Some(((2 * 24 + 3) * 3600 + 4 * 60 + 5) * 1000));
        assert_eq!(parse_ps_elapsed_ms(""), None);
        assert_eq!(parse_ps_elapsed_ms("soon"), None);
        assert_eq!(parse_ps_elapsed_ms("1-2:x:3"), None);
    }

    // #10007 — the CLI's counts.inFlight is the number; a payload that is not the manifest shape
    // is no evidence, never zero.
    #[test]
    fn in_flight_reads_the_manifest_shape_and_refuses_other_payloads() {
        let shape = r#"{"sessionId":"s1","counts":{"total":2,"completed":1,"inFlight":1,"stale":0,"suspectFiles":0}}"#;
        assert_eq!(in_flight_from_agents_json(shape), Some(1));
        assert_eq!(in_flight_from_agents_json(r#"{"counts":{"inFlight":0}}"#), Some(0));
        assert_eq!(in_flight_from_agents_json("{}"), None);
        assert_eq!(in_flight_from_agents_json("not json"), None);
        assert_eq!(in_flight_from_agents_json(""), None);
    }

    #[test]
    fn lsof_field_output_yields_only_paths() {
        let out = "p31023\nfcwd\nn/Users/example/development/example-project-b\np33890\nfcwd\nn/Users/example/development/example-project-a\n";
        assert_eq!(
            lsof_cwds(out),
            vec![
                "/Users/example/development/example-project-b",
                "/Users/example/development/example-project-a"
            ]
        );
        assert!(lsof_cwds("").is_empty());
    }

    // a session deep inside a monorepo still belongs to its project, and a shell sitting AT the
    // dev root belongs to nothing
    #[test]
    fn cwd_maps_to_the_first_component_under_the_root() {
        let r = "/Users/example/development";
        assert_eq!(
            project_of_cwd("/Users/example/development/example-project-a", r),
            Some("example-project-a".into())
        );
        assert_eq!(
            project_of_cwd("/Users/example/development/example-project-j/apps/web", r),
            Some("example-project-j".into())
        );
        assert_eq!(project_of_cwd("/Users/example/development", r), None);
        assert_eq!(project_of_cwd("/Users/example/development/.hidden", r), None);
        assert_eq!(project_of_cwd("/Users/example/elsewhere/thing", r), None);
    }

    // #9813 — the freshest transcript write is the last-turn time, whatever its age: the scan
    // must NOT carry recent_transcript_candidates' one-hour window, or a week-idle project
    // would sort as "no evidence" against one worked on minutes ago.
    #[test]
    fn newest_transcript_mtime_picks_the_freshest_jsonl_at_any_age() {
        let dir = std::env::temp_dir().join(format!(
            "trantor-lastturn-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        // A base in 2023 keeps every stamp far in the past, so a real file's now-mtime can
        // never outrank the fixtures. Newest = largest epoch ms.
        const BASE: u64 = 1_700_000_000_000;
        let write_at = |name: &str, ms: u64| {
            let p = dir.join(name);
            let f = std::fs::File::create(&p).unwrap();
            let t = std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms);
            f.set_times(std::fs::FileTimes::new().set_modified(t)).unwrap();
        };
        // a five-day-old transcript, a two-hour-older one, the freshest winner — plus a .txt
        // that must never count, and a directory whose name happens to end in .jsonl
        write_at("old.jsonl", BASE);
        write_at("mid.jsonl", BASE + 2 * 3_600_000);
        write_at("fresh.jsonl", BASE + 5 * 86_400_000);
        std::fs::write(dir.join("notes.txt"), "not a transcript").unwrap();
        std::fs::create_dir_all(dir.join("dir.jsonl")).unwrap();
        assert_eq!(newest_transcript_mtime_ms(&dir), Some(BASE + 5 * 86_400_000));
        assert_eq!(newest_transcript_mtime_ms(&dir.join("missing")), None);

        let empty = dir.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        assert_eq!(newest_transcript_mtime_ms(&empty), None);

        std::fs::remove_dir_all(&dir).unwrap();
    }

    // ── #10048: the `trantor agents` spawn is memoized per pane on the transcript stamp ─────────

    const INFO: &str = r#"{"result":{"process_info":{"shell_pid":100,"foreground_process_group_id":200,"foreground_processes":[{"pid":200,"name":"claude","argv0":"/usr/local/bin/claude","cmdline":"claude"}]}}}"#;

    fn manifest(count: u32) -> String {
        format!(
            r#"{{"sessionId":"sess1","counts":{{"total":1,"completed":0,"inFlight":{count},"stale":0,"suspectFiles":0}}}}"#
        )
    }

    /// A transcript dir with session `sess1`: its subagents dir and a one-line transcript.
    fn in_flight_tdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "trantor-inflight-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(dir.join("sess1").join("subagents")).unwrap();
        std::fs::write(dir.join("sess1.jsonl"), "{\"line\":1}\n").unwrap();
        dir
    }

    /// Calls pane_in_flight_with with a counting runner whose answer flips to 0 after the first
    /// spawn, so a cache hit is provably served from the memo, not from a fresh identical spawn.
    struct CountingRunner {
        spawns: std::cell::Cell<usize>,
        last_since: std::cell::Cell<u64>,
    }

    impl CountingRunner {
        fn run(&self, _sid: &str, since: u64) -> String {
            self.spawns.set(self.spawns.get() + 1);
            self.last_since.set(since);
            if self.spawns.get() == 1 {
                manifest(2)
            } else {
                manifest(0)
            }
        }
    }

    fn call_in_flight(
        tdir: &Path,
        pane: &str,
        now_ms: u64,
        status: Option<&str>,
        runner: &CountingRunner,
    ) -> Option<u32> {
        pane_in_flight_with(tdir, pane, "sess1", now_ms, status, INFO, "42", &|sid, since| {
            runner.run(sid, since)
        })
    }

    #[test]
    fn unchanged_transcript_never_respawns_the_agents_call() {
        let _lock = BUS_DIR_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        evict_in_flight_cache(&[]);
        let tdir = in_flight_tdir("unchanged");
        let runner = CountingRunner {
            spawns: std::cell::Cell::new(0),
            last_since: std::cell::Cell::new(0),
        };

        // etime "42" against now 1_000_000 puts the process start at 958_000, bucketed to
        // 600_000 — the value handed to the CLI is the bucket, not the raw since.
        assert_eq!(call_in_flight(&tdir, "p-unchanged", 1_000_000, None, &runner), Some(2));
        assert_eq!(runner.spawns.get(), 1);
        assert_eq!(runner.last_since.get(), 600_000);

        // Same pane, same stamp: served from the memo even though the fresh answer differs.
        assert_eq!(call_in_flight(&tdir, "p-unchanged", 1_000_000, None, &runner), Some(2));
        assert_eq!(runner.spawns.get(), 1);

        std::fs::remove_dir_all(&tdir).unwrap();
    }

    #[test]
    fn changed_transcript_len_respawns_and_reads_the_new_count() {
        let _lock = BUS_DIR_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        evict_in_flight_cache(&[]);
        let tdir = in_flight_tdir("changed");
        let runner = CountingRunner {
            spawns: std::cell::Cell::new(0),
            last_since: std::cell::Cell::new(0),
        };
        assert_eq!(call_in_flight(&tdir, "p-changed", 1_000_000, None, &runner), Some(2));

        // The turn wrote more transcript: the memo can no longer speak for it.
        let mut transcript = std::fs::read(tdir.join("sess1.jsonl")).unwrap();
        transcript.extend_from_slice(b"{\"line\":2}\n");
        std::fs::write(tdir.join("sess1.jsonl"), &transcript).unwrap();

        assert_eq!(call_in_flight(&tdir, "p-changed", 1_000_000, None, &runner), Some(0));
        assert_eq!(runner.spawns.get(), 2);

        std::fs::remove_dir_all(&tdir).unwrap();
    }

    #[test]
    fn working_pane_never_spawns_and_bucket_roll_respawns() {
        let _lock = BUS_DIR_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        evict_in_flight_cache(&[]);
        let tdir = in_flight_tdir("working");
        let runner = CountingRunner {
            spawns: std::cell::Cell::new(0),
            last_since: std::cell::Cell::new(0),
        };

        // herdr already says working/busy: no spawn, no count — the row is working anyway.
        assert_eq!(call_in_flight(&tdir, "p-working", 1_000_000, Some("working"), &runner), None);
        assert_eq!(call_in_flight(&tdir, "p-working", 1_000_000, Some("busy"), &runner), None);
        assert_eq!(runner.spawns.get(), 0);

        // An idle pane in the same shape does spawn, so the guard above is what held.
        assert_eq!(call_in_flight(&tdir, "p-working", 1_000_000, Some("idle"), &runner), Some(2));
        assert_eq!(runner.spawns.get(), 1);

        // Poll jitter within the since bucket stays a cache hit…
        assert_eq!(call_in_flight(&tdir, "p-working", 1_001_500, Some("idle"), &runner), Some(2));
        assert_eq!(runner.spawns.get(), 1);
        // …while a since that lands in the NEXT bucket (a genuinely different guard) respawns.
        assert_eq!(call_in_flight(&tdir, "p-working", 1_600_000, Some("idle"), &runner), Some(0));
        assert_eq!(runner.spawns.get(), 2);

        std::fs::remove_dir_all(&tdir).unwrap();
    }

    #[test]
    fn cache_evicts_panes_the_poll_no_longer_lists() {
        let _lock = BUS_DIR_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        evict_in_flight_cache(&[]);
        let tdir = in_flight_tdir("evict");
        let runner = CountingRunner {
            spawns: std::cell::Cell::new(0),
            last_since: std::cell::Cell::new(0),
        };
        assert_eq!(call_in_flight(&tdir, "p-gone", 1_000_000, None, &runner), Some(2));
        assert_eq!(runner.spawns.get(), 1);

        // A poll that still lists the pane keeps the memo warm.
        evict_in_flight_cache(&["p-gone".into(), "p-other".into()]);
        assert_eq!(call_in_flight(&tdir, "p-gone", 1_000_000, None, &runner), Some(2));
        assert_eq!(runner.spawns.get(), 1);

        // The pane dropped off the poll: its entry dies with it, so the next call respawns.
        evict_in_flight_cache(&["p-other".into()]);
        assert_eq!(call_in_flight(&tdir, "p-gone", 1_000_000, None, &runner), Some(0));
        assert_eq!(runner.spawns.get(), 2);

        std::fs::remove_dir_all(&tdir).unwrap();
    }
}

use crate::bounded::Bounded as _;
#[allow(unused_imports)]
use super::*;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct SeatDiffFile {
    pub(crate) path: String,
    pub(crate) plus: Option<u64>,
    pub(crate) minus: Option<u64>,
    pub(crate) untracked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct SeatDiff {
    pub(crate) branch: String,
    pub(crate) base: String,
    pub(crate) files: Vec<SeatDiffFile>,
    pub(crate) patch: String,
    pub(crate) truncated: bool,
}

pub(crate) fn parse_numstat(raw: &str) -> Vec<SeatDiffFile> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let mut parts = line.splitn(3, '\t');
        let Some(plus) = parts.next() else { continue };
        let Some(minus) = parts.next() else { continue };
        let Some(path) = parts.next() else { continue };
        let path = path.trim();
        if path.is_empty() {
            continue;
        }
        out.push(SeatDiffFile {
            path: path.to_string(),
            plus: plus.parse::<u64>().ok(),
            minus: minus.parse::<u64>().ok(),
            untracked: false,
        });
    }
    out
}

pub(crate) fn parse_untracked_porcelain(raw: &str) -> Vec<SeatDiffFile> {
    raw.lines()
        .filter_map(|line| {
            let path = line.strip_prefix("?? ")?.trim();
            if path.is_empty() {
                return None;
            }
            Some(SeatDiffFile {
                path: path.to_string(),
                plus: None,
                minus: None,
                untracked: true,
            })
        })
        .collect()
}

/// #14268: a last "exit code N" line the Output tab's Git channel reads; the first line stays what callers already show.
fn with_exit_line(message: String, status: &std::process::ExitStatus) -> String {
    match status.code() {
        Some(code) => format!("{message}\nexit code {code}"),
        None => message,
    }
}

pub(crate) fn run_git_text(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output_within(crate::bounded::READ)
        .map_err(|e| format!("git could not start: {e}"))?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).to_string());
    }
    let err = String::from_utf8_lossy(if out.stderr.is_empty() {
        &out.stdout
    } else {
        &out.stderr
    })
    .trim()
    .to_string();
    Err(with_exit_line(
        if err.is_empty() {
            format!("git {} failed", args.join(" "))
        } else {
            format!("git {} failed: {err}", args.join(" "))
        },
        &out.status,
    ))
}

pub(crate) fn merge_base(dir: &Path) -> Result<String, String> {
    let branch = default_branch_at(dir)?.ok_or("could not find the repository's default branch")?;
    run_git_text(dir, &["merge-base", "HEAD", &branch.reference]).map(|base| base.trim().to_string())
}

pub(crate) fn cap_patch(bytes: &[u8]) -> (String, bool) {
    const PATCH_LIMIT: usize = 400_000;
    if bytes.len() <= PATCH_LIMIT {
        return (String::from_utf8_lossy(bytes).to_string(), false);
    }
    (
        String::from_utf8_lossy(&bytes[..PATCH_LIMIT]).to_string(),
        true,
    )
}

/// #14843: a remote seat whose bus row lost its machine label is read as local and lands here; say
/// which case it can be instead of a bare "does not exist".
fn missing_worktree(agent: &str) -> String {
    format!("{agent} has no worktree on this machine; if it runs on another machine, the bus has no machine label for it")
}

#[cfg(test)]
mod missing_worktree_tests {
    #[test]
    fn names_the_seat_and_the_remote_case() {
        let dir = std::env::temp_dir().join(format!("trantor-missing-wt-{}", std::process::id()));
        let err = super::seat_diff_from_bus_dir(&dir, "trantor", "kimi-9").unwrap_err();
        assert!(err.starts_with("kimi-9 has no worktree on this machine"), "{err}");
        assert!(err.contains("no machine label"), "{err}");
    }
}

pub(crate) fn seat_diff_from_bus_dir(bus: &Path, project: &str, agent: &str) -> Result<SeatDiff, String> {
    if project.trim().is_empty()
        || agent.trim().is_empty()
        || project.contains("..")
        || agent.contains("..")
        || project.contains('/')
        || agent.contains('/')
    {
        return Err("project or agent is invalid".into());
    }
    let worktree = bus.join("worktrees").join(project).join(agent);
    if !worktree.is_dir() {
        return Err(missing_worktree(agent));
    }
    let branch = run_git_text(&worktree, &["branch", "--show-current"])?
        .trim()
        .to_string();
    let base = merge_base(&worktree)?;

    let mut files = parse_numstat(&run_git_text(&worktree, &["diff", "--numstat", &base])?);
    let untracked =
        parse_untracked_porcelain(&run_git_text(&worktree, &["status", "--porcelain"])?);
    for f in untracked {
        if !files.iter().any(|existing| existing.path == f.path) {
            files.push(f);
        }
    }

    let patch_out = std::process::Command::new("git")
        .arg("-C")
        .arg(&worktree)
        .args(["diff", &base])
        .output_within(crate::bounded::READ)
        .map_err(|e| format!("git diff could not start: {e}"))?;
    if !patch_out.status.success() {
        let err = String::from_utf8_lossy(&patch_out.stderr)
            .trim()
            .to_string();
        return Err(if err.is_empty() {
            "git diff failed".into()
        } else {
            format!("git diff failed: {err}")
        });
    }
    let (patch, truncated) = cap_patch(&patch_out.stdout);
    Ok(SeatDiff {
        branch,
        base,
        files,
        patch,
        truncated,
    })
}

#[tauri::command]
pub(crate) fn seat_diff(project: String, agent: String) -> Result<String, String> {
    serde_json::to_string(&seat_diff_from_bus_dir(
        &desktop_bus_dir(),
        &project,
        &agent,
    )?)
    .map_err(|e| e.to_string())
}

// ── git panel (#5775) ──────────────────────────────────────────────────────────────────────────
// One read snapshot and three mutations (stage/unstage, commit, push) against the SEAT's worktree;
// git_scope.rs lets the snapshot, stage and commit act on the main checkout too (#13988 drill).
// Additive: seat_diff above stays frozen and shares no mutable state with it.

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct GitStatusEntry {
    pub(crate) path: String,
    /// porcelain v1 X: the index state. "?" means the file is untracked.
    pub(crate) x: String,
    /// porcelain v1 Y: the worktree state relative to the index.
    pub(crate) y: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct GitLogEntry {
    pub(crate) sha: String,
    pub(crate) author: String,
    /// author date, relative ("2 hours ago") — git's own rendering, shown as-is
    pub(crate) when: String,
    pub(crate) subject: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct GitPanel {
    /// False when this panel borrows main history for a seat on another machine.
    #[serde(rename = "localWorktree")]
    pub(crate) local_worktree: bool,
    pub(crate) branch: String,
    pub(crate) upstream: Option<String>,
    pub(crate) remote: Option<String>,
    /// commits ahead of the upstream — or, with no upstream, ahead of the merge base with the default branch
    /// (the seat's unlanded work). behind only exists against an upstream; without one the seat
    /// branched from the default branch and "behind" is a claim we have not measured.
    pub(crate) ahead: Option<u64>,
    pub(crate) behind: Option<u64>,
    /// raw `git status --porcelain=v1` rows; the frontend owns bucketing into
    /// staged/unstaged/untracked because that split is presentation, not git knowledge.
    pub(crate) status: Vec<GitStatusEntry>,
    /// +N/−N per changed path vs HEAD (numstat) — the SCM row's change-size chip (#5811).
    /// Untracked and binary paths are absent: git counts neither, and null beats a fake zero.
    pub(crate) counts: Vec<SeatDiffFile>,
    pub(crate) log: Vec<GitLogEntry>,
    /// #14697: the commits that reached this checkout since `since` — merges included, each with
    /// its first-parent files. Empty unless the sidebar sent a reference sha.
    pub(crate) landed: LandedLog,
}

/// One file a landed commit touched, by git's name-status letter with numstat counts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct LandedFile {
    pub(crate) path: String,
    pub(crate) status: String,
    pub(crate) plus: Option<u64>,
    pub(crate) minus: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct LandedCommit {
    pub(crate) sha: String,
    pub(crate) author: String,
    /// author date, relative — git's own rendering, shown as-is
    pub(crate) when: String,
    pub(crate) subject: String,
    /// a merge commit (more than one parent): its files are the first-parent diff, what the merge landed
    pub(crate) merge: bool,
    pub(crate) files: Vec<LandedFile>,
}

/// `stale`: the reference sha no longer resolves in this checkout, so the list is empty and the
/// caller re-marks its baseline rather than never seeing landings again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
pub(crate) struct LandedLog {
    pub(crate) commits: Vec<LandedCommit>,
    /// more than LANDED_LIMIT commits arrived; only the newest are listed
    pub(crate) truncated: bool,
    pub(crate) stale: bool,
}

/// The mainline commits one Landed group shows: enough to read what landed, never a history read.
pub(crate) const LANDED_LIMIT: usize = 30;

/// #15773: the trailer a seat stamps on every commit it makes (`Trantor-Seat: <persona>:<project>`),
/// so a seat's Landed group can tell its own work from the rest of main.
pub(crate) const SEAT_TRAILER: &str = "Trantor-Seat";

/// One landed record: the header, every parent, the commit's own seat trailers and its file rows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LandedRecord {
    pub(crate) entry: GitLogEntry,
    pub(crate) parents: Vec<String>,
    pub(crate) seats: Vec<String>,
    pub(crate) files: String,
}

impl LandedRecord {
    pub(crate) fn merge(&self) -> bool {
        self.parents.len() > 1
    }
}

/// `%(trailers:key=Trantor-Seat,valueonly,separator=,)`'s output as seat names.
pub(crate) fn parse_seat_trailers(raw: &str) -> Vec<String> {
    raw.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect()
}

/// One `\x1e`-separated `git log --name-status` record: the header fields plus this commit's own
/// file rows, kept as text so join_show_files can pair them with the numstat side. A sixth header
/// field carries the commit's seat trailers. No I/O.
pub(crate) fn parse_landed_records(raw: &str) -> Vec<LandedRecord> {
    let mut out = Vec::new();
    for record in raw.split('\x1e') {
        let mut lines = record.lines();
        let Some(header) = lines.next() else { continue };
        let fields: Vec<&str> = header.split('\x1f').collect();
        if fields.len() != 5 && fields.len() != 6 {
            continue;
        }
        // A blank line ends each record's file block; rows without the STATUS\tpath shape are skipped.
        let files = lines
            .filter(|l| !l.trim().is_empty())
            .filter_map(|l| l.split_once('\t'))
            .filter(|(status, path)| !status.trim().is_empty() && !path.trim().is_empty())
            .map(|(status, path)| format!("{status}\t{path}"))
            .collect::<Vec<String>>()
            .join("\n");
        out.push(LandedRecord {
            entry: GitLogEntry {
                sha: fields[0].to_string(),
                author: fields[1].to_string(),
                when: fields[2].to_string(),
                subject: fields[3].to_string(),
            },
            parents: fields[4].split_whitespace().map(str::to_string).collect(),
            seats: fields.get(5).map(|t| parse_seat_trailers(t)).unwrap_or_default(),
            files,
        });
    }
    out
}

/// #15773: in a seat's scope, Landed keeps only that seat's commits: one carrying its trailer, or a
/// merge whose merged parent does (`merged` maps a full parent sha to that parent's trailers).
/// Untagged commits are nobody's; they never stand in for a seat's work.
pub(crate) fn seat_records(records: Vec<LandedRecord>, seat: &str, merged: &[(String, Vec<String>)]) -> Vec<LandedRecord> {
    let carries = |seats: &[String]| seats.iter().any(|s| s == seat);
    records
        .into_iter()
        .filter(|r| {
            carries(&r.seats)
                || r.parents.iter().skip(1).any(|p| merged.iter().any(|(sha, seats)| sha == p && carries(seats)))
        })
        .collect()
}

/// The `--numstat` twin: each record's sha with this commit's own numstat rows, joined as text.
pub(crate) fn parse_landed_numstat(raw: &str) -> Vec<(String, String)> {
    raw.split('\x1e')
        .filter_map(|record| {
            let mut lines = record.lines();
            let sha = lines.next()?.trim();
            if sha.is_empty() {
                return None;
            }
            let numstat = lines.filter(|l| !l.trim().is_empty()).collect::<Vec<&str>>().join("\n");
            Some((sha.to_string(), numstat))
        })
        .collect()
}

/// The commits that reached this checkout since `since`, mainline only (`--first-parent`), each
/// merge's files being what the merge landed (first-parent diff). A `since` that no longer
/// resolves is a stale marker, not an error: empty list, stale flag, the caller re-marks.
/// `seat` (`<persona>:<project>`) narrows the list to that seat's own commits (#15773).
pub(crate) async fn landed_since(dir: &Path, since: &str, seat: Option<&str>) -> LandedLog {
    if !valid_commit_id(since) {
        return LandedLog { stale: true, ..LandedLog::default() };
    }
    let resolves = run_git_text_io(dir, &["rev-parse", "--verify", "--quiet", &format!("{since}^{{commit}}")]).await;
    if resolves.map(|r| r.trim().is_empty()).unwrap_or(true) {
        return LandedLog { stale: true, ..LandedLog::default() };
    }
    let range = format!("{since}..HEAD");
    let log_args = |what: &str, format: &str| -> Vec<String> {
        [
            "log".to_string(),
            format!("--max-count={}", LANDED_LIMIT),
            "--first-parent".to_string(),
            "--diff-merges=first-parent".to_string(),
            "--no-renames".to_string(),
            format!("--pretty=format:{format}"),
            what.to_string(),
            range.clone(),
        ]
        .to_vec()
    };
    let run_log = async |what: &str, format: &str| {
        let args = log_args(what, format);
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        run_git_text_io(dir, &refs).await
    };
    let trailers = format!("%(trailers:key={SEAT_TRAILER},valueonly,separator=%x2C)");
    let Ok(name_status) = run_log("--name-status", &format!("\u{1e}%h\u{1f}%an\u{1f}%ar\u{1f}%s\u{1f}%P\u{1f}{trailers}")).await else {
        return LandedLog::default();
    };
    if name_status.trim().is_empty() {
        return LandedLog::default();
    }
    let numstat = run_log("--numstat", "\u{1e}%h").await.unwrap_or_default();
    let counts = parse_landed_numstat(&numstat);
    let mut records = parse_landed_records(&name_status);
    if let Some(seat) = seat {
        let merged_parents: Vec<String> = records.iter().flat_map(|r| r.parents.iter().skip(1).cloned()).collect();
        let merged = merged_trailers(dir, &merged_parents, &trailers).await;
        records = seat_records(records, seat, &merged);
    }
    let commits = records
        .into_iter()
        .map(|r| {
            let merge = r.merge();
            let LandedRecord { entry, files, .. } = r;
            let joined = join_show_files(&files, counts.iter().find(|(sha, _)| *sha == entry.sha).map(|(_, n)| n.as_str()).unwrap_or(""));
            LandedCommit {
                files: joined
                    .into_iter()
                    .map(|f| LandedFile { path: f.path, status: f.status, plus: f.plus, minus: f.minus })
                    .collect(),
                sha: entry.sha,
                author: entry.author,
                when: entry.when,
                subject: entry.subject,
                merge,
            }
        })
        .collect::<Vec<LandedCommit>>();
    let truncated = commits.len() >= LANDED_LIMIT
        && run_git_text_io(dir, &["rev-list", "--count", "--first-parent", &range])
            .await
            .ok()
            .and_then(|n| n.trim().parse::<usize>().ok())
            .is_some_and(|n| n > LANDED_LIMIT);
    LandedLog { commits, truncated, stale: false }
}

/// Each merged parent's seat trailers, read in one `git show`; a failed read attributes nothing.
async fn merged_trailers(dir: &Path, parents: &[String], trailers: &str) -> Vec<(String, Vec<String>)> {
    if parents.is_empty() {
        return Vec::new();
    }
    let format = format!("--format=\u{1e}%H\u{1f}{trailers}");
    let mut args = vec!["show", "-s", "--no-patch", format.as_str()];
    args.extend(parents.iter().map(String::as_str));
    let raw = run_git_text_io(dir, &args).await.unwrap_or_default();
    raw.split('\x1e')
        .filter_map(|record| {
            let (sha, seats) = record.trim().split_once('\x1f')?;
            Some((sha.to_string(), parse_seat_trailers(seats)))
        })
        .collect()
}

/// The seat's worktree, validated. The same guards seat_diff applies — project and agent name a
/// path under the bus dir, so ".." or "/" in either is path traversal, not a name.
pub(crate) fn seat_worktree(bus: &Path, project: &str, agent: &str) -> Result<std::path::PathBuf, String> {
    if project.trim().is_empty()
        || agent.trim().is_empty()
        || project.contains("..")
        || agent.contains("..")
        || project.contains('/')
        || agent.contains('/')
    {
        return Err("project or agent is invalid".into());
    }
    let worktree = bus.join("worktrees").join(project).join(agent);
    if !worktree.is_dir() {
        return Err(missing_worktree(agent));
    }
    Ok(worktree)
}

/// A mutating git command, run for real, off the caller's thread. Failure text is git's own —
/// the panel surfaces it verbatim, because "error: Your branch has no upstream" beats any
/// paraphrase we could write.
pub(crate) async fn git_run(dir: &Path, args: &[&str]) -> Result<(), String> {
    let out = tokio::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .await
        .map_err(|e| format!("git could not start: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let err = String::from_utf8_lossy(if out.stderr.is_empty() {
        &out.stdout
    } else {
        &out.stderr
    })
    .trim()
    .to_string();
    Err(with_exit_line(
        if err.is_empty() {
            format!("git {} failed", args.join(" "))
        } else {
            format!("git {} failed: {err}", args.join(" "))
        },
        &out.status,
    ))
}

/// The async twin of run_git_text — same failure text, but the subprocess wait happens on the
/// async runtime instead of the caller. run_git_text stays sync because the frozen seat_diff
/// path uses it; nothing here touches that path.
pub(crate) async fn run_git_text_io(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = tokio::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .await
        .map_err(|e| format!("git could not start: {e}"))?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).to_string());
    }
    let err = String::from_utf8_lossy(if out.stderr.is_empty() {
        &out.stdout
    } else {
        &out.stderr
    })
    .trim()
    .to_string();
    Err(with_exit_line(
        if err.is_empty() {
            format!("git {} failed", args.join(" "))
        } else {
            format!("git {} failed: {err}", args.join(" "))
        },
        &out.status,
    ))
}

pub(crate) const MERGE_BASE_BRANCHES: [&str; 4] = ["main", "master", "origin/main", "origin/master"];

/// The async comparison uses the same default branch as seat_diff and the branch picker.
pub(crate) async fn merge_base_async(dir: &Path) -> Result<String, String> {
    let branch = default_branch_async(dir).await?.ok_or("could not find the repository's default branch")?;
    run_git_text_io(dir, &["merge-base", "HEAD", &branch.reference]).await.map(|base| base.trim().to_string())
}

/// Mutating the git state of a worktree an agent is actively working in loses one of the two
/// edits with no undo — the exact hazard file_write_plain already guards, for the same reason. The
/// panel is for landed or paused work; while the seat is mid-turn, every mutation is refused.
pub(crate) async fn git_mutation_guard(agent: &str) -> Result<(), String> {
    // seat_state shells out to herdr synchronously; park that wait on a blocking thread so the
    // async runtime stays free for everything else the app is doing.
    let agent = agent.to_string();
    let for_check = agent.clone();
    let state = tauri::async_runtime::spawn_blocking(move || seat_state(for_check))
        .await
        .map_err(|e| format!("seat state check failed: {e}"))??;
    if state == "working" {
        return Err(format!(
            "{agent} is working in this worktree right now — retry once the seat lands"
        ));
    }
    Ok(())
}

/// Pure porcelain v1 parser, `-z` flavour: NUL-separated "XY PATH" records. With `-z` git emits
/// paths raw, so odd bytes never corrupt a split; a rename carries its origin as a second field, skipped.
pub(crate) fn parse_porcelain_v1(raw: &str) -> Vec<GitStatusEntry> {
    let mut entries = Vec::new();
    let mut records = raw.split('\0');
    while let Some(rec) = records.next() {
        if rec.len() < 4 {
            continue;
        }
        let x = rec[..1].to_string();
        let y = rec[1..2].to_string();
        let path = rec[3..].to_string();
        // Rename (R) and copy (C): the origin path is the next field, consumed here so it is not
        // misread as a record of its own.
        if x == "R" || x == "C" {
            records.next();
        }
        entries.push(GitStatusEntry { path, x, y });
    }
    entries
}

/// Pure parser for `git log --pretty=format:%h%x1f%an%x1f%ar%x1f%s`. Unit separators, not spaces
/// or pipes: a commit subject can contain either of those, and a split on the wrong byte
/// corrupts exactly the rows the operator is trying to read. Rows without all four fields are
/// skipped. No I/O — cargo-tested below.
pub(crate) fn parse_log_pretty(raw: &str) -> Vec<GitLogEntry> {
    let mut log = Vec::new();
    for line in raw.lines() {
        let parts: Vec<&str> = line.split('\x1f').collect();
        if parts.len() == 4 {
            log.push(GitLogEntry {
                sha: parts[0].to_string(),
                author: parts[1].to_string(),
                when: parts[2].to_string(),
                subject: parts[3].to_string(),
            });
        }
    }
    log
}

/// Pure parser for `git rev-list --left-right --count <upstream>...HEAD`, which answers
/// "behind<TAB>ahead". Anything unreadable becomes null — the panel renders an unknown as
/// unknown, never as zero. No I/O — cargo-tested below.
pub(crate) fn parse_left_right(raw: &str) -> (Option<u64>, Option<u64>) {
    let mut it = raw.split('\t');
    (
        it.next().and_then(|s| s.trim().parse().ok()),
        it.next().and_then(|s| s.trim().parse().ok()),
    )
}

/// Where a branch stands relative to its upstream, with no-upstream as an explicit STATE:
/// `has_upstream` selects what `ahead` describes (the remote, else the merge base with the default branch).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct UpstreamStatus {
    pub(crate) has_upstream: bool,
    pub(crate) ahead: Option<u64>,
    pub(crate) behind: Option<u64>,
}

/// The narrow "no upstream" matcher. `rev-parse @{u}` is THE honest upstream probe and fails
/// exactly when none is set; that failure is a state, not a fault, so it is the ONLY error class
/// swallowed. Broad phrases like "no such branch" are deliberately NOT matched — those are real
/// failures the panel should surface rather than misread as "no upstream".
pub(crate) fn is_no_upstream_error(err: &str) -> bool {
    err.contains("no upstream configured for branch")
        || err.contains("HEAD does not point to a branch")
}

/// The upstream answer in one place, normalized to a state object. No upstream → `has_upstream:
/// false` with ahead measured against the merge base with the default branch; any other git failure surfaces.
pub(crate) async fn upstream_state(worktree: &Path) -> Result<(Option<String>, UpstreamStatus), String> {
    let out = tokio::process::Command::new("git")
        .arg("-C")
        .arg(worktree)
        .args(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
        .output()
        .await
        .map_err(|e| format!("git could not start: {e}"))?;
    if out.status.success() {
        let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !name.is_empty() {
            // "behind<TAB>ahead" — left is the upstream-only count, right is HEAD-only.
            let counts = run_git_text_io(
                worktree,
                &["rev-list", "--left-right", "--count", &format!("{name}...HEAD")],
            )
            .await?;
            let (behind, ahead) = parse_left_right(&counts);
            return Ok((
                Some(name),
                UpstreamStatus { has_upstream: true, ahead, behind },
            ));
        }
        return Ok((None, UpstreamStatus { has_upstream: false, ahead: None, behind: None }));
    }
    let err = String::from_utf8_lossy(&out.stderr).to_string();
    if !is_no_upstream_error(&err) {
        return Err(format!("git rev-parse @{{u}} failed: {}", err.trim()));
    }
    let ahead = match merge_base_async(worktree).await {
        Ok(base) => run_git_text_io(worktree, &["rev-list", "--count", &format!("{base}..HEAD")])
            .await?
            .trim()
            .parse()
            .ok(),
        // No upstream AND no default branch to measure against: say nothing rather than guess.
        Err(_) => None,
    };
    Ok((None, UpstreamStatus { has_upstream: false, ahead, behind: None }))
}

/// git's well-known empty tree: what an unborn branch's staged files are compared against.
pub(crate) const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// False on an unborn branch (a repo with no commits yet). Any other reason HEAD is unreadable
/// still counts as "has commits", so the normal path runs and surfaces the real error.
pub(crate) async fn has_commits(worktree: &Path) -> bool {
    let out = tokio::process::Command::new("git")
        .arg("-C")
        .arg(worktree)
        .args(["rev-parse", "--verify", "--quiet", "HEAD"])
        .output()
        .await;
    match out {
        Ok(o) if o.status.success() => true,
        // --verify --quiet exits 1 with no stderr exactly when HEAD names no commit
        Ok(o) => !(o.status.code() == Some(1) && o.stderr.is_empty() && is_repo(worktree)),
        Err(_) => true,
    }
}

fn is_repo(worktree: &Path) -> bool {
    std::process::Command::new("git")
        .arg("-C")
        .arg(worktree)
        .args(["rev-parse", "--git-dir"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// The panel snapshot for one checkout (a seat worktree or, #13988 drill, the main checkout).
/// `since` names the reference the #14697 Landed group reads from: the sha the operator last
/// looked at, so commits that landed since show with their first-parent files.
pub(crate) async fn git_panel_at(worktree: &Path, limit: u32, since: Option<&str>) -> Result<GitPanel, String> {
    git_panel_scoped(worktree, limit, since, None).await
}

/// `seat` names the seat whose worktree this is (`<persona>:<project>`): its Landed group lists only
/// the commits that seat made, because a seat branch aligned to main carries main's whole log (#15773).
pub(crate) async fn git_panel_scoped(worktree: &Path, limit: u32, since: Option<&str>, seat: Option<&str>) -> Result<GitPanel, String> {
    let branch = run_git_text_io(worktree, &["branch", "--show-current"])
        .await?
        .trim()
        .to_string();

    // A fresh `git init` has no commits: its branch is unborn, so @{u}, `diff HEAD` and `log` all
    // fail. That is a normal new project, not a fault: no upstream, changes against the empty tree, no log.
    if !has_commits(worktree).await {
        let status = parse_porcelain_v1(
            &run_git_text_io(worktree, &["status", "--porcelain=v1", "-z"]).await?,
        );
        let counts = parse_numstat(
            &run_git_text_io(worktree, &["diff", "--numstat", "--cached", EMPTY_TREE]).await?,
        );
        return Ok(GitPanel {
            local_worktree: true,
            branch,
            upstream: None,
            remote: sync_remote(worktree).await?,
            ahead: None,
            behind: None,
            status,
            counts,
            log: Vec::new(),
            landed: LandedLog::default(),
        });
    }

    let (upstream, upstream_status) = upstream_state(worktree).await?;

    let status =
        parse_porcelain_v1(&run_git_text_io(worktree, &["status", "--porcelain=v1", "-z"]).await?);
    let counts = parse_numstat(&run_git_text_io(worktree, &["diff", "--numstat", "HEAD"]).await?);
    let log = parse_log_pretty(
        &run_git_text_io(
            worktree,
            &[
                "log",
                &format!("--max-count={limit}"),
                "--pretty=format:%h%x1f%an%x1f%ar%x1f%s",
            ],
        )
        .await?,
    );
    let landed = match since.map(str::trim).filter(|s| !s.is_empty()) {
        Some(since) => landed_since(worktree, since, seat).await,
        None => LandedLog::default(),
    };

    Ok(GitPanel {
        local_worktree: true,
        branch,
        upstream,
        remote: sync_remote(worktree).await?,
        ahead: upstream_status.ahead,
        behind: upstream_status.behind,
        status,
        counts,
        log,
        landed,
    })
}

/// Only the panel read may fall back to main for a seat absent on this machine.
/// All file and mutation commands retain the ordinary worktree-only resolver.
fn panel_dir_in(dev_root: &Path, bus: &Path, project: &str, scope: &GitScope) -> Result<(std::path::PathBuf, bool), String> {
    match scope_dir_in(dev_root, bus, project, scope) {
        Ok(dir) => Ok((dir, false)),
        Err(error) => match scope {
            GitScope::Seat(agent) if error == missing_worktree(agent) => {
                Ok((project_checkout_in(dev_root, project)?, true))
            }
            _ => Err(error),
        },
    }
}

async fn remote_seat_panel(dir: &Path, limit: u32, since: Option<&str>, seat: &str) -> Result<GitPanel, String> {
    let mut panel = git_panel_scoped(dir, limit, since, Some(seat)).await?;
    // Main supplies only history. Its dirty files and upstream are not the remote seat's work.
    panel.local_worktree = false;
    panel.branch = String::new();
    panel.upstream = None;
    panel.remote = None;
    panel.ahead = None;
    panel.behind = None;
    panel.status.clear();
    panel.counts.clear();
    Ok(panel)
}

/// `scope` "project" reads the main checkout (no agent); absent or "seat" reads `agent`'s worktree.
#[tauri::command]
pub(crate) async fn git_panel(
    project: String,
    agent: Option<String>,
    scope: Option<String>,
    limit: Option<u32>,
    since: Option<String>,
) -> Result<String, String> {
    let scope = parse_scope(agent.as_deref(), scope.as_deref())?;
    let (dir, remote) = panel_dir_in(&identity::dev_root(), &desktop_bus_dir(), &project, &scope)?;
    let seat = match &scope {
        GitScope::Seat(agent) => Some(format!("{agent}:{project}")),
        _ => None,
    };
    let panel = if remote {
        remote_seat_panel(&dir, log_limit(limit), since.as_deref(), seat.as_deref().ok_or("remote panel requires a seat")?).await?
    } else {
        git_panel_scoped(&dir, log_limit(limit), since.as_deref(), seat.as_deref()).await?
    };
    serde_json::to_string(&panel)
        .map_err(|e| e.to_string())
}

/// Prove `rel` stays inside `root`, symlinks and all: the shared path guard every git/fs handler
/// passes through. Canonicalize, then require a descendant of the canonical root; a missing final
/// component is checked by its nearest existing ancestor so unstage works on a deleted file.
pub(crate) fn resolve_within(root: &Path, rel: &str) -> Result<(), String> {
    if rel.is_empty() || rel.contains('\0') || Path::new(rel).is_absolute() {
        return Err(format!("path is invalid: {rel}"));
    }
    // A ".." component, anywhere, is traversal — reject it before any resolution: a path whose
    // final component does not exist yet would otherwise walk its ancestors back inside root and
    // read as contained when it is not.
    if rel.split('/').any(|c| c == "..") {
        return Err(format!("path is invalid: {rel}"));
    }
    let root = std::fs::canonicalize(root).map_err(|e| format!("cannot resolve worktree: {e}"))?;
    let full = root.join(rel);
    let mut probe = full.as_path();
    let resolved = loop {
        match std::fs::canonicalize(probe) {
            Ok(p) => break p,
            Err(_) => match probe.parent() {
                Some(parent) => probe = parent,
                None => return Err(format!("path escapes the worktree: {rel}")),
            },
        }
    };
    if !resolved.starts_with(&root) {
        return Err(format!("path escapes the worktree: {rel}"));
    }
    Ok(())
}

/// Relative paths only, each proven to stay inside `root` via `resolve_within`. Git accepts
/// absolute paths and pathspecs with "..", and the panel's inputs come from a UI listing, so
/// anything odd is a bug to name, not to honor.
pub(crate) fn clean_git_paths(root: &Path, paths: &[String]) -> Result<Vec<String>, String> {
    if paths.is_empty() {
        return Err("no paths given".into());
    }
    paths
        .iter()
        .map(|p| {
            let p = p.trim();
            resolve_within(root, p)?;
            Ok(p.to_string())
        })
        .collect()
}

#[tauri::command]
pub(crate) async fn git_stage(
    project: String,
    agent: Option<String>,
    scope: Option<String>,
    paths: Vec<String>,
    unstage: bool,
) -> Result<(), String> {
    let scope = parse_scope(agent.as_deref(), scope.as_deref())?;
    let dir = scope_dir_for_mutation(&project, &scope).await?;
    git_stage_at(&dir, &paths, unstage).await
}

#[tauri::command]
pub(crate) async fn git_commit(
    project: String,
    agent: Option<String>,
    scope: Option<String>,
    message: String,
) -> Result<String, String> {
    let scope = parse_scope(agent.as_deref(), scope.as_deref())?;
    let dir = scope_dir_for_mutation(&project, &scope).await?;
    git_commit_at(&dir, &message).await
}

#[cfg(test)]
mod git_panel_tests {
    use super::*;

    #[test]
    fn porcelain_reads_staged_unstaged_and_untracked_rows() {
        let rows = parse_porcelain_v1(
            "M  staged-only.ts\0 M worktree-only.ts\0MM both.ts\0?? brand-new.ts\0A  staged-new.ts\0 D gone.ts\0",
        );
        assert_eq!(
            rows,
            vec![
                GitStatusEntry { path: "staged-only.ts".into(), x: "M".into(), y: " ".into() },
                GitStatusEntry { path: "worktree-only.ts".into(), x: " ".into(), y: "M".into() },
                GitStatusEntry { path: "both.ts".into(), x: "M".into(), y: "M".into() },
                GitStatusEntry { path: "brand-new.ts".into(), x: "?".into(), y: "?".into() },
                GitStatusEntry { path: "staged-new.ts".into(), x: "A".into(), y: " ".into() },
                GitStatusEntry { path: "gone.ts".into(), x: " ".into(), y: "D".into() },
            ]
        );
    }

    #[test]
    fn porcelain_takes_a_renames_new_name_unquoted() {
        // -z emits the NEW path first, then the origin as a second NUL field — no " -> " and no
        // quoting, which is exactly why a path with a space survives the round trip.
        let rows = parse_porcelain_v1("R  new name.rs\0old/name.rs\0");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].path, "new name.rs");
        assert_eq!(rows[0].x, "R");
        assert_eq!(rows[0].y, " ");
    }

    #[test]
    fn porcelain_skips_a_renames_origin_field() {
        // The origin path is a record's own NUL field; the parser must consume it, not emit it as a
        // bogus entry, and still parse the record after it.
        let rows = parse_porcelain_v1("R  new name.rs\0old/name.rs\0M  other.ts\0");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].path, "new name.rs");
        assert_eq!(rows[0].x, "R");
        assert_eq!(rows[1].path, "other.ts");
        assert_eq!(rows[1].x, "M");
    }

    #[test]
    fn porcelain_skips_rows_too_short_to_carry_a_path() {
        assert!(parse_porcelain_v1("\0ab\0abc\0").is_empty());
    }

    #[test]
    fn log_pretty_reads_unit_separated_rows_and_skips_malformed_ones() {
        let log = parse_log_pretty(
            "abc1234\x1fAda\x1f2 hours ago\x1ffix: the thing\n\
             short\x1fonly-three-fields\n\
             \n\
             1234567\x1fBob\x1f3 days ago\x1fsubject | with a pipe\x1ftrailing\n\
             5678efg\x1fCara\x1fjust now\x1fadd: panel\n",
        );
        // the 3-field row and the 5-field row are skipped, never guessed at; the empty line too
        assert_eq!(log.len(), 2);
        assert_eq!(log[0].sha, "abc1234");
        assert_eq!(log[0].author, "Ada");
        assert_eq!(log[0].when, "2 hours ago");
        assert_eq!(log[0].subject, "fix: the thing");
        assert_eq!(log[1].sha, "5678efg");
        assert_eq!(log[1].subject, "add: panel");
    }

    #[test]
    fn landed_records_split_the_log_and_carry_each_commits_own_file_rows() {
        // \x1e starts a record, \x1f splits the header; file rows follow until the blank separator.
        let raw = "\u{1e}1a71e51\x1fAda\x1f0 seconds ago\x1fMerge seat\x1fp1 p2\nM\tsrc/a.ts\nA\tsrc/b.ts\n\n\u{1e}6795913\x1fBob\x1f12 seconds ago\x1ffirst\x1fp0\nA\tsrc/a.ts\n";
        let records = parse_landed_records(raw);
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].entry.subject, "Merge seat");
        assert!(records[0].merge(), "two parents make a merge");
        assert_eq!(records[0].files, "M\tsrc/a.ts\nA\tsrc/b.ts");
        assert!(!records[1].merge());
        assert_eq!(records[1].entry.sha, "6795913");
        assert!(records[1].seats.is_empty(), "a five-field header carries no trailers");
    }

    #[test]
    fn landed_records_skip_short_headers_and_malformed_file_rows() {
        // A root commit has NO parents: the header's fifth field is empty but the split still sees 5.
        let root = parse_landed_records("\u{1e}8a30f8c\x1fBob\x1fnow\x1fbase\x1f\nA\ta.ts\n");
        assert_eq!(root.len(), 1);
        assert!(!root[0].merge());
        // A header with too few fields, a row without a tab, and a stray blank are all skipped.
        assert!(parse_landed_records("\u{1e}short\x1fonly\x1fthree\nnot-a-row\n").is_empty());
    }

    #[test]
    fn seat_records_keep_the_seats_own_commits_and_merges_of_them_only() {
        // #15773: a seat branch aligned to main carries everyone's commits; only the trailer says whose.
        let raw = "\u{1e}m1\x1fAda\x1fnow\x1fMerge codex\x1fa b\x1f\nA\tx.ts\n\n\
                   \u{1e}m2\x1fAda\x1fnow\x1fMerge claude\x1fa c\x1f\nA\ty.ts\n\n\
                   \u{1e}d1\x1fAda\x1fnow\x1fdirect\x1fa\x1fclaude-5:trantor\nM\tz.ts\n\n\
                   \u{1e}u1\x1fAda\x1fnow\x1funtagged\x1fa\x1f\nM\tw.ts\n";
        let records = parse_landed_records(raw);
        assert_eq!(records[2].seats, vec!["claude-5:trantor".to_string()]);
        let merged = vec![
            ("b".to_string(), vec!["codex-16:trantor".to_string()]),
            ("c".to_string(), vec!["claude-5:trantor".to_string()]),
        ];
        let mine: Vec<String> =
            seat_records(records.clone(), "claude-5:trantor", &merged).into_iter().map(|r| r.entry.sha).collect();
        assert_eq!(mine, vec!["m2", "d1"]);
        let codex: Vec<String> =
            seat_records(records.clone(), "codex-16:trantor", &merged).into_iter().map(|r| r.entry.sha).collect();
        assert_eq!(codex, vec!["m1"]);
        // the same persona on another project is a different seat; a seat with no commits gets none
        assert!(seat_records(records.clone(), "claude-5:ibkr", &merged).is_empty());
        assert!(seat_records(records, "glm-7:trantor", &merged).is_empty());
        assert_eq!(parse_seat_trailers(" a:p , b:p,"), vec!["a:p".to_string(), "b:p".to_string()]);
    }

    #[tokio::test]
    async fn remote_panel_reads_only_its_seats_landings_from_main() {
        let root = std::env::temp_dir().join(format!("remote-seat-panel-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let git = |args: &[&str]| run_git_text(&root, args).unwrap();
        git(&["init", "-b", "main"]);
        git(&["config", "user.name", "Panel test"]);
        git(&["config", "user.email", "panel@example.test"]);
        git(&["commit", "--allow-empty", "-m", "base"]);
        let base = git(&["rev-parse", "HEAD"]);
        git(&["checkout", "-b", "seat/codex-12"]);
        git(&["commit", "--allow-empty", "-m", "seat work\n\nTrantor-Seat: codex-12:trantor"]);
        git(&["checkout", "main"]);
        git(&["merge", "--no-ff", "seat/codex-12", "-m", "merge remote work"]);
        let merged = git(&["rev-parse", "--short", "HEAD"]);
        git(&["commit", "--allow-empty", "-m", "other seat\n\nTrantor-Seat: codex-9:trantor"]);
        std::fs::write(root.join("main-only.txt"), "dirty main file").unwrap();
        let panel = remote_seat_panel(&root, 30, Some(base.trim()), "codex-12:trantor").await.unwrap();
        assert!(!panel.local_worktree);
        assert_eq!(serde_json::to_value(&panel).unwrap()["localWorktree"], false);
        assert!(git_panel_at(&root, 30, None).await.unwrap().local_worktree);
        assert_eq!(panel.landed.commits.len(), 1);
        assert_eq!(panel.landed.commits[0].sha, merged.trim());
        assert!(panel.landed.commits[0].merge);
        assert!(panel.status.is_empty());
        assert!(panel.counts.is_empty());
        assert!(panel.ahead.is_none());
        assert!(panel.upstream.is_none());
        let empty = remote_seat_panel(&root, 30, Some(base.trim()), "glm-7:trantor").await.unwrap();
        assert!(empty.landed.commits.is_empty());
        let other_project = remote_seat_panel(&root, 30, Some(base.trim()), "codex-12:other").await.unwrap();
        assert!(other_project.landed.commits.is_empty());
        assert!(panel_dir_in(&root, &root, "trantor", &GitScope::Seat("../bad".into())).is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn landed_numstat_pairs_each_sha_with_its_own_rows() {
        let raw = "\u{1e}1a71e51\n1\t0\tsrc/a.ts\n1\t0\tsrc/b.ts\n\n\u{1e}6795913\n1\t0\tsrc/a.ts\n";
        assert_eq!(
            parse_landed_numstat(raw),
            vec![
                ("1a71e51".to_string(), "1\t0\tsrc/a.ts\n1\t0\tsrc/b.ts".to_string()),
                ("6795913".to_string(), "1\t0\tsrc/a.ts".to_string()),
            ]
        );
    }

    #[test]
    fn left_right_counts_behind_tab_ahead_and_garbage_is_null() {
        assert_eq!(parse_left_right("0\t3\n"), (Some(0), Some(3)));
        assert_eq!(parse_left_right("2\t0"), (Some(2), Some(0)));
        assert_eq!(parse_left_right("nonsense"), (None, None));
        assert_eq!(parse_left_right(""), (None, None));
    }

    #[test]
    fn clean_git_paths_rejects_traversal_absolute_and_empty() {
        let root = std::env::temp_dir().join("git-guard-clean-test");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        assert!(clean_git_paths(&root, &["..".into()]).is_err());
        assert!(clean_git_paths(&root, &["a/../../b".into()]).is_err());
        assert!(clean_git_paths(&root, &["/etc/passwd".into()]).is_err());
        assert!(clean_git_paths(&root, &["  ".into()]).is_err());
        assert!(clean_git_paths(&root, &[]).is_err());
        assert_eq!(
            clean_git_paths(&root, &[" src/a.rs ".into()]).unwrap(),
            vec!["src/a.rs".to_string()]
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_within_refuses_a_symlink_that_points_outside() {
        // A symlink INSIDE the worktree that points out to a sibling directory is the escape a
        // textual "no .." check cannot see: canonicalize follows the link and lands outside.
        let root = std::env::temp_dir().join("git-guard-symlink-root");
        let outside = std::env::temp_dir().join("git-guard-symlink-outside");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("escape")).unwrap();
        assert!(resolve_within(&root, "escape/secret.txt").is_err());
        assert!(resolve_within(&root, "escape").is_err());
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn no_upstream_is_the_only_swallowed_upstream_error() {
        assert!(is_no_upstream_error("fatal: no upstream configured for branch 'seat/glm'"));
        assert!(is_no_upstream_error("fatal: HEAD does not point to a branch"));
        assert!(!is_no_upstream_error("fatal: no such branch 'foo'"));
        assert!(!is_no_upstream_error("fatal: not a git repository"));
    }

    #[test]
    fn seat_worktree_rejects_traversal_and_missing_dirs() {
        let bus = std::env::temp_dir().join("git-panel-tests-nonexistent");
        assert!(seat_worktree(&bus, "..", "glm").is_err());
        assert!(seat_worktree(&bus, "trantor", "a/b").is_err());
        assert!(seat_worktree(&bus, "", "glm").is_err());
        assert!(seat_worktree(&bus, "trantor", "glm").is_err());
    }
}

#[cfg(test)]
mod exit_line_tests {
    use super::*;

    #[test]
    fn a_failed_command_ends_with_its_exit_code() {
        let dir = std::env::temp_dir();
        let err = run_git_text(&dir, &["rev-parse", "--verify", "no-such-ref-14268"]).expect_err("must fail");
        assert!(err.starts_with("git rev-parse --verify no-such-ref-14268 failed"), "got {err:?}");
        assert!(err.lines().last().unwrap_or_default().starts_with("exit code "), "got {err:?}");
    }
}

// ── self-update ────────────────────────────────────────────────────────────────────────────────
// Same release discovery as bin/app.mjs (any release carrying a Trantor_*.dmg, newest wins), run
// in-process so it needs no CLI on PATH: a Finder-launched app gets a bare PATH.

#[allow(unused_imports)]
use super::*;
use crate::ci_status::{executable, find_gh, github_repo};
use serde::Deserialize;

// #14731: the Developer sidebar's GitHub controls — the branch's pull request, its checks and a
// failed check's log, all through gh, reusing ci_status's gh discovery. Nothing runs without a click.

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct GhCheck {
    pub(crate) name: String,
    /// running | red | green, or null when gh reports neither.
    pub(crate) state: Option<String>,
    pub(crate) url: Option<String>,
    pub(crate) database_id: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct GhPullRequest {
    pub(crate) number: u64,
    pub(crate) title: String,
    /// gh's word: OPEN, MERGED, CLOSED.
    pub(crate) state: String,
    pub(crate) is_draft: bool,
    pub(crate) url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
pub(crate) struct GhPrStatus {
    pub(crate) branch: Option<String>,
    /// owner/repo when the remote is GitHub, else null and no gh call is made.
    pub(crate) repo: Option<String>,
    pub(crate) pr: Option<GhPullRequest>,
    pub(crate) checks: Vec<GhCheck>,
    pub(crate) has_remote: bool,
    pub(crate) gh_missing: bool,
    /// gh's own failure text, shown instead of silently missing PR facts.
    pub(crate) gh_error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckRun {
    status: String,
    conclusion: Option<String>,
    url: Option<String>,
    name: String,
    database_id: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrRow {
    number: u64,
    title: String,
    state: String,
    is_draft: bool,
    url: String,
}

const FAILING: [&str; 6] = ["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"];
const PASSING: [&str; 3] = ["success", "neutral", "skipped"];
const RUN_FIELDS: &str = "status,conclusion,url,name,databaseId";
const PR_FIELDS: &str = "number,title,state,isDraft,url";

fn check_state(run: &CheckRun) -> Option<String> {
    if run.status != "completed" {
        return Some("running".into());
    }
    match run.conclusion.as_deref() {
        Some(c) if FAILING.contains(&c) => Some("red".into()),
        Some(c) if PASSING.contains(&c) => Some("green".into()),
        _ => None,
    }
}

/// gh with stderr on failure and a timeout; prompts stay off so it can never hang on a question.
async fn run_gh(gh: &Path, dir: &Path, args: &[&str]) -> Result<String, String> {
    let joined = args.join(" ");
    let output = tokio::time::timeout(Duration::from_secs(30), tokio::process::Command::new(gh)
        .current_dir(dir).args(args).env("GH_PROMPT_DISABLED", "1").kill_on_drop(true).output()).await
        .map_err(|_| format!("gh {joined} timed out after 30 seconds"))?
        .map_err(|e| format!("gh could not start: {e}"))?;
    gh_answer(&joined, output)
}

/// For gh calls that change something: never stopped, the window says that it still runs.
async fn run_gh_change(gh: &Path, dir: &Path, args: &[&str], doing: &str) -> Result<String, String> {
    let _work = crate::slow_work::begin(doing);
    let output = tokio::process::Command::new(gh)
        .current_dir(dir).args(args).env("GH_PROMPT_DISABLED", "1").output().await
        .map_err(|e| format!("gh could not start: {e}"))?;
    gh_answer(&args.join(" "), output)
}

fn gh_answer(joined: &str, output: std::process::Output) -> Result<String, String> {
    if !output.status.success() {
        let err = String::from_utf8_lossy(if output.stderr.is_empty() { &output.stdout } else { &output.stderr }).trim().to_string();
        return Err(if err.is_empty() { format!("gh {joined} failed") } else { err });
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

async fn current_branch(dir: &Path) -> Result<String, String> {
    let branch = run_git_text_io(dir, &["branch", "--show-current"]).await?.trim().to_string();
    if branch.is_empty() {
        return Err("detached HEAD — there is no branch to pull".into());
    }
    Ok(branch)
}

async fn list_prs(gh: &Path, dir: &Path, repo: &str, branch: &str) -> Result<Vec<PrRow>, String> {
    let raw = run_gh(gh, dir, &["pr", "list", "--head", branch, "--limit", "1", "--json", PR_FIELDS, "--repo", repo]).await?;
    serde_json::from_str(&raw).map_err(|e| format!("gh pr list returned a malformed answer: {e}"))
}

async fn read_pr_status(dir: &Path, gh: Option<&Path>) -> GhPrStatus {
    let branch = run_git_text_io(dir, &["branch", "--show-current"]).await.ok()
        .map(|b| b.trim().to_string()).filter(|b| !b.is_empty());
    let remotes = run_git_text_io(dir, &["remote", "-v"]).await.unwrap_or_default();
    let repo = github_repo(&remotes);
    let mut status = GhPrStatus {
        branch: branch.clone(), repo: repo.clone(), has_remote: !remotes.trim().is_empty(), ..Default::default()
    };
    let (Some(repo), Some(gh)) = (repo.as_deref(), gh) else { return status };
    if let Some(branch) = branch.as_deref() {
        match list_prs(gh, dir, repo, branch).await {
            Ok(rows) => status.pr = rows.into_iter().next().map(|r| GhPullRequest {
                number: r.number, title: r.title, state: r.state, is_draft: r.is_draft, url: r.url,
            }),
            Err(e) => status.gh_error = Some(e),
        }
    }
    let sha = run_git_text_io(dir, &["rev-parse", "HEAD"]).await.ok()
        .map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if let Some(sha) = sha.as_deref() {
        match run_gh(gh, dir, &["run", "list", "--commit", sha, "--limit", "10", "--json", RUN_FIELDS, "--repo", repo]).await {
            Ok(raw) => match serde_json::from_str::<Vec<CheckRun>>(&raw) {
                Ok(runs) => status.checks = runs.into_iter().map(|r| GhCheck {
                    name: r.name.clone(), state: check_state(&r), url: r.url, database_id: r.database_id,
                }).collect(),
                Err(e) => { if status.gh_error.is_none() { status.gh_error = Some(format!("gh run list returned a malformed answer: {e}")); } }
            },
            Err(e) => { if status.gh_error.is_none() { status.gh_error = Some(e); } }
        }
    }
    status
}

/// The check log, the failed steps first; the whole run's log when gh reports none of those.
async fn read_check_log(dir: &Path, gh: &Path, repo: &str, database_id: u64) -> Result<(String, bool), String> {
    if database_id == 0 {
        return Err("check id is invalid".into());
    }
    let id = database_id.to_string();
    let failed = run_gh(gh, dir, &["run", "view", &id, "--log-failed", "--repo", repo]).await.unwrap_or_default();
    let raw = if failed.trim().is_empty() {
        run_gh(gh, dir, &["run", "view", &id, "--log", "--repo", repo]).await?
    } else {
        failed
    };
    Ok(cap_patch(raw.as_bytes()))
}

#[tauri::command]
pub(crate) async fn gh_pr_status(project: String, agent: Option<String>, scope: Option<String>) -> Result<String, String> {
    let scope = parse_scope(agent.as_deref(), scope.as_deref())?;
    let dir = scope_dir(&project, &scope)?;
    let path = std::ffi::OsString::from(crate::hub::terminal_path());
    let gh = find_gh(&path, executable);
    let missing = gh.is_none();
    let status = read_pr_status(&dir, gh.as_deref()).await;
    let status = if missing { GhPrStatus { gh_missing: true, ..status } } else { status };
    serde_json::to_string(&status).map_err(|e| e.to_string())
}

/// Pushes the branch and opens its pull request; the click in the sidebar is the only caller.
async fn create_pr_at(dir: &Path, gh: &Path, repo: &str, title: &str, body: Option<&str>) -> Result<GhPullRequest, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("pull request title is empty".into());
    }
    let branch = current_branch(dir).await?;
    if default_branch_async(dir).await?.is_some_and(|default| default.name == branch) {
        return Err(format!("{branch} is the default branch; a pull request needs a feature branch"));
    }
    if let Some(existing) = list_prs(gh, dir, repo, &branch).await?.into_iter().next() {
        return Err(format!("a pull request already exists for {branch}: {}", existing.url));
    }
    let remote = require_sync_remote(dir).await?;
    git_run(dir, &["push", "-u", "--", &remote, &branch]).await?;
    let mut args: Vec<&str> = vec!["pr", "create", "--head", branch.as_str(), "--title", title];
    if let Some(body) = body.map(str::trim).filter(|b| !b.is_empty()) {
        args.push("--body");
        args.push(body);
    }
    args.push("--repo");
    args.push(repo);
    let made = run_gh_change(gh, dir, &args, "creating the pull request").await?;
    let pr = list_prs(gh, dir, repo, &branch).await?.into_iter().next().map(|r| GhPullRequest {
        number: r.number, title: r.title, state: r.state, is_draft: r.is_draft, url: r.url,
    }).or_else(|| {
        made.lines().filter(|l| !l.trim().is_empty()).last().and_then(|url| {
            let number = url.rsplit('/').next()?.parse().ok()?;
            Some(GhPullRequest { number, title: title.into(), state: "OPEN".into(), is_draft: false, url: url.trim().to_string() })
        })
    }).ok_or_else(|| format!("gh created a pull request but its answer named none: {made}"))?;
    Ok(pr)
}

#[tauri::command]
pub(crate) async fn gh_pr_create(project: String, agent: Option<String>, scope: Option<String>, title: String, body: Option<String>) -> Result<String, String> {
    let scope = parse_scope(agent.as_deref(), scope.as_deref())?;
    let dir = scope_dir_for_mutation(&project, &scope).await?;
    let path = std::ffi::OsString::from(crate::hub::terminal_path());
    let Some(gh) = find_gh(&path, executable) else { return Err("gh is not installed; install the GitHub CLI".into()); };
    let remotes = run_git_text_io(&dir, &["remote", "-v"]).await?;
    let Some(repo) = github_repo(&remotes) else { return Err("this checkout's remote is not on GitHub".into()); };
    let pr = create_pr_at(&dir, &gh, &repo, &title, body.as_deref()).await?;
    serde_json::to_string(&pr).map_err(|e| e.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct GhCheckLog {
    pub(crate) log: String,
    pub(crate) truncated: bool,
}

#[tauri::command]
pub(crate) async fn gh_pr_check_log(project: String, agent: Option<String>, scope: Option<String>, database_id: u64) -> Result<String, String> {
    let scope = parse_scope(agent.as_deref(), scope.as_deref())?;
    let dir = scope_dir(&project, &scope)?;
    let path = std::ffi::OsString::from(crate::hub::terminal_path());
    let Some(gh) = find_gh(&path, executable) else { return Err("gh is not installed; install the GitHub CLI".into()); };
    let remotes = run_git_text_io(&dir, &["remote", "-v"]).await?;
    let Some(repo) = github_repo(&remotes) else { return Err("this checkout's remote is not on GitHub".into()); };
    let (log, truncated) = read_check_log(&dir, &gh, &repo, database_id).await?;
    serde_json::to_string(&GhCheckLog { log, truncated }).map_err(|e| e.to_string())
}

#[cfg(test)]
#[path = "git_pr_tests.rs"]
mod git_pr_tests;

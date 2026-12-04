use super::*;

// Real git repos plus script gh fixtures: the exact gh argv is part of the contract with the CLI.

struct Fixture {
    tmp: std::path::PathBuf,
    repo: std::path::PathBuf,
    remote: std::path::PathBuf,
    calls: std::path::PathBuf,
    gh: std::path::PathBuf,
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git").arg("-C").arg(dir).args(args).output().expect("git run");
    assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).to_string()
}

fn config(repo: &Path, tmp: &Path) {
    let hooks = tmp.join("no-hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    for (key, value) in [
        ("user.email", "t@t".to_string()),
        ("user.name", "Tess".to_string()),
        ("commit.gpgsign", "false".to_string()),
        ("core.hooksPath", hooks.to_string_lossy().to_string()),
    ] {
        git(repo, &["config", key, &value]);
    }
}

fn commit_file(repo: &Path, path: &str, body: &str, message: &str) {
    std::fs::write(repo.join(path), body).unwrap();
    git(repo, &["add", "--", path]);
    git(repo, &["commit", "-qm", message]);
}

/// gh as a script: every call is recorded to `calls`; `answers` (written after the repo exists,
/// so it can embed the real sha) maps the exact argv to its reply.
fn fixture(tag: &str) -> Fixture {
    let tmp = std::env::temp_dir().join(format!("trantor-gh-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    let repo = tmp.join("repo");
    let remote = tmp.join("remote.git");
    let calls = tmp.join("gh-calls");
    std::fs::create_dir_all(&repo).unwrap();
    git(&tmp, &["init", "-q", "--bare", remote.to_str().unwrap()]);
    git(&repo, &["init", "-q", "-b", "main"]);
    config(&repo, &tmp);
    commit_file(&repo, "a.txt", "one\n", "first");
    git(&repo, &["remote", "add", "origin", remote.to_str().unwrap()]);
    // a GitHub-shaped remote gh can be pointed at; pushes still go to the local bare origin
    git(&repo, &["remote", "add", "github", "git@github.com:owner/app.git"]);
    git(&repo, &["push", "-qu", "origin", "main"]);
    git(&remote, &["symbolic-ref", "HEAD", "refs/heads/main"]);
    git(&repo, &["switch", "-qc", "seat/feature"]);
    commit_file(&repo, "feature.txt", "feature\n", "the feature");
    let gh = tmp.join("gh");
    Fixture { tmp, repo, remote, calls, gh }
}

impl Fixture {
    /// Installs gh's answers; called once the repo's sha is knowable.
    fn gh_answers(mut self, body: &str) -> Self {
        crate::test_support::write_script(&self.gh, &format!(r#"#!/bin/sh
printf '%s\n' "$*" >> {calls}
case "$*" in
{body}
  *) echo "unexpected gh call: $*" >&2; exit 1 ;;
esac"#, calls = self.calls.to_string_lossy()));
        self
    }
}

impl Drop for Fixture {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.tmp); }
}

impl Fixture {
    fn calls(&self) -> Vec<String> {
        std::fs::read_to_string(&self.calls).unwrap_or_default().lines().map(str::to_string).collect()
    }
    fn sha(&self) -> String {
        git(&self.repo, &["rev-parse", "HEAD"]).trim().to_string()
    }
}

const PR_LIST_HEAD: &str = "pr list --head seat/feature --limit 1 --json number,title,state,isDraft,url --repo owner/app";

fn run_row(status: &str, conclusion: &str, name: &str, id: u64) -> String {
    format!(r#"{{"status":"{status}","conclusion":"{conclusion}","name":"{name}","url":"https://github.com/owner/app/actions/runs/{id}","databaseId":{id}}}"#)
}

#[tokio::test]
async fn status_shapes_the_branch_pr_and_its_checks() {
    let f = fixture("status");
    let sha = f.sha();
    let f = f.gh_answers(&format!(r#"
  "{pr_list}") echo '[{{"number":7,"title":"The feature","state":"OPEN","isDraft":false,"url":"https://github.com/owner/app/pull/7"}}]' ;;
  "run list --commit {sha} --limit 10 --json status,conclusion,url,name,databaseId --repo owner/app") echo '[{run},{run2}]' ;;"#,
        pr_list = PR_LIST_HEAD, sha = sha,
        run = run_row("completed", "success", "Build", 11),
        run2 = run_row("in_progress", "", "Lint", 12)));
    let status = read_pr_status(&f.repo, Some(&f.gh)).await;
    assert_eq!(status.branch.as_deref(), Some("seat/feature"));
    assert_eq!(status.repo.as_deref(), Some("owner/app"));
    assert_eq!(status.pr.as_ref().unwrap().number, 7);
    assert_eq!(status.pr.as_ref().unwrap().title, "The feature");
    assert_eq!(status.checks.len(), 2);
    assert_eq!(status.checks[0].state.as_deref(), Some("green"));
    assert_eq!(status.checks[0].database_id, Some(11));
    assert_eq!(status.checks[1].state.as_deref(), Some("running"));
    assert!(!status.gh_missing);
    assert!(status.gh_error.is_none());
}

#[tokio::test]
async fn failing_conclusions_are_red_and_unknown_stays_null() {
    for (conclusion, expected) in [("failure", Some("red")), ("cancelled", Some("red")), ("skipped", Some("green")), ("", None)] {
        let run = CheckRun { status: "completed".into(), conclusion: (!conclusion.is_empty()).then(|| conclusion.to_string()), url: None, name: "Build".into(), database_id: Some(1) };
        assert_eq!(check_state(&run).as_deref(), expected, "conclusion {conclusion:?}");
    }
    let running = CheckRun { status: "queued".into(), conclusion: None, url: None, name: "Build".into(), database_id: Some(1) };
    assert_eq!(check_state(&running).as_deref(), Some("running"));
}

#[tokio::test]
async fn no_github_remote_or_missing_gh_never_calls_gh() {
    let f = fixture("quiet").gh_answers(r#" *) exit 1 ;; "#);
    git(&f.repo, &["remote", "remove", "origin"]);
    git(&f.repo, &["remote", "remove", "github"]);
    let status = read_pr_status(&f.repo, Some(&f.gh)).await;
    assert_eq!(status.repo, None);
    assert!(!status.has_remote);
    assert!(status.pr.is_none() && status.checks.is_empty());
    assert!(!f.calls.exists(), "gh must not be called without a GitHub remote");
    let local = fixture("local").gh_answers(r#" *) exit 1 ;; "#);
    git(&local.repo, &["remote", "set-url", "origin", "https://gitlab.com/owner/app.git"]);
    git(&local.repo, &["remote", "remove", "github"]);
    let status = read_pr_status(&local.repo, Some(&local.gh)).await;
    assert_eq!(status.repo, None);
    assert!(status.has_remote);
    assert!(!local.calls.exists(), "a non-GitHub remote skips gh too");
}

#[tokio::test]
async fn a_gh_failure_is_reported_not_hidden() {
    let f = fixture("error").gh_answers(r#" *) echo "gh: auth failure" >&2; exit 1 ;; "#);
    let status = read_pr_status(&f.repo, Some(&f.gh)).await;
    assert_eq!(status.gh_error.as_deref(), Some("gh: auth failure"));
    assert!(status.pr.is_none() && status.checks.is_empty());
}

#[tokio::test]
async fn create_pushes_the_branch_then_opens_the_pr() {
    let made = std::env::temp_dir().join(format!("trantor-gh-create-made-{}", std::process::id()));
    let _ = std::fs::remove_file(&made);
    let f = fixture("create").gh_answers(&format!(r#"
  "{pr_list}") if [ ! -e {made} ]; then echo '[]'; else echo '[{{"number":8,"title":"the feature","state":"OPEN","isDraft":false,"url":"https://github.com/owner/app/pull/8"}}]'; fi ;;
  "pr create --head seat/feature --title the feature --body shipped --repo owner/app") touch {made}; echo 'https://github.com/owner/app/pull/8' ;;"#,
        pr_list = PR_LIST_HEAD, made = made.to_string_lossy()));
    let pr = create_pr_at(&f.repo, &f.gh, "owner/app", "the feature", Some("shipped")).await.unwrap();
    assert_eq!((pr.number, pr.state.as_str(), pr.url.as_str()), (8, "OPEN", "https://github.com/owner/app/pull/8"));
    // the branch was pushed and set to track before gh was asked to create anything
    assert_eq!(git(&f.repo, &["config", "branch.seat/feature.remote"]).trim(), "origin");
    let gh_calls = f.calls();
    assert_eq!(gh_calls[1], "pr create --head seat/feature --title the feature --body shipped --repo owner/app");
}

#[tokio::test]
async fn create_refuses_empty_title_default_branch_and_an_existing_pr() {
    let f = fixture("refuse").gh_answers(&format!(r#"
  "{pr_list}") echo '[{{"number":7,"title":"already there","state":"OPEN","isDraft":false,"url":"https://github.com/owner/app/pull/7"}}]' ;;"#,
        pr_list = PR_LIST_HEAD));
    let err = create_pr_at(&f.repo, &f.gh, "owner/app", "  ", None).await.unwrap_err();
    assert_eq!(err, "pull request title is empty");
    let err = create_pr_at(&f.repo, &f.gh, "owner/app", "the feature", None).await.unwrap_err();
    assert_eq!(err, "a pull request already exists for seat/feature: https://github.com/owner/app/pull/7");
    assert_eq!(f.calls().len(), 1, "the refused create never reached gh pr create");
    git(&f.repo, &["switch", "-q", "main"]);
    let err = create_pr_at(&f.repo, &f.gh, "owner/app", "from main", None).await.unwrap_err();
    assert_eq!(err, "main is the default branch; a pull request needs a feature branch");
}

#[tokio::test]
async fn the_check_log_prefers_failed_steps_and_falls_back_to_the_whole_log() {
    let f = fixture("log").gh_answers(r#"
  "run view 42 --log-failed --repo owner/app") echo 'failed step output' ;;
  "run view 42 --log --repo owner/app") echo 'whole run log' ;;
  "run view 43 --log-failed --repo owner/app") echo '' ;;
  "run view 43 --log --repo owner/app") echo 'whole run log for 43' ;;"#);
    let (log, truncated) = read_check_log(&f.repo, &f.gh, "owner/app", 42).await.unwrap();
    assert_eq!(log, "failed step output");
    assert!(!truncated);
    let (log, _) = read_check_log(&f.repo, &f.gh, "owner/app", 43).await.unwrap();
    assert_eq!(log, "whole run log for 43");
    assert_eq!(f.calls()[0], "run view 42 --log-failed --repo owner/app");
    assert!(read_check_log(&f.repo, &f.gh, "owner/app", 0).await.is_err());
}

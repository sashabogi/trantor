use crate::{files, git_panel, git_scope};
use serde_json::{json, Value};

const DIFF_CAP: usize = 256 * 1024;
const VIEW_CAP: usize = 2 * 1024 * 1024;
const FILE_CAP: usize = 1000;
/// Each diff starts git. Past this, a project's remaining files are listed without their diff, so
/// one crowded checkout can't hold up the others or outlive the hub's capture window.
const DIFF_BUDGET: std::time::Duration = std::time::Duration::from_secs(2);

fn safe_path(path: &str) -> bool {
    (!path.is_empty() && path.len() <= 1024) && !path.starts_with('/') && !path.contains('\\')
        && !path.chars().any(char::is_control) && !path.split('/').any(|part| part.is_empty() || part == ".." || part == ".")
}

fn status(entry: &git_panel::GitStatusEntry) -> &'static str {
    let xy = format!("{}{}", entry.x, entry.y);
    if xy.contains('U') || xy == "AA" || xy == "DD" { "conflicted" }
    else if xy.contains('?') { "untracked" }
    else if xy.contains('R') { "renamed" }
    else if xy.contains('D') { "deleted" }
    else if xy.contains('A') { "added" }
    else { "modified" }
}

fn clip(text: &mut String, max: usize) -> bool {
    if text.len() <= max { return false; }
    let mut end = max;
    while !text.is_char_boundary(end) { end -= 1; }
    text.truncate(end);
    true
}

fn file(entry: &git_panel::GitStatusEntry, mut diff: String) -> Result<Value, String> {
    if !safe_path(&entry.path) { return Err(format!("phone changes cannot represent path {:?}", entry.path)); }
    let binary = diff.lines().any(|line| line.starts_with("Binary files ") || line == "GIT binary patch");
    let (mut additions, mut deletions, mut hunk) = (0usize, 0usize, false);
    for line in diff.lines() {
        if line.starts_with("diff --") { hunk = false; }
        if line.starts_with("@@") { hunk = true; continue; }
        if hunk && line.starts_with('+') { additions += 1; }
        if hunk && line.starts_with('-') { deletions += 1; }
    }
    if binary { diff.clear(); }
    let truncated = clip(&mut diff, DIFF_CAP);
    Ok(json!({"path":entry.path,"status":status(entry),"additions":additions,"deletions":deletions,
        "diff":diff,"binary":binary,"truncated":truncated}))
}

fn bound_view(body: &mut Value) -> Result<(), String> {
    // JSON escaping can multiply a diff's byte count. Measure the actual signed body.
    while serde_json::to_vec(body).map_err(|e| e.to_string())?.len() > VIEW_CAP {
        let files = body["files"].as_array_mut().ok_or("missing files")?;
        let Some(largest) = files.iter_mut().max_by_key(|f| f["diff"].as_str().map(str::len).unwrap_or(0)) else {
            return Err("phone changes metadata exceeds 2 MiB".into());
        };
        let mut diff = largest["diff"].as_str().unwrap_or_default().to_owned();
        if diff.is_empty() { return Err("phone changes metadata exceeds 2 MiB".into()); }
        let cap = diff.len() / 2;
        clip(&mut diff, cap);
        largest["diff"] = json!(diff);
        largest["truncated"] = json!(true);
    }
    Ok(())
}

pub(super) async fn collect(project: &str, sequence: u64) -> Result<Value, String> {
    let root = git_scope::scope_dir(project, &git_scope::GitScope::Project)?;
    collect_at(project, root, sequence, DIFF_BUDGET).await
}

async fn collect_at(project: &str, root: std::path::PathBuf, sequence: u64, budget: std::time::Duration) -> Result<Value, String> {
    let mut status = git_panel::parse_porcelain_v1(&git_panel::run_git_text_io(&root,
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"]).await?);
    let has_head = git_panel::has_commits(&root).await;
    if status.len() > FILE_CAP {
        // Tracked edits matter more than a pile of untracked build output.
        status.sort_by_key(|entry| entry.x == "?");
        status.truncate(FILE_CAP);
    }
    let project_name = project.to_string();
    let worktree = root.display().to_string();
    let mut body = tauri::async_runtime::spawn_blocking(move || {
        let mut files = Vec::new();
        let started = std::time::Instant::now();
        for entry in status {
            if !safe_path(&entry.path) { continue; }
            let diff = if started.elapsed() >= budget {
                Err("diff budget spent".into())
            } else if has_head || entry.x == "?" {
                files::file_diff_at(&root, &entry.path, None)
            } else {
                git_panel::run_git_text(&root, &["diff", "--no-ext-diff", "--no-color", git_panel::EMPTY_TREE, "--", &entry.path])
            };
            // One unreadable file (a link out of the project, say) must not hide the others.
            let readable = diff.is_ok();
            let mut row = file(&entry, diff.unwrap_or_default())?;
            if !readable { row["truncated"] = json!(true); }
            files.push(row);
        }
        Ok::<_, String>(json!({"project":project_name,"machine":crate::agent_cli::local_machine_label(),
            "worktree":worktree,"scopeId":"project","sequence":sequence,"capturedAt":super::now(),"files":files}))
    }).await.map_err(|e| e.to_string())??;
    bound_view(&mut body)?;
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn entry(path: &str, x: &str, y: &str) -> git_panel::GitStatusEntry {
        git_panel::GitStatusEntry { path: path.into(), x: x.into(), y: y.into() }
    }
    #[test]
    fn status_binary_counts_and_utf8_caps() {
        for (x, y, expected) in [("?", "?", "untracked"), ("A", " ", "added"), (" ", "D", "deleted"), ("R", " ", "renamed"), ("U", "U", "conflicted"), (" ", "M", "modified")] {
            assert_eq!(status(&entry("a", x, y)), expected);
        }
        let text = file(&entry("a", " ", "M"), "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n".into()).unwrap();
        assert_eq!(text["additions"], 1);
        assert_eq!(text["deletions"], 1);
        let binary = file(&entry("pic.png", " ", "M"), "Binary files a/pic.png and b/pic.png differ\n".into()).unwrap();
        assert_eq!(binary["binary"], true);
        assert_eq!(binary["diff"], "");
        let big = file(&entry("a", "?", "?"), "€".repeat(DIFF_CAP)).unwrap();
        assert_eq!(big["truncated"], true);
        assert!(big["diff"].as_str().unwrap().len() <= DIFF_CAP);
        assert!(file(&entry("../a", "?", "?"), String::new()).is_err());
    }
    #[test]
    fn serialized_cap_keeps_every_file_and_marks_clipping() {
        let files: Vec<_> = (0..20).map(|n| file(&entry(&format!("{n}.txt"), "M", " "), "\t".repeat(DIFF_CAP)).unwrap()).collect();
        let mut body = json!({"project":"demo","files":files});
        bound_view(&mut body).unwrap();
        assert!(serde_json::to_vec(&body).unwrap().len() <= VIEW_CAP);
        assert_eq!(body["files"].as_array().unwrap().len(), 20);
        assert!(body["files"].as_array().unwrap().iter().any(|f| f["truncated"] == true));
        bound_view(&mut json!({"files":[]})).unwrap();
    }
    const ROOMY: std::time::Duration = std::time::Duration::from_secs(600);
    #[tokio::test]
    async fn live_git_edits_new_files_binary_and_clear_are_published() {
        let root = std::env::temp_dir().join(format!("phone-changes-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&root).unwrap();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git").arg("-C").arg(&root).args(args).output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        };
        git(&["init", "-q"]);
        git(&["config", "user.name", "Phone test"]);
        git(&["config", "user.email", "phone@example.test"]);
        git(&["config", "core.hooksPath", "/dev/null"]);
        git(&["config", "commit.gpgsign", "false"]);
        std::fs::write(root.join("app.txt"), "before\n").unwrap();
        git(&["add", "app.txt"]);
        let unborn = collect_at("demo", root.clone(), 1, ROOMY).await.unwrap();
        assert!(unborn["files"][0]["diff"].as_str().unwrap().contains("+before"));
        git(&["commit", "-qm", "base"]);
        std::fs::write(root.join("app.txt"), "after\n").unwrap();
        std::fs::create_dir_all(root.join("newdir")).unwrap();
        std::fs::write(root.join("newdir/new.txt"), "new file\n").unwrap();
        std::fs::write(root.join("image.bin"), b"a\0b").unwrap();
        let view = collect_at("demo", root.clone(), 2, ROOMY).await.unwrap();
        let files = view["files"].as_array().unwrap();
        assert_eq!(files.len(), 3);
        assert!(files.iter().find(|f| f["path"] == "app.txt").unwrap()["diff"].as_str().unwrap().contains("+after"));
        assert_eq!(files.iter().find(|f| f["path"] == "image.bin").unwrap()["binary"], true);
        assert_eq!(files.iter().find(|f| f["path"] == "newdir/new.txt").unwrap()["status"], "untracked");
        // A link out of the project, or build output past the cap, must not hide the real edit.
        std::os::unix::fs::symlink("/etc/hosts", root.join("outside")).unwrap();
        std::fs::create_dir_all(root.join("aaa")).unwrap();
        for n in 0..FILE_CAP + 5 { std::fs::write(root.join(format!("aaa/{n}")), "x\n").unwrap(); }
        let crowded = collect_at("demo", root.clone(), 3, ROOMY).await.unwrap();
        let rows = crowded["files"].as_array().unwrap();
        assert_eq!(rows.len(), FILE_CAP);
        assert!(rows.iter().any(|f| f["path"] == "app.txt" && f["status"] == "modified"));
        std::fs::remove_dir_all(root.join("aaa")).unwrap();
        let linked = collect_at("demo", root.clone(), 4, ROOMY).await.unwrap();
        assert!(linked["files"].as_array().unwrap().iter().any(|f| f["path"] == "app.txt"));
        std::fs::remove_file(root.join("outside")).unwrap();
        // Out of time, every file is still listed and says its diff is missing.
        let hurried = collect_at("demo", root.clone(), 5, std::time::Duration::ZERO).await.unwrap();
        let rows = hurried["files"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert!(rows.iter().all(|f| f["truncated"] == true && f["diff"] == ""));
        git(&["add", "app.txt", "newdir/new.txt", "image.bin"]);
        git(&["commit", "-qm", "changes"]);
        let cleared = collect_at("demo", root.clone(), 3, ROOMY).await.unwrap();
        assert_eq!(cleared["files"], json!([]));
        std::fs::remove_dir_all(root).unwrap();
    }

}

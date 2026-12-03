// #14639 drill: in the operator's own checkout create/delete/rename touch only the disk (the
// change waits in Changes for an explicit stage); a seat worktree keeps add + commit. Both legs
// run against real temp repositories, never the trantor checkout.
use super::*;
use std::path::PathBuf;
use std::process::Command;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").arg("-C").arg(dir).args(args).output().expect("git run");
    assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).to_string()
}

/// A repo on `main` with one base commit holding the tracked files the ops act on.
fn repo(tag: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!("trantor-14639-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    for (k, v) in [("user.email", "t@t"), ("user.name", "Tess"), ("commit.gpgsign", "false")] {
        git(&root, &["config", k, v]);
    }
    std::fs::write(root.join("a.txt"), "alpha\n").unwrap();
    std::fs::write(root.join("b.txt"), "beta\n").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "base"]);
    root
}

fn trash_bin(tag: &str) -> PathBuf {
    let trash = std::env::temp_dir().join(format!("trantor-14639-trash-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&trash);
    std::fs::create_dir_all(&trash).unwrap();
    trash
}

/// The first file named `name` anywhere under `root` (a discard folder nests the project path).
fn find_in(root: &Path, name: &str) -> Option<PathBuf> {
    fn walk(dir: &Path, name: &str) -> Option<PathBuf> {
        for entry in std::fs::read_dir(dir).ok()?.flatten() {
            let path = entry.path();
            if path.is_dir() {
                if let Some(hit) = walk(&path, name) {
                    return Some(hit);
                }
            } else if entry.file_name().to_string_lossy() == name {
                return Some(path);
            }
        }
        None
    }
    walk(root, name)
}

#[test]
fn create_in_the_checkout_writes_the_file_and_commits_nothing() {
    let root = repo("create-main");
    // something the operator staged by hand must survive the op untouched
    std::fs::write(root.join("b.txt"), "edited\n").unwrap();
    git(&root, &["add", "b.txt"]);
    assert_eq!(create_file_in(&root, "src/new.ts", "hi\n", false).unwrap(), "");
    assert_eq!(std::fs::read_to_string(root.join("src/new.ts")).unwrap(), "hi\n");
    assert_eq!(git(&root, &["log", "--format=%s"]).trim(), "base", "no new commit");
    assert!(git(&root, &["status", "--porcelain", "-uall"]).contains("?? src/new.ts"), "the file is untracked");
    assert_eq!(git(&root, &["diff", "--cached", "--name-only"]).trim(), "b.txt", "the index is left alone");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn delete_in_the_checkout_removes_the_file_without_committing() {
    let root = repo("delete-main");
    let trash = trash_bin("delete-main");
    assert_eq!(delete_file_in(&root, "a.txt", &trash, false).unwrap(), "");
    assert!(!root.join("a.txt").exists());
    assert_eq!(git(&root, &["log", "--format=%s"]).trim(), "base", "no new commit");
    assert!(git(&root, &["status", "--porcelain"]).contains(" D a.txt"), "the deletion waits unstaged");
    assert_eq!(std::fs::read_to_string(find_in(&trash, "a.txt").unwrap()).unwrap(), "alpha\n");
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&trash);
}

#[test]
fn rename_in_the_checkout_moves_the_file_without_committing() {
    let root = repo("rename-main");
    assert_eq!(rename_file_in(&root, "a.txt", "moved.txt", false).unwrap(), "");
    assert!(!root.join("a.txt").exists());
    assert_eq!(std::fs::read_to_string(root.join("moved.txt")).unwrap(), "alpha\n");
    assert_eq!(git(&root, &["log", "--format=%s"]).trim(), "base", "no new commit");
    let status = git(&root, &["status", "--porcelain"]);
    assert!(status.contains(" D a.txt"), "the old name's deletion is unstaged: {status}");
    assert!(status.contains("?? moved.txt"), "the new name is untracked: {status}");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn create_in_a_seat_worktree_stages_and_commits() {
    let root = repo("create-seat");
    let sha = create_file_in(&root, "src/new.ts", "hi\n", true).unwrap();
    assert!(!sha.is_empty());
    assert_eq!(sha, git(&root, &["rev-parse", "--short", "HEAD"]).trim());
    assert_eq!(git(&root, &["log", "-1", "--format=%s"]).trim(), "create src/new.ts in the app");
    assert_eq!(git(&root, &["status", "--porcelain"]).trim(), "", "seat work lands clean");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn delete_in_a_seat_worktree_commits_the_removal_and_keeps_the_trash_copy() {
    let root = repo("delete-seat");
    let trash = trash_bin("delete-seat");
    let sha = delete_file_in(&root, "a.txt", &trash, true).unwrap();
    assert!(!sha.is_empty());
    assert_eq!(git(&root, &["log", "-1", "--format=%s"]).trim(), "delete a.txt in the app");
    assert!(!root.join("a.txt").exists());
    assert_eq!(git(&root, &["show", "--format=", "--name-status", "HEAD"]).trim(), "D\ta.txt");
    assert_eq!(std::fs::read_to_string(find_in(&trash, "a.txt").unwrap()).unwrap(), "alpha\n");
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&trash);
}

#[test]
fn rename_in_a_seat_worktree_commits_the_rename() {
    let root = repo("rename-seat");
    let sha = rename_file_in(&root, "a.txt", "moved.txt", true).unwrap();
    assert!(!sha.is_empty());
    assert_eq!(git(&root, &["log", "-1", "--format=%s"]).trim(), "rename a.txt to moved.txt in the app");
    assert_eq!(git(&root, &["show", "--format=", "--name-status", "HEAD"]).trim(), "R100\ta.txt\tmoved.txt");
    assert_eq!(git(&root, &["status", "--porcelain"]).trim(), "", "both sides of the rename landed");
    let _ = std::fs::remove_dir_all(&root);
}

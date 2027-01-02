use super::*;
use std::collections::BTreeSet;
use std::time::Duration;

const LOCKS: &str = "GIT_OPTIONAL_LOCKS";

fn optional_locks(command: &std::process::Command) -> Option<String> {
    let found = command.get_envs().find(|(name, _)| *name == LOCKS)?;
    Some(found.1?.to_string_lossy().into_owned())
}

#[test]
fn a_read_takes_no_lock_and_a_change_keeps_gits_own_rules() {
    let dir = Path::new("/tmp");
    assert_eq!(optional_locks(&read(dir)).as_deref(), Some("0"));
    assert_eq!(optional_locks(read_io(dir).as_std()).as_deref(), Some("0"));
    assert_eq!(optional_locks(&change(dir)), None);
    assert_eq!(optional_locks(change_io(dir).as_std()), None);
}

#[test]
fn a_status_that_came_too_late_is_an_error_and_not_an_empty_list() {
    let tmp = std::env::temp_dir().join(format!("trantor-late-status-{}", std::process::id()));
    std::fs::create_dir_all(&tmp).unwrap();
    let made = change(&tmp).args(["init", "-q"]).output().unwrap();
    assert!(made.status.success());
    std::fs::write(tmp.join("new.txt"), "x").unwrap();
    assert_eq!(crate::files::git_status_map(&tmp).unwrap().len(), 1);
    let error = crate::files::git_status_map_within(&tmp, Duration::ZERO).unwrap_err();
    assert!(error.starts_with("Could not read the changes in"), "{error}");
    std::fs::remove_dir_all(&tmp).unwrap();
}

#[test]
fn a_change_says_what_it_does_and_where() {
    let dir = Path::new("/projects/demo");
    for (args, text) in [
        (&["commit", "-q", "-m", "stash"][..], "committing in demo"),
        (&["-c", "core.editor=true", "rebase", "--continue"], "rebasing in demo"),
        (&["restore", "--staged", "--", "a"], "unstaging in demo"),
        (&["restore", "--source=HEAD", "--staged", "--worktree", "--", "a"], "discarding changes in demo"),
        (&["stash", "push"], "changing stashes in demo"),
        (&["push", "-u", "--", "origin", "main"], "pushing in demo"),
    ] {
        assert_eq!(doing(dir, args), text);
    }
}

/// The production half of a source file: what stands before its inline tests.
fn production(source: &str) -> &str {
    let tests = source.match_indices("#[cfg(test)]\n").find(|(at, mark)| {
        let next = source[at + mark.len()..].lines().next().unwrap_or_default();
        next.ends_with("tests {")
    });
    tests.map_or(source, |(at, _)| &source[..at])
}

fn files_with(needle: &str) -> BTreeSet<String> {
    fn walk(dir: &Path, needle: &str, found: &mut BTreeSet<String>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if path.is_dir() {
                walk(&path, needle, found);
            } else if name.ends_with(".rs")
                && !name.ends_with("tests.rs")
                && production(&std::fs::read_to_string(&path).unwrap()).contains(needle)
            {
                found.insert(name);
            }
        }
    }
    let mut found = BTreeSet::new();
    walk(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), needle, &mut found);
    found
}

#[test]
fn every_git_call_says_whether_it_reads_or_changes() {
    let direct = files_with("Command::new(\"git\")");
    assert_eq!(direct, BTreeSet::from(["git_call.rs".to_string()]));
}

/// Everything here reads, except setup.rs and machine_flow.rs, where the person presses Cancel.
#[test]
fn only_reads_are_stopped() {
    let readers = [
        "ci_status.rs", "extensions.rs", "genesis_folder.rs", "git_pr.rs", "icon_find.rs",
        "local_servers.rs", "machine_flow.rs",
        "problems.rs", "remote_crew.rs", "remote_history.rs", "setup.rs",
        "trantor_cli.rs",
    ];
    assert_eq!(files_with("kill_on_drop(true)"), readers.map(str::to_string).into());
    let twice = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("src/extensions.rs"),
    ).unwrap();
    assert_eq!(twice.matches("kill_on_drop(true)").count(), 1, "only the inventory is a read");
    let genesis = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("src/genesis_folder.rs"),
    ).unwrap();
    assert_eq!(genesis.matches("kill_on_drop(true)").count(), 1, "only folder inspection is a read");
    let create = genesis.split("pub(crate) async fn create(").nth(1).unwrap()
        .split("pub(crate) fn message(").next().unwrap();
    assert!(!create.contains("timeout("), "project creation must run to completion");
    assert!(!create.contains(".kill("), "project creation must not be killed");
}

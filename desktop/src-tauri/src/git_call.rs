//! The only place this app starts git, so that every call says whether it reads or changes.
//! A read takes no lock, and may be stopped. A change is never stopped (#16846).
use std::path::Path;

/// Without this, `git status` and `git diff` take index.lock to refresh the index, and one that is
/// killed leaves the lock to block every later commit.
pub(crate) const NO_LOCKS: (&str, &str) = ("GIT_OPTIONAL_LOCKS", "0");

pub(crate) fn read(dir: &Path) -> std::process::Command {
    let mut command = std::process::Command::new("git");
    command.arg("-C").arg(dir).env(NO_LOCKS.0, NO_LOCKS.1);
    command
}

pub(crate) fn read_io(dir: &Path) -> tokio::process::Command {
    tokio::process::Command::from(read(dir))
}

pub(crate) fn change(dir: &Path) -> std::process::Command {
    let mut command = std::process::Command::new("git");
    command.arg("-C").arg(dir);
    command
}

pub(crate) fn change_io(dir: &Path) -> tokio::process::Command {
    tokio::process::Command::from(change(dir))
}

/// What a changing call is doing, for "Still ...".
pub(crate) fn doing(dir: &Path, args: &[&str]) -> String {
    let mut words = args.iter().copied();
    let mut verb = words.next().unwrap_or_default();
    while verb == "-c" {
        words.next();
        verb = words.next().unwrap_or_default();
    }
    let has = |flag: &str| args.contains(&flag);
    let what = match verb {
        "add" => "staging",
        "apply" => "applying a patch",
        "branch" => "changing branches",
        "cherry-pick" => "cherry-picking",
        "commit" => "committing",
        "fetch" => "fetching",
        "merge" => "merging",
        "push" => "pushing",
        "rebase" => "rebasing",
        "reset" => "undoing a commit",
        "restore" if has("--staged") && !has("--worktree") => "unstaging",
        "restore" | "rm" => "discarding changes",
        "revert" => "reverting",
        "stash" => "changing stashes",
        "switch" | "checkout" => "switching branches",
        _ => "running git",
    };
    let place = dir.file_name().map_or_else(|| dir.to_string_lossy(), |name| name.to_string_lossy());
    format!("{what} in {place}")
}

#[cfg(test)]
#[path = "git_call_tests.rs"]
mod tests;

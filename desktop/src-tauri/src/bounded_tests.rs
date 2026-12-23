use super::*;

const SHORT: Duration = Duration::from_secs(1);

fn sh(script: &str) -> Command {
    let mut command = Command::new("/bin/sh");
    command.args(["-c", script]);
    command
}

#[test]
fn an_answer_is_whole_and_keeps_its_status() {
    let script = "head -c 300000 /dev/zero; echo no >&2; exit 3";
    let out = sh(script).output_within(READ).unwrap();
    assert_eq!((out.stdout.len(), out.stderr.as_slice()), (300_000, b"no\n".as_slice()));
    assert_eq!(out.status.code(), Some(3));
    assert!(sh("exit 0").status_within(READ).unwrap().success());
}

#[test]
fn a_command_that_never_ends_is_killed_and_named_late() {
    let began = Instant::now();
    let error = sh("exec sleep 600").output_within(SHORT).unwrap_err();
    assert_eq!(error.to_string(), "no answer within 1 seconds");
    assert!(sh("exec sleep 600").status_within(SHORT).is_err());
    assert!(began.elapsed() < Duration::from_secs(60));
}

#[test]
fn a_change_outlives_every_limit_and_gives_its_real_result() {
    let began = Instant::now();
    let out = sh("sleep 2; echo done; exit 4").output_at_last("testing").unwrap();
    assert!(began.elapsed() >= SHORT);
    assert_eq!((out.stdout.as_slice(), out.status.code()), (b"done\n".as_slice(), Some(4)));
}

#[test]
fn a_pipe_kept_open_by_a_grandchild_does_not_wait_for_ever() {
    let began = Instant::now();
    assert!(sh("sleep 300 & echo done").output_within(SHORT).is_err());
    assert!(began.elapsed() < Duration::from_secs(60));
}

/// Async commands and startup only: none of these runs in a lane. bounded.rs has the one place
/// that waits for a change.
const ELSEWHERE: &[&str] = &[
    "bounded.rs", "code_attribution.rs", "graft_cli.rs", "identity_env.rs", "provider_accounts.rs", "update.rs",
];

fn waits_for_ever(source: &str) -> usize {
    let call = ".output()";
    source
        .match_indices(call)
        .map(|(at, _)| &source[at + call.len()..])
        .filter(|rest| {
            let statement = rest.split(';').next().unwrap_or_default();
            let test = [".unwrap()", ".expect("].iter().any(|t| rest.trim_start().starts_with(t));
            !test && !statement.contains(".await")
        })
        .count()
}

#[test]
fn no_blocking_call_is_left_without_a_limit() {
    fn walk(dir: &std::path::Path, found: &mut Vec<String>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(&path, found);
                continue;
            }
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if !name.ends_with(".rs") || name.ends_with("tests.rs") || ELSEWHERE.contains(&name.as_str()) {
                continue;
            }
            let count = waits_for_ever(&std::fs::read_to_string(&path).unwrap());
            if count > 0 {
                found.push(format!("{name}: {count}"));
            }
        }
    }
    assert_eq!(waits_for_ever("cmd.output()?; cmd.output().await?; timeout(t, cmd.output()).await"), 1);
    let mut found = Vec::new();
    walk(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut found);
    assert!(found.is_empty(), "{found:?}");
}

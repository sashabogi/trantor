//! "Check your setup" (#18803): the app's only way to `trantor doctor`'s setup rows.
use crate::hub::run_cli_json;

fn id_ok(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.starts_with(|c: char| c.is_ascii_alphabetic()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// The page may read the rows, or change one of them. Nothing else of the doctor is reachable from here.
fn setup_args(args: &[String]) -> Result<Vec<&str>, String> {
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    let allowed = match words.as_slice() {
        ["--setup", "--json"] => true,
        ["--fix" | "--allow" | "--undo", id, "--json"] => id_ok(id),
        ["--fix" | "--allow" | "--undo", id, "--value", "ask" | "auto", "--json"] => id_ok(id),
        _ => false,
    };
    if !allowed {
        return Err("This setup action is not known.".into());
    }
    Ok(std::iter::once("doctor").chain(words).collect())
}

#[tauri::command]
pub(crate) async fn setup_doctor(args: Vec<String>) -> Result<String, String> {
    run_cli_json(&setup_args(&args)?).await
}

#[cfg(test)]
mod tests {
    use super::setup_args;

    fn args(words: &[&str]) -> Result<Vec<String>, String> {
        let owned: Vec<String> = words.iter().map(|word| word.to_string()).collect();
        setup_args(&owned).map(|all| all.into_iter().map(str::to_string).collect())
    }

    #[test]
    fn the_page_reads_and_changes_single_rows() {
        assert_eq!(args(&["--setup", "--json"]).unwrap(), ["doctor", "--setup", "--json"]);
        assert_eq!(args(&["--fix", "plugin", "--json"]).unwrap(), ["doctor", "--fix", "plugin", "--json"]);
        assert_eq!(args(&["--undo", "wakeFree", "--json"]).unwrap(), ["doctor", "--undo", "wakeFree", "--json"]);
        assert_eq!(args(&["--fix", "handoff", "--value", "auto", "--json"]).unwrap(), ["doctor", "--fix", "handoff", "--value", "auto", "--json"]);
    }

    #[test]
    fn nothing_else_reaches_the_doctor() {
        for words in [&["--fix", "--json"][..], &["--json"], &["--fix", "--all", "--json"], &["--fix", "a b", "--json"], &["--fix", "handoff", "--value", "other", "--json"], &[]] {
            assert!(args(words).is_err(), "{words:?}");
        }
    }
}

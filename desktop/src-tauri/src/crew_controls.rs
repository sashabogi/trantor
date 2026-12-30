fn seat_arg(value: &str) -> bool {
    !value.is_empty() && !value.starts_with('-') && value.chars().all(|c| c.is_ascii_alphanumeric() || "-_:/.".contains(c))
}

fn allowed(args: &[String]) -> bool {
    let parts: Vec<&str> = args.iter().map(String::as_str).collect();
    match parts.as_slice() {
        ["balances", "--json"] | ["agent-settings", "status", "--json"] => true,
        ["up" | "down" | "seat-why", seat, "--json"] => seat_arg(seat),
        ["helper", "stop", pane, "--json"] => seat_arg(pane),
        ["up", seat, "--json", "--machine", machine] => seat_arg(seat) && seat_arg(machine),
        ["up", seat, "--json", "--difficulty", difficulty] => seat_arg(seat) && matches!(*difficulty, "easy" | "medium" | "hard"),
        ["up", seat, "--json", "--machine", machine, "--difficulty", difficulty] =>
            seat_arg(seat) && seat_arg(machine) && matches!(*difficulty, "easy" | "medium" | "hard"),
        ["swap", seat, replacement, "--json"] => seat_arg(seat) && seat_arg(replacement),
        ["map", "show", "--json"] | ["map", "show", "--quick", "--json"] | ["map", "make" | "update", "--yes", "--background", "--json"] => true,
        _ => false,
    }
}

#[tauri::command]
pub(crate) async fn workspace_cli(project: String, args: Vec<String>) -> Result<String, String> {
    if !allowed(&args) { return Err("Unsupported Workspace command".into()); }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    super::hub::run_cli_json_at(&refs, Some(&project)).await
}

fn machine_name(name: &str) -> bool {
    !name.trim().is_empty() && name.chars().count() <= 80 && !name.chars().any(char::is_control)
}

fn machine_allowed(args: &[String]) -> bool {
    let parts: Vec<&str> = args.iter().map(String::as_str).collect();
    match parts.as_slice() {
        ["machine", "list", "--json"] | ["machine", "list", "--tailnet", "--json"] => true,
        ["machine", "list", "--placement", "--project", project, "--json"] => seat_arg(project),
        ["machine", "remove", label, "--json"] | ["machine", "show", label, "--json"] | ["machine", "projects", "--for", label, "--json"] => seat_arg(label),
        ["machine", "projects", "--json"] => true,
        ["machine", "rename", label, "--name", name, "--json"] => seat_arg(label) && machine_name(name),
        ["machine", "add", "--name", name, "--ssh", ssh, "--device", device, "--json"] =>
            machine_name(name)
                && !ssh.is_empty() && !ssh.starts_with('-') && !device.is_empty(),
        _ => false,
    }
}

#[tauri::command]
pub(crate) async fn machine_cli(args: Vec<String>) -> Result<String, String> {
    if !machine_allowed(&args) { return Err("Unsupported machine command".into()); }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    super::hub::run_cli_json(&refs).await
}

#[cfg(test)]
mod tests {
    use super::*;
    fn accepts(args: &[&str]) -> bool { allowed(&args.iter().map(|s| s.to_string()).collect::<Vec<_>>()) }
    #[test]
    fn machine_commands_are_scoped_and_names_are_arguments() {
        let accepts_machine = |args: &[&str]| machine_allowed(&args.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert!(accepts_machine(&["machine", "list", "--tailnet", "--json"]));
        assert!(accepts_machine(&["machine", "add", "--name", "Julian's Studio", "--ssh", "julian@studio", "--device", "node-1", "--json"]));
        assert!(accepts_machine(&["machine", "remove", "Office-Mac", "--json"]));
        assert!(accepts_machine(&["machine", "show", "Office-Mac", "--json"]));
        assert!(accepts_machine(&["machine", "projects", "--json"]));
        assert!(accepts_machine(&["machine", "projects", "--for", "Office-Mac", "--json"]));
        assert!(accepts_machine(&["machine", "rename", "Office-Mac", "--name", "Julian's Studio", "--json"]));
        assert!(!accepts_machine(&["machine", "show", "--all", "--json"]));
        assert!(!accepts_machine(&["machine", "projects", "--for", "--all", "--json"]));
        assert!(!accepts_machine(&["machine", "rename", "Office-Mac", "--name", " ", "--json"]));
        assert!(!accepts_machine(&["machine", "self", "--json"]));
        assert!(!accepts_machine(&["machine", "remove", "--all", "--json"]));
        assert!(!accepts_machine(&["machine", "list", "--placement", "--project", "--all", "--json"]));
        assert!(accepts(&["up", "codex", "--json", "--machine", "Office-Mac"]));
        assert!(!accepts(&["swap", "kimi", "codex", "--json", "--machine", "Office-Mac"]));
    }
    #[test]
    fn only_scoped_crew_commands() {
        assert!(accepts(&["map", "show", "--json"]));
        assert!(accepts(&["map", "show", "--quick", "--json"]));
        assert!(!accepts(&["map", "quote", "--json"]));
        assert!(accepts(&["map", "make", "--yes", "--background", "--json"]));
        assert!(accepts(&["map", "update", "--yes", "--background", "--json"]));
        assert!(!accepts(&["map", "make", "--json"]));
        assert!(!accepts(&["map", "show", "--project", "other", "--json"]));
        assert!(!accepts(&["map", "remove", "--yes", "--background", "--json"]));
        assert!(accepts(&["helper", "stop", "w1:p2", "--json"]));
        assert!(!accepts(&["helper", "run", "anything", "--json"]));
        assert!(!accepts(&["helper", "stop", "--all", "--json"]));
        assert!(accepts(&["up", "codex", "--json", "--difficulty", "hard"]));
        assert!(accepts(&["up", "codex", "--json", "--machine", "buildbox", "--difficulty", "easy"]));
        assert!(accepts(&["up", "codex", "--json", "--machine", "here", "--difficulty", "medium"]));
        assert!(!accepts(&["up", "codex", "--json", "--machine", "--all"]));
        assert!(!accepts(&["up", "codex", "--json", "--difficulty", "--all"]));
        assert!(!accepts(&["down", "codex", "--json", "--difficulty", "easy"]));
        assert!(accepts(&["down", "glm", "--json"]));
        assert!(accepts(&["swap", "kimi", "glm:zai-coding-plan", "--json"]));
        assert!(!accepts(&["down", "--json"]));
        assert!(!accepts(&["down", "--all", "--json"]));
        assert!(!accepts(&["up", "glm;touch /tmp/no", "--json"]));
    }
}

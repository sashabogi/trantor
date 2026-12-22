use super::*;

struct Fake {
    calls: Mutex<Vec<(Vec<String>, Option<PathBuf>)>>,
    replies: Mutex<VecDeque<Result<CommandOutput, String>>>,
    briefs: Mutex<Vec<PathBuf>>,
    begun: Mutex<Vec<(String, String)>>,
}
impl Fake {
    fn new(replies: Vec<Result<CommandOutput, String>>) -> Self {
        Self { calls: Mutex::new(vec![]), replies: Mutex::new(replies.into()), briefs: Mutex::new(vec![]), begun: Mutex::new(vec![]) }
    }
}
impl ProjectRunner for Fake {
    fn begin(&self, project: &str, pane: &str) { self.begun.lock().unwrap().push((project.into(), pane.into())); }
    fn machine(&self) -> String { "mac-a".into() }
    fn root(&self) -> PathBuf { PathBuf::from("/local projects") }
    fn checkout(&self, project: &str) -> Option<PathBuf> {
        (project != "missing").then(|| self.root().join(project))
    }
    fn brief_root(&self) -> PathBuf {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.agent-bus-out/remote-start");
        std::fs::create_dir_all(&root).unwrap();
        root
    }
    async fn run(&self, args: &[String], cwd: Option<&Path>, _: &str) -> Result<CommandOutput, String> {
        if let Some(at) = args.iter().position(|a| a == "--brief") {
            let path = PathBuf::from(&args[at + 1]);
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "Build a garden planner");
            self.briefs.lock().unwrap().push(path);
        }
        self.calls.lock().unwrap().push((args.to_vec(), cwd.map(Path::to_path_buf)));
        self.replies.lock().unwrap().pop_front().expect("unexpected command")
    }
}
fn prompt() -> Value {
    json!({"kind":"crew","action":"start","project":"garden","machine":"mac-a",
        "permissions":"ask","brief":"Build a garden planner","dir":"/phone/path","cwd":"/phone/path"})
}
fn output(success: bool) -> Result<CommandOutput, String> {
    Ok(CommandOutput { success, stdout: "created".into(), stderr: String::new() })
}

#[tokio::test]
async fn valid_start_creates_then_opens_using_local_root_and_removes_brief() {
    let runner = Fake::new(vec![output(true), output(true)]);
    let result = start_project(&prompt(), &AtomicBool::new(true), &runner, &ClaimExecution::default()).await;
    assert_eq!(result["outcome"], "done");
    let calls = runner.calls.lock().unwrap();
    assert_eq!(&calls[0].0[..6], ["new","garden","--dir","/local projects","--permissions","ask"]);
    assert_eq!(calls[0].1, None);
    assert_eq!(calls[1], (vec!["open".into(), "garden".into()], Some(PathBuf::from("/local projects/garden"))));
    assert_eq!(runner.briefs.lock().unwrap().len(), 1);
    assert!(!runner.briefs.lock().unwrap()[0].exists());
}

#[tokio::test]
async fn bypass_and_invalid_names_never_execute() {
    let runner = Fake::new(vec![]);
    for (field, value) in [
        ("permissions", json!("bypass")), ("permissions", Value::Null),
        ("project", json!("../escape")), ("project", json!("--help")),
        ("project", json!("")), ("project", json!("a".repeat(81))),
        ("project", json!("name/child")), ("project", json!("é")),
        ("machine", json!("other-mac")), ("machine", Value::Null),
        ("brief", json!(4)), ("brief", json!("é".repeat(1024 * 1024 + 1))),
        ("adopt", json!("true")), ("source", json!("https://example.com/repo")),
    ] {
        let mut p = prompt(); p[field] = value;
        assert_eq!(start_project(&p, &AtomicBool::new(true), &runner, &ClaimExecution::default()).await["outcome"], "failed");
    }
    assert!(runner.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn failure_and_timeout_remove_brief_and_creation_failure_does_not_open() {
    for replies in [vec![output(false)], vec![Err("timeout".into())], vec![output(true), output(false)], vec![output(true), Err("timeout".into())]] {
        let count = replies.len();
        let runner = Fake::new(replies);
        assert_eq!(start_project(&prompt(), &AtomicBool::new(true), &runner, &ClaimExecution::default()).await["outcome"], "failed");
        assert_eq!(runner.calls.lock().unwrap().len(), count);
        assert!(!runner.briefs.lock().unwrap()[0].exists());
    }
}

#[tokio::test]
async fn disabled_or_lost_claim_never_executes() {
    let runner = Fake::new(vec![]);
    let execution = ClaimExecution::default();
    execution.cancel_before_start();
    assert_eq!(start_project(&prompt(), &AtomicBool::new(true), &runner, &execution).await["outcome"], "failed");
    assert_eq!(start_project(&prompt(), &AtomicBool::new(false), &runner, &ClaimExecution::default()).await["outcome"], "failed");
    assert!(runner.calls.lock().unwrap().is_empty());
}

#[test]
fn source_and_adopt_are_validated_without_accepting_flags() {
    let mut p = prompt();
    p.as_object_mut().unwrap().remove("brief");
    p["source"] = json!("https://example.com/repo");
    p["adopt"] = json!(true);
    let (args, brief) = arguments(&p, "mac-a", Path::new("/local projects")).unwrap();
    assert_eq!(&args[6..], ["--from", "https://example.com/repo", "--adopt"]);
    assert!(brief.is_empty());
    for source in [json!("--permissions=bypass"), json!(" "), json!(3), Value::Null] {
        p["source"] = source;
        assert!(arguments(&p, "mac-a", Path::new("/local projects")).is_err());
    }
}

fn existing_prompt() -> Value {
    json!({"kind":"crew","action":"start","project":"garden","machine":"mac-a",
        "permissions":"ask","existing":true,"dir":"/phone/path","cwd":"/phone/path"})
}

#[tokio::test]
async fn existing_start_skips_creation_and_opens_local_checkout_in_ask_mode() {
    for success in [true, false] {
        let runner = Fake::new(vec![output(success)]);
        let result = start_project(&existing_prompt(), &AtomicBool::new(true), &runner, &ClaimExecution::default()).await;
        assert_eq!(result["outcome"], if success { "done" } else { "failed" });
        assert_eq!(runner.calls.lock().unwrap().as_slice(), &[(
            vec!["open".into(), "garden".into(), "--permissions".into(), "ask".into()],
            Some(PathBuf::from("/local projects/garden")),
        )]);
        assert!(runner.briefs.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn existing_start_rejects_creation_fields_and_missing_local_checkout() {
    let runner = Fake::new(vec![]);
    for (field, value) in [
        ("permissions", json!("bypass")), ("existing", json!("yes")),
        ("brief", json!("not creation")), ("source", json!("https://example.com/repo")),
    ] {
        let mut p = existing_prompt(); p[field] = value;
        assert_eq!(start_project(&p, &AtomicBool::new(true), &runner, &ClaimExecution::default()).await["outcome"], "failed");
    }
    let mut missing = existing_prompt(); missing["project"] = json!("missing");
    let result = start_project(&missing, &AtomicBool::new(true), &runner, &ClaimExecution::default()).await;
    assert_eq!(result["outcome"], "failed");
    assert!(result["error"].as_str().unwrap().contains("not registered on this Mac"));
    assert!(runner.calls.lock().unwrap().is_empty());
}

struct StartHub {
    replies: Mutex<VecDeque<Value>>,
    paths: Mutex<Vec<String>>,
}
impl Hub for StartHub {
    async fn request(&self, _: &str, path: &str, _: Option<Value>) -> Result<(u16, Value), String> {
        self.paths.lock().unwrap().push(path.into());
        Ok((200, self.replies.lock().unwrap().pop_front().expect("unexpected hub call")))
    }
}

#[tokio::test]
async fn unhosted_start_claim_reaches_execution_and_revalidates_claimed_permissions() {
    for permissions in ["ask", "bypass"] {
        let mut queued = prompt();
        queued["id"] = json!(72);
        let mut claimed = queued.clone();
        claimed["permissions"] = json!(permissions);
        let hub = StartHub {
            replies: Mutex::new(vec![json!({"prompts":[queued]}), json!({"prompt":claimed})].into()),
            paths: Mutex::new(vec![]),
        };
        let runner = Fake::new(if permissions == "ask" { vec![output(true), output(true)] } else { vec![] });
        let on = AtomicBool::new(true);
        let runner = &runner;
        let on = &on;
        let result = unhosted_start_claim(&hub, "desktop", "garden", json!(72), on, "mac-a",
            |p, execution| async move { start_project(&p, on, runner, &execution).await }
        ).await.unwrap().unwrap();
        assert_eq!(result["outcome"], if permissions == "ask" { "done" } else { "failed" });
        assert_eq!(runner.calls.lock().unwrap().len(), if permissions == "ask" { 2 } else { 0 });
        assert_eq!(hub.paths.lock().unwrap().len(), 2);
    }
}

#[tokio::test]
async fn unhosted_existing_start_reaches_open_without_a_create_reply() {
    let mut queued = existing_prompt(); queued["id"] = json!(73);
    let hub = StartHub {
        replies: Mutex::new(vec![json!({"prompts":[queued.clone()]}), json!({"prompt":queued})].into()),
        paths: Mutex::new(vec![]),
    };
    let runner = Fake::new(vec![output(true)]);
    let on = AtomicBool::new(true);
    let runner = &runner;
    let on = &on;
    let result = unhosted_start_claim(&hub, "desktop", "garden", json!(73), on, "mac-a",
        |p, execution| async move { start_project(&p, on, runner, &execution).await }
    ).await.unwrap().unwrap();
    assert_eq!(result["outcome"], "done");
    assert_eq!(runner.calls.lock().unwrap().len(), 1);
    assert_eq!(hub.paths.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn unhosted_non_start_or_other_machine_is_not_claimed() {
    for (field, value) in [("action", "up"), ("kind", "answer"), ("machine", "mac-b"), ("machine", "")] {
        let mut queued = prompt(); queued["id"] = json!(72); queued[field] = json!(value);
        let hub = StartHub {
            replies: Mutex::new(vec![json!({"prompts":[queued]})].into()),
            paths: Mutex::new(vec![]),
        };
        let result = unhosted_start_claim(&hub, "desktop", "garden", json!(72), &AtomicBool::new(true), "mac-a",
            |_, _| async { panic!("must not execute") }
        ).await.unwrap();
        assert!(result.is_none());
        assert_eq!(hub.paths.lock().unwrap().len(), 1);
    }
}

// #17663: the hub's own starts open at the project's saved level; nothing a phone sends can.
#[test]
fn only_an_existing_project_with_the_hub_flag_opens_at_its_own_level() {
    let root = Path::new("/projects");
    let args = |prompt: &Value| arguments(prompt, prompt["machine"].as_str().unwrap(), root).unwrap().0;
    let mut prompt = existing_prompt();
    assert!(args(&prompt).ends_with(&["--permissions".to_string(), "ask".to_string()]));
    prompt["ownPermissions"] = json!("true");
    assert!(args(&prompt).contains(&"ask".to_string()));
    prompt["ownPermissions"] = json!(true);
    assert_eq!(args(&prompt)[0], "open");
    assert_eq!(args(&prompt).len(), 2);
    prompt["existing"] = json!(false);
    assert!(args(&prompt).contains(&"ask".to_string()));
}

// #17663: without a first message the session opened, held its tickets and sat idle.
#[tokio::test]
async fn a_session_opened_for_tickets_is_told_to_begin_and_a_phone_start_is_not() {
    let opened = || Ok(CommandOutput { success: true, stdout: "herdr:w4A/w4A:p1\n".into(), stderr: "note".into() });
    for (own, expected) in [(true, vec![("garden".to_string(), "w4A:p1".to_string())]), (false, vec![])] {
        let mut prompt = existing_prompt();
        prompt["project"] = json!("garden");
        prompt["ownPermissions"] = json!(own);
        let runner = Fake::new(vec![opened()]);
        let result = start_project(&prompt, &AtomicBool::new(true), &runner, &ClaimExecution::default()).await;
        assert_eq!(result["outcome"], "done");
        assert_eq!(*runner.begun.lock().unwrap(), expected);
    }
    assert_eq!(opened_pane("herdr:w4A/--bad"), None);
    assert_eq!(opened_pane("surface:3"), None);
}

use super::*;
use std::sync::Mutex;

struct FakeHub {
    claim: (u16, Value),
    calls: Mutex<Vec<(String, Value)>>,
}

impl Hub for FakeHub {
    async fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Result<(u16, Value), String> {
        assert_eq!(method, "POST");
        let body = body.unwrap();
        self.calls
            .lock()
            .unwrap()
            .push((path.to_owned(), body.clone()));
        match path {
            "/phone/history/claim" => {
                assert_eq!(body, json!({"id":"q"}));
                Ok(self.claim.clone())
            }
            "/phone/history/answer" => Ok((200, json!({"ok":true}))),
            _ => panic!("unexpected route"),
        }
    }
}

fn cli(script: &str) -> Command {
    let mut cmd = Command::new("node");
    cmd.args(["-e", script, "--"]);
    cmd
}

async fn ask(mut request: Value, command: impl FnOnce() -> Command, timeout: Duration) -> Value {
    request["id"] = json!("q");
    request["project"] = json!("closed");
    let hub = FakeHub {
        claim: (200, json!({"ok":true, "request":request})),
        calls: Mutex::default(),
    };
    answer(
        &hub,
        "closed",
        "q",
        &AtomicBool::new(true),
        command,
        timeout,
    )
    .await;
    let mut calls = hub.calls.into_inner().unwrap();
    assert_eq!(calls.len(), 2);
    let (path, body) = calls.pop().unwrap();
    assert_eq!(path, "/phone/history/answer");
    assert_eq!(body["id"], "q");
    assert!(body.to_string().len() < 256 * 1024);
    body
}

#[tokio::test]
async fn lost_claim_and_old_hub_never_run_a_command_or_post() {
    for status in [409, 404, 403] {
        let hub = FakeHub {
            claim: (status, json!({})),
            calls: Mutex::default(),
        };
        answer(
            &hub,
            "closed",
            "q",
            &AtomicBool::new(true),
            || panic!("no claim"),
            CLI_TIMEOUT,
        )
        .await;
        assert_eq!(hub.calls.into_inner().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn only_matching_read_claims_can_launch_the_cli() {
    for request in [
        json!({"id":"q","project":"closed","op":"forget"}),
        json!({"id":"other","project":"closed","op":"list"}),
        json!({"id":"q","project":"other","op":"list"}),
    ] {
        let hub = FakeHub {
            claim: (200, json!({"request":request})),
            calls: Mutex::default(),
        };
        answer(
            &hub,
            "closed",
            "q",
            &AtomicBool::new(true),
            || panic!("invalid claim"),
            CLI_TIMEOUT,
        )
        .await;
        assert_eq!(
            hub.calls.into_inner().unwrap()[1].1,
            json!({"id":"q","status":"no-answer"})
        );
    }
}

#[tokio::test]
async fn passes_literal_dash_query_as_one_arg_and_preserves_cold_index() {
    let body = ask(json!({"op":"search","query":"--help $(false) '","limit":9}), || cli(r#"
        const expected = ["history","search","--project","closed","--limit","9","--json","--query=--help $(false) '"];
        if (JSON.stringify(process.argv.slice(1)) !== JSON.stringify(expected)) process.exit(1);
        console.log(JSON.stringify({hits:[],total:0,chats:0,indexing:true,done:3,of:7}));
    "#), CLI_TIMEOUT).await;
    assert_eq!(
        body["answer"],
        json!({"hits":[],"total":0,"chats":0,"indexing":true,"done":3,"of":7})
    );
}

#[tokio::test]
async fn list_cursor_and_disabled_history_reach_the_phone() {
    let body = ask(json!({"op":"list","before":"cursor"}), || cli(r#"
        if (process.argv.slice(1).join(" ") !== "history list --project closed --limit 50 --json --before cursor") process.exit(1);
        console.log(JSON.stringify({enabled:false,message:"History is off (history.enabled=false)."}));
    "#), CLI_TIMEOUT).await;
    assert_eq!(body["answer"]["enabled"], false);
}

#[tokio::test]
async fn show_keeps_whole_turns_nearest_the_requested_one() {
    let body = ask(json!({"op":"show","chat":"c","around":4}), || cli(r#"
        if (process.argv.slice(1).join(" ") !== "history show --project closed --limit 100 --json --chat c --around 4") process.exit(1);
        const turns = [1,2,3,4,5].map(turn => ({turn,role:"agent",at:"now",text:"😀".repeat(21000)}));
        console.log(JSON.stringify({chat:"c",total:5,turns,indexing:false,done:1,of:1}));
    "#), CLI_TIMEOUT).await;
    assert_eq!(body["answer"]["total"], 5);
    let turns = body["answer"]["turns"].as_array().unwrap();
    assert_eq!(
        turns
            .iter()
            .map(|r| r["turn"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        [3, 4, 5]
    );
    assert!(turns
        .iter()
        .all(|r| r["text"].as_str().unwrap().chars().count() == 21000));
}

#[tokio::test]
async fn oversized_turn_and_oversized_list_get_no_answer() {
    let show = ask(json!({"op":"show","chat":"c"}), || cli(r#"
        console.log(JSON.stringify({chat:"c",total:1,indexing:false,done:1,of:1,turns:[{turn:1,text:"x".repeat(270000)}]}));
    "#), CLI_TIMEOUT).await;
    assert_eq!(show, json!({"id":"q","status":"no-answer"}));
    let list = ask(
        json!({"op":"list"}),
        || cli("console.log('x'.repeat(300000))"),
        CLI_TIMEOUT,
    )
    .await;
    assert_eq!(list, json!({"id":"q","status":"no-answer"}));
}

#[tokio::test]
async fn missing_old_or_crashed_cli_reveals_no_diagnostics() {
    for command in [
        Command::new("/nonexistent/trantor"),
        cli("console.log('usage: old CLI')"),
        cli("console.error('private'); process.exit(1)"),
    ] {
        let body = ask(
            json!({"op":"search","query":"private"}),
            || command,
            CLI_TIMEOUT,
        )
        .await;
        assert_eq!(body, json!({"id":"q","status":"no-answer"}));
    }
}

#[tokio::test]
async fn slow_cli_is_stopped_and_reports_no_answer() {
    let body = ask(
        json!({"op":"list"}),
        || cli("setTimeout(() => {}, 10000)"),
        Duration::from_millis(300),
    )
    .await;
    assert_eq!(body, json!({"id":"q","status":"no-answer"}));
}

#[test]
fn rejects_bad_project_names_and_flag_injection() {
    assert!(valid_project("alpha.2-beta"));
    for name in ["", "--help", "../escape", "a..b", "with space"] {
        assert!(!valid_project(name));
    }
    assert!(argv("alpha", &json!({"op":"show","chat":"--help"})).is_none());
    assert!(argv("alpha", &json!({"op":"list","limit":51})).is_none());
}

#[tokio::test]
async fn simultaneous_questions_run_at_most_two_commands() {
    use std::cell::Cell;
    let running = Cell::new(0);
    let read = || async {
        let body = ask(json!({"op":"list"}), || {
            running.set(running.get() + 1);
            assert!(running.get() <= 2);
            cli(r#"setTimeout(() => console.log(JSON.stringify({chats:[],total:0,next:null,indexing:false,done:1,of:1})), 80)"#)
        }, CLI_TIMEOUT).await;
        running.set(running.get() - 1);
        assert_eq!(body["answer"]["chats"], json!([]));
    };
    tokio::join!(read(), read(), read(), read());
}

#[tokio::test]
async fn forget_deletes_only_the_selected_project_and_checks_the_receipt() {
    let cmd = cli(r#"
        if (process.argv.slice(1).join(" ") !== "history forget --project alpha --json") process.exit(1);
        console.log(JSON.stringify({forgotten:3}));
    "#);
    assert!(forget(cmd, "alpha").await.is_ok());
    assert!(forget(cli("console.log('usage')"), "alpha").await.is_err());
    assert!(history_forget("--help".into()).await.is_err());
}

#[tokio::test]
async fn local_search_uses_the_shared_literal_args_and_preserves_progress() {
    let result = search("alpha", "--help $(false) '", Some(9), || cli(r#"
        const expected = ["history","search","--project","alpha","--limit","9","--json","--query=--help $(false) '"];
        if (JSON.stringify(process.argv.slice(1)) !== JSON.stringify(expected)) process.exit(1);
        console.log(JSON.stringify({hits:[],total:0,chats:0,indexing:true,done:3,of:7}));
    "#), CLI_TIMEOUT).await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&result).unwrap(),
        json!({"hits":[],"total":0,"chats":0,"indexing":true,"done":3,"of":7}));
}

#[tokio::test]
async fn local_search_has_no_phone_permission_gate() {
    let on = AtomicBool::new(false);
    answer(&FakeHub { claim: (200, json!({})), calls: Mutex::default() },
        "alpha", "q", &on, || panic!("phone is off"), CLI_TIMEOUT).await;
    let result = search("alpha", "words", None, || cli(r#"
        console.log(JSON.stringify({hits:[],total:0,chats:0,indexing:false,done:1,of:1}));
    "#), CLI_TIMEOUT).await;
    assert!(result.is_ok());
}

#[tokio::test]
async fn local_search_rejects_invalid_inputs_without_starting_a_process() {
    for (project, query, limit) in [("--help", "words", 10), ("alpha", " ", 10),
        ("alpha", "words", 0), ("alpha", "words", 51)] {
        assert!(search(project, query, Some(limit), || panic!("invalid input"), CLI_TIMEOUT).await.is_err());
    }
}

#[tokio::test]
async fn local_search_bounds_output_and_time_and_hides_cli_failures() {
    for script in ["console.log('x'.repeat(300000))", "console.log('usage')",
        "console.error('private'); process.exit(1)", "console.log('{}')",
        "setTimeout(() => {}, 10000)"] {
        let result = search("alpha", "words", None, || cli(script), Duration::from_millis(300)).await;
        assert_eq!(result.unwrap_err(), "The conversations could not be searched.");
    }
}

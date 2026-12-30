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

async fn ask(request: Value, command: impl FnMut() -> Command, timeout: Duration) -> Value {
    // Independent tests must not spend their CLI deadline waiting on another test.
    ask_with_reads(request, command, timeout, &Semaphore::new(2)).await
}

async fn ask_with_reads(
    mut request: Value,
    command: impl FnMut() -> Command,
    timeout: Duration,
    reads: &Semaphore,
) -> Value {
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
        reads,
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
            &Semaphore::new(2),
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
            &Semaphore::new(2),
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
        let mut command = Some(command);
        let body = ask(
            json!({"op":"search","query":"private"}),
            || command.take().expect("failed command must not retry"),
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
    let reads = Semaphore::new(2);
    let read = || async {
        let body = ask_with_reads(json!({"op":"list"}), || {
            running.set(running.get() + 1);
            assert!(running.get() <= 2);
            cli(r#"setTimeout(() => console.log(JSON.stringify({chats:[],total:0,next:null,indexing:false,done:1,of:1})), 80)"#)
        }, CLI_TIMEOUT, &reads).await;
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
    "#), CLI_TIMEOUT, &Semaphore::new(2)).await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&result).unwrap(),
        json!({"hits":[],"total":0,"chats":0,"indexing":true,"done":3,"of":7}));
}

#[tokio::test]
async fn local_search_has_no_phone_permission_gate() {
    let on = AtomicBool::new(false);
    answer(&FakeHub { claim: (200, json!({})), calls: Mutex::default() },
        "alpha", "q", &on, || panic!("phone is off"), CLI_TIMEOUT, &Semaphore::new(2)).await;
    let result = search("alpha", "words", None, || cli(r#"
        console.log(JSON.stringify({hits:[],total:0,chats:0,indexing:false,done:1,of:1}));
    "#), CLI_TIMEOUT, &Semaphore::new(2)).await;
    assert!(result.is_ok());
}

#[tokio::test]
async fn local_search_rejects_invalid_inputs_without_starting_a_process() {
    for (project, query, limit) in [("--help", "words", 10), ("alpha", " ", 10),
        ("alpha", "words", 0), ("alpha", "words", 51)] {
        assert!(search(project, query, Some(limit), || panic!("invalid input"), CLI_TIMEOUT, &Semaphore::new(2)).await.is_err());
    }
}

#[tokio::test]
async fn local_search_bounds_output_and_time_and_hides_cli_failures() {
    for script in ["console.log('x'.repeat(300000))", "console.log('usage')",
        "console.error('private'); process.exit(1)", "console.log('{}')",
        "setTimeout(() => {}, 10000)"] {
        let result = search("alpha", "words", None, || cli(script), Duration::from_millis(300), &Semaphore::new(2)).await;
        assert_eq!(result.unwrap_err(), "The conversations could not be searched.");
    }
}

#[test]
fn own_history_filter_is_opt_in_for_lists_and_searches_only() {
    for op in ["list", "search"] {
        let mut request = json!({"op":op,"query":"amber"});
        let legacy = argv("harbor", &request).unwrap();
        assert!(!legacy.iter().any(|arg| arg == "--exclude-seats"));
        request["excludeSeats"] = json!(false);
        assert_eq!(argv("harbor", &request).unwrap(), legacy);
        request["excludeSeats"] = json!(true);
        let mut filtered = legacy;
        filtered.push("--exclude-seats".into());
        assert_eq!(argv("harbor", &request).unwrap(), filtered);
    }
    let show = json!({"op":"show","chat":"codex:own","excludeSeats":true});
    assert!(!argv("harbor", &show).unwrap().iter().any(|arg| arg == "--exclude-seats"));
}

#[tokio::test]
async fn claimed_own_history_question_passes_filter_to_cli() {
    for op in ["list", "search"] {
        let body = ask(
            json!({"op":op,"query":"amber","excludeSeats":true}),
            || cli(r#"
                if (!process.argv.includes('--exclude-seats')) process.exit(7);
                const list = process.argv.includes('list');
                console.log(JSON.stringify({
                    ...(list ? {chats:[],next:null} : {hits:[],chats:0}),
                    total:0,indexing:false,done:0,of:0
                }));
            "#),
            Duration::from_secs(5),
        ).await;
        assert_eq!(body["answer"]["total"], 0);
        assert!(body.get("status").is_none());
    }
}

const OLD_HISTORY_USAGE: &str = "History command failed. Check its arguments, local store access, and SQLite availability. trantor history list|show|search|forget --project <name> [--chat <id>] [--query <words>] [--around <turn>] [--limit n] [--before cursor] --json";

#[tokio::test]
async fn old_cli_option_refusal_retries_list_and_search_once() {
    use std::cell::Cell;
    for op in ["list", "search"] {
        let attempts = Cell::new(0);
        let script = format!(r#"
            if (process.argv.includes('--exclude-seats')) {{
                console.error({}); process.exit(1);
            }}
            const expected = ['history',{},'--project','closed','--limit','7','--json'];
            if ({} === 'search') expected.push('--query=--amber');
            else expected.push('--before','cursor');
            if (JSON.stringify(process.argv.slice(1)) !== JSON.stringify(expected)) process.exit(8);
            const page = process.argv.includes('list') ? {{chats:[],next:null}} : {{hits:[],chats:0}};
            console.log(JSON.stringify({{...page,total:0,indexing:false,done:0,of:0}}));
        "#, json!(OLD_HISTORY_USAGE), json!(op), json!(op));
        let body = ask(json!({"op":op,"query":"--amber","before":"cursor","limit":7,"excludeSeats":true}), || {
            attempts.set(attempts.get() + 1);
            cli(&script)
        }, CLI_TIMEOUT).await;
        assert_eq!(attempts.get(), 2);
        assert_eq!(body["answer"]["total"], 0);
    }
}

#[tokio::test]
async fn cli_failures_and_timeouts_never_retry_the_filter() {
    use std::cell::Cell;
    let old = json!(OLD_HISTORY_USAGE);
    for script in [
        "console.error('database unavailable'); process.exit(1)".to_owned(),
        format!("console.error({old} + ' [--exclude-seats]'); process.exit(1)"),
        format!("console.error({old}); process.exit(2)"),
        format!("console.error({old}); console.log('partial'); process.exit(1)"),
        format!("console.error({old}); setTimeout(() => {{}}, 10000)"),
        "console.log('invalid JSON')".to_owned(),
        "console.error('x'.repeat(100000)); process.exit(1)".to_owned(),
    ] {
        let attempts = Cell::new(0);
        let body = ask(json!({"op":"list","excludeSeats":true}), || {
            attempts.set(attempts.get() + 1);
            cli(&script)
        }, Duration::from_millis(500)).await;
        assert_eq!(attempts.get(), 1, "script: {script}");
        assert_eq!(body, json!({"id":"q","status":"no-answer"}), "script: {script}");
    }
}

#[tokio::test]
async fn legacy_retry_cannot_repeat_or_reset_the_deadline() {
    use std::cell::Cell;
    for slow in [false, true] {
        let attempts = Cell::new(0);
        let body = ask(json!({"op":"search","query":"amber","excludeSeats":true}), || {
            let attempt = attempts.get() + 1;
            attempts.set(attempt);
            assert!(attempt <= 2);
            if !slow || attempt == 1 {
                cli(&format!("setTimeout(() => {{ console.error({}); process.exit(1); }}, {})",
                    json!(OLD_HISTORY_USAGE), if slow { 600 } else { 0 }))
            } else {
                cli("setTimeout(() => console.log(JSON.stringify({hits:[],total:0,chats:0,indexing:false,done:0,of:0})), 600)")
            }
        }, Duration::from_millis(1100)).await;
        assert_eq!(attempts.get(), 2);
        assert_eq!(body, json!({"id":"q","status":"no-answer"}));
    }
}

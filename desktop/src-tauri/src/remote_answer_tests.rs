use super::*;
use std::cell::{Cell, RefCell};
use std::sync::atomic::AtomicU64;

thread_local! { static ELAPSED: Cell<Duration> = const { Cell::new(Duration::ZERO) }; }
fn now() -> Instant {
    static START: OnceLock<Instant> = OnceLock::new();
    *START.get_or_init(Instant::now) + ELAPSED.with(Cell::get)
}
fn pause(duration: Duration) { ELAPSED.with(|elapsed| elapsed.set(elapsed.get() + duration)); }

const SCREEN: &str = "Proceed?\n❯ 1. Yes\n  2. No\nEnter to confirm · Esc to cancel";
struct FakeTerminal {
    scrolls: RefCell<VecDeque<Result<u64, String>>>,
    screens: RefCell<VecDeque<Result<String, String>>>,
    statuses: RefCell<VecDeque<Option<bool>>>,
    sent: RefCell<Vec<String>>,
    late: Cell<Option<&'static str>>,
    until: Cell<Duration>,
    on_read: RefCell<Option<Box<dyn Fn()>>>,
}
impl Default for FakeTerminal {
    fn default() -> Self {
        Self { scrolls: RefCell::new(VecDeque::new()), screens: RefCell::new(VecDeque::new()),
            statuses: RefCell::new(VecDeque::new()), sent: RefCell::new(Vec::new()),
            late: Cell::new(None), until: Cell::new(Duration::ZERO), on_read: RefCell::new(None) }
    }
}
impl FakeTerminal {
    fn late(&self, kind: &str) -> bool {
        if let Some(on_read) = self.on_read.borrow().as_ref() { on_read(); }
        self.late.get() == Some(kind) && ELAPSED.with(Cell::get) < self.until.get()
    }
}
impl Terminal for FakeTerminal {
    fn scroll(&self) -> Result<u64, String> {
        if self.late("scroll") { return Err("late".into()); }
        self.scrolls.borrow_mut().pop_front().unwrap_or(Ok(0))
    }
    fn screen(&self) -> Result<String, String> {
        if self.late("screen") { return Err("late".into()); }
        self.screens.borrow_mut().pop_front().unwrap_or_else(|| Ok(SCREEN.into()))
    }
    fn blocked(&self) -> Option<bool> {
        if self.late("status") { return None; }
        self.statuses.borrow_mut().pop_front().unwrap_or(Some(true))
    }
    fn send_text(&self, keys: &str) -> Result<(), String> { self.sent.borrow_mut().push(keys.into()); Ok(()) }
    fn type_answer(&self, keys: &str) -> Result<(), String> { self.send_text(keys) }
    fn press(&self, keys: &[&'static str]) -> Result<(), String> { self.send_text(&keys.join(" ")) }
}

struct Fixture { dir: PathBuf, check: session_check::Check, execution: ClaimExecution }
impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        ELAPSED.with(|elapsed| elapsed.set(Duration::ZERO));
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent-bus-out")
            .join(format!("phone-answer-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&dir).unwrap();
        Self { dir, check: session_check::Check::with_clock(now, pause), execution: ClaimExecution::default() }
    }
    fn prompt(&self, kind: &str) -> Value {
        let mut prompt = json!({"kind":"answer", "session":"sid", "toolId":"ask-1", "picks":[0]});
        let mut sidecar = json!({"session_id":"sid", "project":"sample", "cwd":"/example", "tool_use_id":"ask-1",
            "questions":[{"question":"Pick", "options":[{"label":"Yes"},{"label":"No"}]}], "ts":0});
        if kind == "screen" {
            prompt["toolId"] = screen_prompt::read(SCREEN).unwrap().offer("sid", 0)["id"].clone();
            prompt["choice"] = json!("row:0");
        } else if kind == "choice" {
            sidecar["kind"] = json!("permission");
            sidecar["ask"] = json!({"question":"Allow?", "options":[{"label":"Allow once"},{"label":"Deny"}]});
            prompt["choice"] = json!("allow");
        }
        std::fs::write(self.dir.join("sid.json"), sidecar.to_string()).unwrap();
        prompt
    }
    fn run(&self, prompt: &Value, terminal: &FakeTerminal) -> panes::PromptDelivery {
        ready(prompt, &self.dir, terminal, Guard {
            check: &self.check, current: &|| Ok(()), active: &|| self.execution.waiting(), begin: &|| self.execution.begin(),
        })
    }
}
impl Drop for Fixture { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.dir); } }

#[test]
fn late_scroll_then_bottom_delivers_once() {
    let fixture = Fixture::new();
    let terminal = FakeTerminal::default();
    terminal.scrolls.borrow_mut().push_back(Err("read timed out".into()));
    let result = fixture.run(&fixture.prompt("screen"), &terminal);
    assert_eq!(result.outcome, "delivered", "{:?}", result.error);
    assert_eq!(terminal.sent.borrow().len(), 1);
    assert!(ELAPSED.with(Cell::get) > Duration::ZERO);
}

#[test]
fn late_screen_then_same_question_delivers_once() {
    let fixture = Fixture::new();
    let terminal = FakeTerminal::default();
    terminal.screens.borrow_mut().push_back(Err("read timed out".into()));
    let result = fixture.run(&fixture.prompt("screen"), &terminal);
    assert_eq!(result.outcome, "delivered", "{:?}", result.error);
    assert_eq!(terminal.sent.borrow().len(), 1);
    assert!(ELAPSED.with(Cell::get) > Duration::ZERO);
}

#[test]
fn late_status_then_blocked_delivers_once() {
    let fixture = Fixture::new();
    let terminal = FakeTerminal::default();
    terminal.statuses.borrow_mut().push_back(None);
    let result = fixture.run(&fixture.prompt("choice"), &terminal);
    assert_eq!(result.outcome, "delivered", "{:?}", result.error);
    assert_eq!(terminal.sent.borrow().len(), 1);
    assert!(ELAPSED.with(Cell::get) > Duration::ZERO);
}

#[test]
fn final_reads_still_unknown_at_deadline_are_busy_not_scrolled_or_stale() {
    for (kind, read) in [("screen", "scroll"), ("screen", "screen"), ("choice", "status")] {
        let fixture = Fixture::new();
        let terminal = FakeTerminal::default();
        terminal.late.set(Some(read));
        terminal.until.set(Duration::from_secs(200));
        let result = fixture.run(&fixture.prompt(kind), &terminal);
        assert_eq!(result.outcome, "not_ready");
        assert_eq!(result.error.as_deref(), Some(session_check::BUSY));
        assert_eq!(ELAPSED.with(Cell::get), session_check::LIMIT);
        assert!(terminal.sent.borrow().is_empty());
    }
}

#[test]
fn actual_scroll_or_unblocked_refuses_without_retry() {
    for kind in ["screen", "choice"] {
        let fixture = Fixture::new();
        let terminal = FakeTerminal::default();
        terminal.scrolls.borrow_mut().push_back(Ok(8));
        terminal.statuses.borrow_mut().push_back(Some(false));
        let result = fixture.run(&fixture.prompt(kind), &terminal);
        if kind == "screen" { assert!(result.error.unwrap().contains("scrolled up")); }
        else { assert_eq!(result.outcome, "stale"); }
        assert_eq!(ELAPSED.with(Cell::get), Duration::ZERO);
        assert!(terminal.sent.borrow().is_empty());
    }
}

#[test]
fn question_replaced_during_scroll_screen_or_status_wait_types_nothing() {
    for (kind, read) in [("screen", "scroll"), ("screen", "screen"), ("choice", "status")] {
        let fixture = Fixture::new();
        let terminal = FakeTerminal::default();
        let prompt = fixture.prompt(kind);
        if read == "scroll" { terminal.scrolls.borrow_mut().push_back(Err("late".into())); }
        if read == "screen" { terminal.screens.borrow_mut().push_back(Err("late".into())); }
        if kind == "screen" {
            terminal.screens.borrow_mut().push_back(Ok(SCREEN.replace("Proceed?", "Replace everything?")));
        } else {
            terminal.statuses.borrow_mut().push_back(None);
            let path = fixture.dir.join("sid.json");
            *terminal.on_read.borrow_mut() = Some(Box::new(move || {
                if ELAPSED.with(Cell::get) == Duration::ZERO { return; }
                let mut sidecar: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
                sidecar["tool_use_id"] = json!("replacement");
                std::fs::write(&path, sidecar.to_string()).unwrap();
            }));
        }
        let result = fixture.run(&prompt, &terminal);
        assert_eq!(result.outcome, "stale", "{:?}", result.error);
        assert!(ELAPSED.with(Cell::get) > Duration::ZERO);
        assert!(terminal.sent.borrow().is_empty());
    }
}

#[test]
fn session_replaced_during_a_final_read_wait_is_checked_again() {
    let fixture = Fixture::new();
    let terminal = FakeTerminal::default();
    terminal.scrolls.borrow_mut().push_back(Err("late".into()));
    let result = ready(&fixture.prompt("screen"), &fixture.dir, &terminal, Guard {
        check: &fixture.check,
        current: &|| if ELAPSED.with(Cell::get) == Duration::ZERO { Ok(()) } else {
            Err(panes::PromptDelivery { outcome: "not_ready", error: Some("Chat session changed".into()) })
        },
        active: &|| fixture.execution.waiting(), begin: &|| fixture.execution.begin(),
    });
    assert_eq!(result.error.as_deref(), Some("Chat session changed"));
    assert!(terminal.sent.borrow().is_empty());
}

#[test]
fn relay_off_or_lost_claim_during_each_final_read_stops_without_typing() {
    for (kind, read) in [("screen", "scroll"), ("screen", "screen"), ("choice", "status")] {
        for lost in [true, false] {
            let fixture = Fixture::new();
            let terminal = FakeTerminal::default();
            terminal.late.set(Some(read));
            terminal.until.set(Duration::from_secs(70));
            let on = Cell::new(true);
            let active = || {
                if ELAPSED.with(Cell::get) >= Duration::from_secs(15) {
                    if lost { fixture.execution.cancel_before_start(); } else { on.set(false); }
                }
                on.get() && fixture.execution.waiting()
            };
            let result = ready(&fixture.prompt(kind), &fixture.dir, &terminal, Guard {
                check: &fixture.check, current: &|| Ok(()), active: &active,
                begin: &|| on.get() && fixture.execution.begin(),
            });
            assert_eq!(result.outcome, "not_ready");
            assert!(ELAPSED.with(Cell::get) <= Duration::from_millis(15_100));
            assert!(terminal.sent.borrow().is_empty());
        }
    }
}

#[test]
fn initial_session_and_final_reads_share_one_budget() {
    let fixture = Fixture::new();
    let terminal = FakeTerminal::default();
    terminal.late.set(Some("status"));
    terminal.until.set(Duration::from_secs(150));
    let initial = fixture.check.find_with(|| (ELAPSED.with(Cell::get) >= Duration::from_secs(70)).then_some(()),
        || Err("late".into()), || fixture.execution.waiting());
    assert_eq!(initial, session_check::Found::Here(()));
    let result = fixture.run(&fixture.prompt("choice"), &terminal);
    assert_eq!(result.error.as_deref(), Some(session_check::BUSY));
    assert_eq!(ELAPSED.with(Cell::get), session_check::LIMIT);
    assert!(terminal.sent.borrow().is_empty());
}

#[test]
fn each_answer_kind_survives_initial_and_final_session_waits_once() {
    for kind in ["answer", "choice", "screen"] {
        let fixture = Fixture::new();
        let terminal = FakeTerminal::default();
        let initial = fixture.check.find_with(|| (ELAPSED.with(Cell::get) >= Duration::from_secs(20)).then_some(()),
            || Err("late".into()), || fixture.execution.waiting());
        assert_eq!(initial, session_check::Found::Here(()));
        let current = || match fixture.check.find_with(
            || (ELAPSED.with(Cell::get) >= Duration::from_secs(70)).then_some(()),
            || Err("late".into()), || fixture.execution.waiting(),
        ) {
            session_check::Found::Here(()) => Ok(()),
            _ => Err(panes::PromptDelivery { outcome: "not_ready", error: Some(session_check::BUSY.into()) }),
        };
        let result = ready(&fixture.prompt(kind), &fixture.dir, &terminal, Guard {
            check: &fixture.check, current: &current,
            active: &|| fixture.execution.waiting(), begin: &|| fixture.execution.begin(),
        });
        assert_eq!(result.outcome, "delivered", "{:?}", result.error);
        assert_eq!(terminal.sent.borrow().len(), 1);
        assert!(ELAPSED.with(Cell::get) >= Duration::from_secs(70));
        assert!(!fixture.execution.begin());
    }
}

#[test]
fn sidecar_question_replaced_during_session_wait_types_nothing() {
    for kind in ["answer", "choice"] {
        let fixture = Fixture::new();
        let terminal = FakeTerminal::default();
        let prompt = fixture.prompt(kind);
        let current = || {
            fixture.check.retry(|| (ELAPSED.with(Cell::get) >= Duration::from_secs(20)).then_some(()), || true).unwrap();
            let path = fixture.dir.join("sid.json");
            let mut sidecar: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            sidecar["tool_use_id"] = json!("replacement");
            std::fs::write(path, sidecar.to_string()).unwrap();
            Ok(())
        };
        let result = ready(&prompt, &fixture.dir, &terminal, Guard {
            check: &fixture.check, current: &current,
            active: &|| fixture.execution.waiting(), begin: &|| fixture.execution.begin(),
        });
        assert_eq!(result.outcome, "stale");
        assert!(terminal.sent.borrow().is_empty());
    }
}

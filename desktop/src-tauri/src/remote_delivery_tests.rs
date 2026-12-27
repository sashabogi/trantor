use super::*;
use std::cell::Cell;

thread_local! { static ELAPSED: Cell<Duration> = const { Cell::new(Duration::ZERO) }; }
fn now() -> Instant {
    static START: OnceLock<Instant> = OnceLock::new();
    *START.get_or_init(Instant::now) + ELAPSED.with(Cell::get)
}
fn pause(duration: Duration) { ELAPSED.with(|elapsed| elapsed.set(elapsed.get() + duration)); }
fn check() -> session_check::Check {
    ELAPSED.with(|elapsed| elapsed.set(Duration::ZERO));
    session_check::Check::with_clock(now, pause)
}

#[test]
fn typed_message_waits_for_a_late_session_and_sends_once() {
    let check = check();
    let execution = ClaimExecution::default();
    let sent = Cell::new(0);
    let result = message_ready(|| check.find_with(
        || (ELAPSED.with(Cell::get) >= Duration::from_secs(70)).then_some(()),
        || Err("late".into()), || execution.waiting()), || true, || execution.begin(), || {
            sent.set(sent.get() + 1);
            panes::PromptDelivery { outcome: "delivered", error: None }
        });
    assert_eq!(result.outcome, "delivered");
    assert_eq!(sent.get(), 1);
    assert!(!execution.begin());
}

#[test]
fn typed_message_unknown_at_deadline_returns_busy_without_typing() {
    let check = check();
    let result = message_ready(|| check.find_with(|| None, || Err("late".into()), || true),
        || true, || panic!("must not begin"), || panic!("must not type"));
    assert_eq!(result.error.as_deref(), Some(session_check::BUSY));
    assert_eq!(ELAPSED.with(Cell::get), session_check::LIMIT);
}

#[test]
fn typed_message_losing_claim_or_relay_while_waiting_types_nothing() {
    for lost in [true, false] {
        let check = check();
        let execution = ClaimExecution::default();
        let on = Cell::new(true);
        let active = || {
            if ELAPSED.with(Cell::get) >= Duration::from_secs(15) {
                if lost { execution.cancel_before_start(); } else { on.set(false); }
            }
            on.get() && execution.waiting()
        };
        let result = message_ready(|| check.find_with(|| None, || Err("late".into()), active),
            || true, || panic!("must not begin"), || panic!("must not type"));
        assert_eq!(result.outcome, "not_ready");
        assert!(ELAPSED.with(Cell::get) <= Duration::from_millis(15_100));
    }
}

#[test]
fn typed_message_preserves_no_agent_and_refuses_changed_sessions() {
    for found in [session_check::Found::Gone, session_check::Found::Changed] {
        let gone = found == session_check::Found::Gone;
        let result = message_ready(|| found, || true, || panic!("must not begin"), || panic!("must not type"));
        assert_eq!(result.outcome, if gone { "no_agent" } else { "not_ready" });
    }
}

struct RenewHub {
    lost: bool,
    count: Mutex<usize>,
    renewed: tokio::sync::Notify,
}
impl RenewHub {
    fn new(lost: bool) -> Self { Self { lost, count: Mutex::new(0), renewed: tokio::sync::Notify::new() } }
}
impl Hub for RenewHub {
    async fn request(&self, method: &str, path: &str, body: Option<Value>) -> Result<(u16, Value), String> {
        assert_eq!((method, path), ("POST", "/session/prompt/claim"));
        assert_eq!(body.unwrap()["renew"], true);
        *self.count.lock().unwrap() += 1;
        self.renewed.notify_one();
        Ok((if self.lost { 409 } else { 200 }, json!({})))
    }
}

#[tokio::test]
async fn renewals_continue_while_another_project_delivers() {
    let hub = RenewHub::new(false);
    let tick = tokio::sync::Notify::new();
    let release = tokio::sync::Notify::new();
    let mut locks = HashMap::new();
    let first = project_lock(&mut locks, "sample");
    let same = project_lock(&mut locks, "sample");
    let second = project_lock(&mut locks, "other");
    assert!(Arc::ptr_eq(&first, &same));
    let operation = async {
        let _guard = first.lock().await;
        release.notified().await;
        json!({"outcome":"delivered"})
    };
    let other = async {
        let _guard = second.lock().await;
        assert!(first.try_lock().is_err(), "the first project must still be waiting");
        let sent = Cell::new(false);
        let result = message_ready(|| session_check::Found::Here(()), || true, || true, || {
            sent.set(true);
            panes::PromptDelivery { outcome: "delivered", error: None }
        });
        assert!(sent.get());
        for _ in 0..3 {
            tick.notify_one();
            hub.renewed.notified().await;
        }
        release.notify_one();
        result
    };
    let id = json!(42);
    let renew = execute_with_renewal_after(&hub, "mac", &id, operation, ClaimExecution::default(), || tick.notified());
    let (first, second) = tokio::time::timeout(Duration::from_secs(2), async { tokio::join!(renew, other) }).await.unwrap();
    assert_eq!(first["outcome"], "delivered");
    assert_eq!(second.outcome, "delivered");
    assert_eq!(*hub.count.lock().unwrap(), 3);
}

#[tokio::test]
async fn renewal_refusal_stops_a_worker_before_typing() {
    let hub = RenewHub::new(true);
    let execution = ClaimExecution::default();
    let result = execute_with_renewal_after(&hub, "mac", &json!(42), std::future::pending(),
        execution.clone(), || std::future::ready(())).await;
    assert_eq!(result["error"], CLAIM_LOST);
    assert!(!execution.begin());
    assert_eq!(*hub.count.lock().unwrap(), 1);
}

#[tokio::test]
async fn deadline_cancels_an_unfinished_probe_before_it_can_type() {
    let execution = ClaimExecution::default();
    let result = within_deadline_after(std::future::pending(), execution.clone(), std::future::ready(())).await;
    assert_eq!(result["error"], session_check::BUSY);
    assert!(!execution.begin());
}

#[tokio::test]
async fn deadline_keeps_the_actual_receipt_after_typing_started() {
    let execution = ClaimExecution::default();
    assert!(execution.begin());
    let operation = async {
        tokio::task::yield_now().await;
        json!({"outcome":"delivered"})
    };
    let result = tokio::time::timeout(Duration::from_secs(2),
        within_deadline_after(operation, execution, std::future::ready(()))).await.unwrap();
    assert_eq!(result["outcome"], "delivered");
}

use super::*;

const TIMEOUT: Duration = Duration::from_secs(20);

struct Mac {
    probe: Probe,
    now: Reading,
}

impl Mac {
    fn new() -> Self {
        let mut mac = Mac { probe: Probe::default(), now: Reading::default() };
        assert_eq!(mac.tick(false), Action::Ping);
        mac
    }

    fn tick(&mut self, answered: bool) -> Action {
        self.now.answered = answered;
        self.probe.tick(self.now, TIMEOUT)
    }

    fn pass(&mut self, awake: Duration) -> Action {
        self.now.awake += awake;
        self.now.wall += awake;
        self.tick(false)
    }

    /// Silent ticks, `every` apart, until the watchdog relaunches. Returns when, and what it did.
    fn hang(&mut self, every: Duration) -> (Duration, Vec<Action>) {
        let start = self.now.awake;
        let mut did = Vec::new();
        for _ in 0..2000 {
            match self.pass(every) {
                Action::Wait => {}
                Action::Recover { .. } => return (self.now.awake - start, did),
                other => did.push(other),
            }
        }
        panic!("a hang must always end in a relaunch");
    }
}

#[test]
fn a_hang_on_a_quiet_mac_is_recorded_and_then_relaunched_at_the_timeout() {
    let (after, did) = Mac::new().hang(TICK);
    assert_eq!(after, TIMEOUT);
    assert_eq!(did, [Action::Record]);
}

#[test]
fn an_answer_starts_the_whole_time_again() {
    let mut mac = Mac::new();
    for _ in 0..10 {
        for _ in 0..19 {
            assert_eq!(mac.pass(TICK), Action::Wait);
        }
        assert_eq!(mac.tick(true), Action::Ping);
    }
}

#[test]
fn a_late_answer_is_reported_and_then_pinged_again() {
    let mut mac = Mac::new();
    for _ in 0..30 {
        mac.pass(TICK);
    }
    assert_eq!(mac.tick(true), Action::CameBack { after: TICK * 30 });
    assert_eq!(mac.pass(TICK), Action::Ping);
}

#[test]
fn sleep_does_not_count_and_waking_gives_the_whole_time() {
    let mut mac = Mac::new();
    for _ in 0..39 {
        mac.pass(TICK);
    }
    mac.now.wall += Duration::from_secs(3600);
    assert_eq!(mac.pass(TICK), Action::Wait);
    let (after, _) = mac.hang(TICK);
    assert_eq!(after, TIMEOUT);
}

#[test]
fn time_in_which_the_watchdog_did_not_run_does_not_count() {
    let mut mac = Mac::new();
    // The process was stopped, or starved, for ten minutes: that is one tick of evidence.
    assert_eq!(mac.pass(Duration::from_secs(600)), Action::Wait);
}

#[test]
fn late_ticks_wait_longer_before_the_load_average_has_caught_up() {
    // The ticks of 2026-12-22 came one and a half to four times late.
    let (after, did) = Mac::new().hang(TICK * 2);
    assert_eq!(after, TIMEOUT * 3 * 2);
    assert_eq!(did, [Action::Record, Action::WaitLonger { until: TIMEOUT * 3 }]);
}

#[test]
fn a_loaded_mac_waits_longer_says_so_once_and_still_relaunches() {
    let mut mac = Mac::new();
    mac.now.load = 4.2;
    let (after, did) = mac.hang(TICK);
    assert_eq!(after, TIMEOUT * 5);
    assert_eq!(did, [Action::Record, Action::WaitLonger { until: TIMEOUT * 5 }]);

    let mut mac = Mac::new();
    mac.now.load = 90.0;
    assert_eq!(mac.hang(TICK).0, TIMEOUT * 6);
}

#[test]
fn a_replacement_gets_longer_than_the_app_it_replaced() {
    let mut mac = Mac::new();
    mac.now.fresh = true;
    assert_eq!(mac.hang(TICK).0, TIMEOUT * 3);
}

#[test]
fn a_chosen_timeout_is_never_shortened() {
    let long = Duration::from_secs(240);
    let mut probe = Probe::default();
    let mut now = Reading { load: 9.0, ..Reading::default() };
    probe.tick(now, long);
    for _ in 0..479 {
        now.awake += TICK;
        now.wall += TICK;
        assert!(!matches!(probe.tick(now, long), Action::Recover { .. }));
    }
}

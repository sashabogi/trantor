//! When a silent main thread counts as hung. No clock, thread or app in here: the watchdog
//! passes in what it measured.
use std::time::Duration;

pub(crate) const TICK: Duration = Duration::from_millis(500);
/// A busy Mac gets at most this long, unless the chosen timeout is longer still.
const LONGEST: Duration = Duration::from_secs(180);
const SLEPT: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Reading {
    /// A clock that stops while the Mac sleeps.
    pub(crate) awake: Duration,
    /// A clock that does not.
    pub(crate) wall: Duration,
    /// Load average divided by the number of cores.
    pub(crate) load: f64,
    pub(crate) answered: bool,
    /// This app has just replaced a hung one.
    pub(crate) fresh: bool,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Action {
    Ping,
    Wait,
    /// Half the time is gone: record what the main thread is doing.
    Record,
    /// The time is up, but the Mac is too busy to tell a hang from a slow answer.
    WaitLonger { until: Duration },
    /// It answered after a recording had started.
    CameBack { after: Duration },
    Recover { after: Duration },
}

#[derive(Default)]
pub(crate) struct Probe {
    pending: Option<Silence>,
    last: Option<(Duration, Duration)>,
}

#[derive(Default)]
struct Silence {
    /// Time the watchdog was awake and running to see. Only this counts.
    seen: Duration,
    awake: Duration,
    recorded: bool,
    told: bool,
}

impl Probe {
    pub(crate) fn restart(&mut self) {
        self.pending = Some(Silence::default());
    }

    pub(crate) fn tick(&mut self, now: Reading, timeout: Duration) -> Action {
        let (awake, wall) = self.last.replace((now.awake, now.wall)).map_or(
            (Duration::ZERO, Duration::ZERO),
            |(awake, wall)| (now.awake.saturating_sub(awake), now.wall.saturating_sub(wall)),
        );
        if now.answered {
            if let Some(old) = self.pending.take().filter(|old| old.recorded) {
                return Action::CameBack { after: old.awake + awake };
            }
        }
        let Some(silence) = self.pending.as_mut() else {
            self.restart();
            return Action::Ping;
        };
        if wall.saturating_sub(awake) > SLEPT {
            *silence = Silence { recorded: silence.recorded, ..Silence::default() };
            return Action::Wait;
        }
        // A late tick means this thread was not scheduled, so the main thread may not have been.
        silence.seen += awake.min(TICK);
        silence.awake += awake;
        let limit = silence.limit(now, timeout);
        if silence.seen >= limit {
            return Action::Recover { after: silence.awake };
        }
        if silence.seen >= timeout / 2 && !silence.recorded {
            silence.recorded = true;
            return Action::Record;
        }
        if silence.seen >= timeout && !silence.told {
            silence.told = true;
            return Action::WaitLonger { until: limit };
        }
        Action::Wait
    }
}

impl Silence {
    fn limit(&self, now: Reading, timeout: Duration) -> Duration {
        let by_load = if now.load < 1.5 { 1 } else { now.load.ceil().min(6.0) as u32 };
        // The load average lags by a minute; late ticks show a busy Mac at once.
        let late = self.awake > self.seen + self.seen / 4;
        let factor = if late || now.fresh { by_load.max(3) } else { by_load };
        (timeout * factor).min(LONGEST.max(timeout))
    }
}

#[cfg(test)]
#[path = "hang_decision_tests.rs"]
mod tests;

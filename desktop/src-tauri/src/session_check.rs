//! A late herdr reply is not proof that the session disappeared.
use std::time::{Duration, Instant};

pub(crate) const BUSY: &str =
    "Your Mac is too busy to check this session right now. Nothing was sent. Try again in a minute.";
pub(crate) const LIMIT: Duration = Duration::from_secs(120);
const BETWEEN: Duration = Duration::from_secs(2);
const MAX_PAUSE: Duration = Duration::from_secs(10);

#[derive(Debug, PartialEq)]
pub(crate) enum Found<T> {
    Here(T),
    Gone,
    Changed,
    Unknown,
    Cancelled,
}

/// All checks for one claimed delivery share a deadline, including checks after downloads.
#[derive(Clone, Copy)]
pub(crate) struct Check {
    started: Instant,
    clock: fn() -> Instant,
    pause: fn(Duration),
}

impl Check {
    pub(crate) fn new() -> Self {
        Self::with_clock(Instant::now, std::thread::sleep)
    }

    pub(crate) fn with_clock(clock: fn() -> Instant, pause: fn(Duration)) -> Self {
        Self { started: clock(), clock, pause }
    }

    pub(crate) fn find<T>(&self, pane: &str, look: impl Fn() -> Option<T>, active: impl Fn() -> bool) -> Found<T> {
        self.find_with(look, || crate::herdr::has_agent(pane), active)
    }

    pub(crate) fn find_with<T>(&self, look: impl Fn() -> Option<T>, has_agent: impl Fn() -> Result<bool, String>, active: impl Fn() -> bool) -> Found<T> {
        find_with(look, has_agent, &active,
            || (self.clock)().saturating_duration_since(self.started),
            |duration| {
                let until = (self.clock)() + duration;
                while active() && (self.clock)() < until {
                    (self.pause)(until.saturating_duration_since((self.clock)()).min(Duration::from_millis(100)));
                }
            })
    }

    /// None means the read has not answered; it never authorizes typing or proves a changed question.
    pub(crate) fn retry<T>(&self, read: impl Fn() -> Option<T>, active: impl Fn() -> bool) -> Result<T, String> {
        match self.find_with(read, || Err(String::new()), active) {
            Found::Here(value) => Ok(value),
            Found::Cancelled => Err("Phone delivery was cancelled; nothing was typed.".into()),
            _ => Err(BUSY.into()),
        }
    }

    pub(crate) fn still(&self, pane: &str, current: impl Fn() -> bool, active: impl Fn() -> bool) -> Result<(), String> {
        match self.find(pane, || current().then_some(()), active) {
            Found::Here(()) => Ok(()),
            Found::Unknown => Err(BUSY.into()),
            Found::Cancelled => Err("Phone delivery was cancelled; nothing was typed.".into()),
            Found::Gone | Found::Changed => Err("Chat session changed".into()),
        }
    }
}

fn find_with<T>(
    look: impl Fn() -> Option<T>,
    has_agent: impl Fn() -> Result<bool, String>,
    active: impl Fn() -> bool,
    elapsed: impl Fn() -> Duration,
    wait: impl Fn(Duration),
) -> Found<T> {
    let mut last: Found<T> = Found::Unknown;
    let mut pause = BETWEEN;
    loop {
        if !active() { return Found::Cancelled; }
        if elapsed() >= LIMIT { return Found::Unknown; }
        let found = look();
        if !active() { return Found::Cancelled; }
        if elapsed() >= LIMIT { return Found::Unknown; }
        if let Some(found) = found { return Found::Here(found); }
        let agent = has_agent();
        if !active() { return Found::Cancelled; }
        if elapsed() >= LIMIT { return Found::Unknown; }
        last = match agent {
            Ok(false) => return Found::Gone,
            // A missed look may be late: require another look before calling it changed.
            Ok(true) if matches!(last, Found::Changed) => return Found::Changed,
            Ok(true) => Found::Changed,
            Err(_) => Found::Unknown,
        };
        wait(pause.min(LIMIT.saturating_sub(elapsed())));
        pause = (pause * 2).min(MAX_PAUSE);
    }
}

#[cfg(test)]
#[path = "session_check_tests.rs"]
mod tests;

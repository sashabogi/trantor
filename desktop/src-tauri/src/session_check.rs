//! Is the session still there? On a busy Mac herdr answers late or not at all, and that is no answer.
//! Taking it for "no" told the person that no agent was running and threw away an open question.
use std::time::Duration;

pub(crate) const BUSY: &str =
    "Your Mac is too busy to check this session right now. Nothing was sent. Try again in a minute.";
const CHECKS: usize = 5;
const BETWEEN: Duration = Duration::from_secs(2);

#[derive(Debug, PartialEq)]
pub(crate) enum Found<T> {
    Here(T),
    /// Herdr says no agent runs in the pane.
    Gone,
    /// An agent runs there, in another conversation.
    Changed,
    /// Herdr never said.
    Unknown,
}

fn find_with<T>(
    look: impl Fn() -> Option<T>,
    has_agent: impl Fn() -> Result<bool, String>,
    wait: impl Fn(),
) -> Found<T> {
    let mut last = Found::Unknown;
    for check in 0..CHECKS {
        if check > 0 {
            wait();
        }
        if let Some(found) = look() {
            return Found::Here(found);
        }
        last = match has_agent() {
            Ok(false) => return Found::Gone,
            // The look before may only have been late, so it takes two to say that it changed.
            Ok(true) if matches!(last, Found::Changed) => return Found::Changed,
            Ok(true) => Found::Changed,
            Err(_) => Found::Unknown,
        };
    }
    last
}

/// Looks for a session in `pane` until herdr gives a clear answer or ten seconds are over.
pub(crate) fn find<T>(pane: &str, look: impl Fn() -> Option<T>) -> Found<T> {
    find_with(look, || crate::herdr::has_agent(pane), || std::thread::sleep(BETWEEN))
}

/// Err is what to tell the person when the session isn't the one they answered.
pub(crate) fn still(pane: &str, current: impl Fn() -> bool) -> Result<(), String> {
    match find(pane, || current().then_some(())) {
        Found::Here(()) => Ok(()),
        Found::Unknown => Err(BUSY.into()),
        Found::Gone | Found::Changed => Err("Chat session changed".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn run(looks: &[Option<u8>], agent: &[Result<bool, String>]) -> (Found<u8>, usize) {
        let (at, waits) = (Cell::new(0), Cell::new(0));
        let found = find_with(
            || looks.get(at.get()).copied().flatten(),
            || {
                let answer = agent[at.get().min(agent.len() - 1)].clone();
                at.set(at.get() + 1);
                answer
            },
            || waits.set(waits.get() + 1),
        );
        (found, waits.get())
    }

    #[test]
    fn a_late_answer_is_not_a_no() {
        let late = || Err("herdr socket read failed: timed out".to_string());
        assert_eq!(run(&[], &[late()]), (Found::Unknown, CHECKS - 1));
        assert_eq!(run(&[None, None, Some(7)], &[late(), late()]), (Found::Here(7), 2));
        assert_eq!(run(&[None, Some(7)], &[Ok(true)]), (Found::Here(7), 1), "only the first look was late");
    }

    #[test]
    fn a_clear_answer_ends_it_at_once() {
        assert_eq!(run(&[Some(7)], &[Ok(true)]), (Found::Here(7), 0));
        assert_eq!(run(&[], &[Ok(false)]), (Found::Gone, 0));
        assert_eq!(run(&[], &[Ok(true)]), (Found::Changed, 1));
    }
}

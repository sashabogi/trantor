use super::*;
use std::cell::{Cell, RefCell};

fn late() -> Result<bool, String> { Err("herdr read timed out".into()) }

#[test]
fn a_late_answer_is_kept_past_the_old_five_checks() {
    let elapsed = Cell::new(Duration::ZERO);
    let typed = Cell::new(0);
    let found = find_with(|| (elapsed.get() >= Duration::from_secs(70)).then_some(7), late,
        || true, || elapsed.get(), |pause| elapsed.set(elapsed.get() + pause));
    if let Found::Here(7) = found { typed.set(typed.get() + 1); }
    assert_eq!(found, Found::Here(7));
    assert_eq!(typed.get(), 1);
}

#[test]
fn unknown_gets_two_minutes_with_growing_capped_pauses() {
    let elapsed = Cell::new(Duration::ZERO);
    let pauses = RefCell::new(Vec::new());
    let found = find_with(|| None::<()>, late, || true, || elapsed.get(), |pause| {
        pauses.borrow_mut().push(pause);
        elapsed.set(elapsed.get() + pause);
    });
    assert_eq!(found, Found::Unknown);
    assert_eq!(elapsed.get(), LIMIT);
    assert_eq!(&pauses.borrow()[..4], &[2, 4, 8, 10].map(Duration::from_secs));
    assert!(pauses.borrow().iter().all(|pause| *pause <= MAX_PAUSE));
}

#[test]
fn time_spent_in_herdr_counts_toward_the_deadline() {
    let elapsed = Cell::new(Duration::ZERO);
    let found = find_with(|| { elapsed.set(elapsed.get() + Duration::from_secs(3)); None::<()> },
        || { elapsed.set(elapsed.get() + Duration::from_secs(3)); late() },
        || true, || elapsed.get(), |pause| elapsed.set(elapsed.get() + pause));
    assert_eq!(found, Found::Unknown);
    assert!(elapsed.get() >= LIMIT && elapsed.get() <= LIMIT + Duration::from_secs(3));
}

#[test]
fn clear_answers_end_without_using_the_remaining_budget() {
    let elapsed = Cell::new(Duration::ZERO);
    let wait = |pause| elapsed.set(elapsed.get() + pause);
    assert_eq!(find_with(|| Some(7), late, || true, || elapsed.get(), wait), Found::Here(7));
    assert_eq!(find_with(|| None::<()>, || Ok(false), || true, || elapsed.get(), wait), Found::Gone);
    assert_eq!(elapsed.get(), Duration::ZERO);
    assert_eq!(find_with(|| None::<()>, || Ok(true), || true, || elapsed.get(), wait), Found::Changed);
    assert_eq!(elapsed.get(), BETWEEN);
}

#[test]
fn a_missed_look_with_an_agent_needs_a_second_look() {
    let elapsed = Cell::new(Duration::ZERO);
    let found = find_with(|| (elapsed.get() > Duration::ZERO).then_some(7), || Ok(true),
        || true, || elapsed.get(), |pause| elapsed.set(elapsed.get() + pause));
    assert_eq!(found, Found::Here(7));
}

#[test]
fn cancellation_during_a_pause_or_a_probe_cannot_return_a_session() {
    let active = Cell::new(true);
    let found = find_with(|| None::<()>, late, || active.get(), || Duration::ZERO, |_| active.set(false));
    assert_eq!(found, Found::Cancelled);
    active.set(true);
    let found = find_with(|| { active.set(false); Some(7) }, late,
        || active.get(), || Duration::ZERO, |_| panic!("must not wait"));
    assert_eq!(found, Found::Cancelled);
}

#[test]
fn a_reply_after_the_deadline_cannot_type() {
    let elapsed = Cell::new(Duration::ZERO);
    let found = find_with(|| { elapsed.set(LIMIT); Some(7) }, late,
        || true, || elapsed.get(), |_| panic!("deadline passed"));
    assert_eq!(found, Found::Unknown);
}

//! Types an answer into Claude Code's question picker (#18588).
//!
//! Claude Code takes a long burst for a paste and swallows the Enter at its end: in 2.1.358 an answer of 50 characters
//! was submitted, one of 68 stayed in the box. So words travel on their own, and the keys around them after a pause.

use std::time::Duration;

/// 150 ms was enough every time against the real picker.
const BETWEEN: Duration = Duration::from_millis(150);

/// The parts that may not share a burst: typed words, and the keys before and after them.
fn bursts(data: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut rest = data;
    while !rest.is_empty() {
        let (keys, after) = split_keys(rest);
        if !keys.is_empty() { parts.push(keys); }
        let words = after.find(|ch: char| ch.is_control()).unwrap_or(after.len());
        if words > 0 { parts.push(&after[..words]); }
        rest = &after[words..];
    }
    parts
}

/// The leading keys: control characters, arrow sequences, and the Space that ticks a choice.
fn split_keys(data: &str) -> (&str, &str) {
    let mut at = 0;
    loop {
        let rest = &data[at..];
        let step = if rest.starts_with("\x1b[") && rest.len() > 2 && rest.is_char_boundary(3) { 3 }
            else if rest.starts_with(|ch: char| ch.is_control()) { 1 }
            else if rest.starts_with(' ') && rest[1..].chars().next().is_none_or(char::is_control) { 1 }
            else { 0 };
        if step == 0 { return data.split_at(at); }
        at += step;
    }
}

pub(crate) fn type_answer(pane: &str, data: &str) -> Result<(), String> {
    type_with(data, |part| crate::herdr::send_text(pane, part), std::thread::sleep)
}

fn type_with(data: &str, mut send: impl FnMut(&str) -> Result<(), String>, mut pause: impl FnMut(Duration)) -> Result<(), String> {
    for (index, part) in bursts(data).into_iter().enumerate() {
        if index > 0 { pause(BETWEEN); }
        send(part)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_words_never_share_a_burst_with_enter() {
        let words = "Use the other clinic instead of this one, and tell me when the calendar shows the new visits.";
        assert_eq!(bursts(&format!("\x1b[B\x1b[B\x15{words}\r")), ["\x1b[B\x1b[B\x15", words, "\r"]);
    }

    #[test]
    fn ready_answers_stay_one_burst_and_ticks_are_keys() {
        assert_eq!(bursts("\x1b[B\r"), ["\x1b[B\r"]);
        assert_eq!(bursts(" \x1b[B \x1b[B\x15Kiwi fruit\x1b[B\r\r"), [" \x1b[B \x1b[B\x15", "Kiwi fruit", "\x1b[B\r\r"]);
        assert_eq!(bursts("\x15Ünal, bitte 2 Räume\r"), ["\x15", "Ünal, bitte 2 Räume", "\r"]);
        assert!(bursts("").is_empty());
    }

    #[test]
    fn a_pause_lies_between_bursts_and_a_failure_stops() {
        let (mut sent, mut pauses) = (Vec::new(), 0);
        type_with("\x1b[BGreen\r", |part| { sent.push(part.to_string()); Ok(()) }, |_| pauses += 1).unwrap();
        assert_eq!((sent.concat(), pauses), ("\x1b[BGreen\r".into(), 2));
        let mut calls = 0;
        let failed = type_with("\x1b[BGreen\r", |_| { calls += 1; Err("gone".into()) }, |_| {});
        assert_eq!((failed, calls), (Err("gone".into()), 1));
    }
}

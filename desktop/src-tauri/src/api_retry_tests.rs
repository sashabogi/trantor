use super::*;

const RULE: &str = "──────────────────────────────────────────────────────────────";

/// The lower part of a real Claude Code 2.1.358 screen, with `above` where its status line sits.
fn screen(above: &str) -> String {
    format!("❯ say hello\n\n{above}\n\n{RULE}\n❯\u{a0}Press up to edit queued messages\n{RULE}\n  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt\n")
}

fn retry(cause: Cause, attempt: u32) -> Option<Retry> {
    Some(Retry { cause, attempt, of: 10 })
}

#[test]
fn the_lines_of_the_real_client_name_the_cause_and_the_try() {
    for (line, cause, attempt) in [
        ("✻ Can't reach the API server — check your internet or DNS (ENOTFOUND) · retrying… · attempt 10/10", Cause::Connection, 10),
        ("✶ Can't reach the API server — check your internet or DNS (ENOTFOUND) · retrying in 18s · attempt 6/10", Cause::Connection, 6),
        ("· Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED) · retrying in 1m 5s · attempt 9/10", Cause::Connection, 9),
        ("✢ 500 Internal server error · retrying in 1s · attempt 5/10", Cause::Server, 5),
        ("✢ Server error · retrying in 19s · attempt 8/10", Cause::Server, 8),
        ("✳ 429 This request would exceed your rate limit · retrying… · attempt 5/10", Cause::Limit, 5),
        ("✽ 529 Overloaded · retrying in 2s · attempt 3/10", Cause::Overloaded, 3),
        ("* API error · retrying in 1s · attempt 2/10", Cause::Unknown, 2),
    ] {
        assert_eq!(parse(&screen(line)), retry(cause, attempt), "{line}");
    }
}

#[test]
fn a_narrow_pane_wraps_the_line_between_and_inside_words() {
    let words = "✻ Connection refused — a firewall\n  or proxy may be blocking it\n  (ECONNREFUSED) · retrying in 16s\n  · attempt 8/10";
    assert_eq!(parse(&screen(words)), retry(Cause::Connection, 8));
    let inside = "✻ Can't\n  reach\n  the\n  API s\n  erver\n  —\n  check\n  your\n  inte\n  rnet\n  or\n  DNS (\n  ENOTF\n  OUND)\n  ·\n  retry\n  ing\n  in\n  19s ·\n  atte\n  mpt\n  1\n  0/10";
    assert_eq!(parse(&screen(inside)), retry(Cause::Connection, 10));
}

#[test]
fn the_same_words_inside_the_conversation_do_not_count() {
    let line = "Can't reach the API server (ENOTFOUND) · retrying… · attempt 10/10";
    for said in [
        format!("● {line}"),
        format!("● The terminal said:\n\n  ✻ {line}"),
        format!("❯ why does it say\n  ✻ {line}"),
        format!("● Bash(cat log)\n  ⎿  ✻ {line}"),
        // The line of an earlier try, with a newer status under it.
        format!("✻ {line}\n\n✻ Cooked for 5m 39s · done 8:46 AM"),
        format!("✻ {line}\n\n✶ Thinking… (12s · ↓ 3 tokens)"),
    ] {
        assert_eq!(parse(&screen(&said)), None, "{said}");
    }
}

#[test]
fn a_screen_without_the_input_box_or_the_line_says_nothing() {
    assert_eq!(parse(""), None);
    assert_eq!(parse("✻ Can't reach the API server · retrying… · attempt 10/10\n"), None);
    assert_eq!(parse(&screen("✻ Working… (25s · esc to interrupt)")), None);
    assert_eq!(parse(&screen("✻")), None);
}

#[test]
fn a_hint_or_a_list_under_the_line_does_not_hide_it() {
    let line = "✻ 500 Internal server error · retrying in 4s · attempt 3/10\n  ⎿  Tip: Use /btw to ask a side question";
    assert_eq!(parse(&screen(line)), retry(Cause::Server, 3));
}

#[test]
fn giving_up_is_told_only_for_what_another_try_can_help() {
    let overloaded = "API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary. Try again in a moment.";
    assert_eq!(gave_up_cause(overloaded, Some(529)), Some(Cause::Overloaded));
    assert_eq!(gave_up_cause("API Error: 500 Internal server error", Some(500)), Some(Cause::Server));
    assert_eq!(gave_up_cause("API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)", None), Some(Cause::Connection));
    assert_eq!(gave_up_cause("API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)", None), Some(Cause::Connection));
    assert_eq!(gave_up_cause("You've hit your session limit · resets 3pm", Some(429)), None);
    assert_eq!(gave_up_cause("Please run /login · API Error: 401", Some(401)), None);
    assert_eq!(gave_up_cause("Prompt is too long", None), None);
}

#[test]
fn the_screen_is_read_only_after_seconds_without_a_row() {
    let row = |ts| Some(Spoken { ended: false, ts: Some(ts) });
    assert!(!quiet(row(10_000), 14_999));
    assert!(quiet(row(10_000), 15_000));
    assert!(quiet(None, 15_000));
    assert!(!quiet(Some(Spoken { ended: true, ts: Some(1) }), 900_000));
}

#[test]
fn one_read_serves_everyone_who_asks_within_five_seconds() {
    let reads = Mutex::default();
    let start = Instant::now();
    let line = |n: u32| screen(&format!("✻ API error · retrying in 1s · attempt {n}/10"));
    assert_eq!(retry_with(&reads, "w1:p1", start, || line(2)), retry(Cause::Unknown, 2));
    assert_eq!(retry_with(&reads, "w1:p1", start + Duration::from_secs(4), || panic!("read again")), retry(Cause::Unknown, 2));
    assert_eq!(retry_with(&reads, "w2:p1", start, || line(7)), retry(Cause::Unknown, 7));
    assert_eq!(retry_with(&reads, "w1:p1", start + Duration::from_secs(5), || line(3)), retry(Cause::Unknown, 3));
    assert_eq!(retry_with(&reads, "w1:p1", start + Duration::from_secs(10), String::new), None);
}

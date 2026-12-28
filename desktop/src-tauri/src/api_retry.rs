//! Claude Code keeps trying when its API does not answer, for minutes, and writes nothing about it into
//! the transcript: only the status line above its input box says so (#18736). This reads that one line,
//! for a session that works while its transcript stands still, and names what ended in giving up.
use crate::panes::visible_screen;
use crate::turn_state::{last_spoken, Spoken};
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Cause {
    /// No way to the API: no internet, DNS, a refused or cut connection.
    Connection,
    Overloaded,
    Limit,
    /// The API answered with a 5xx.
    Server,
    /// The line gives no reason, as on the first tries.
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Retry {
    pub(crate) cause: Cause,
    pub(crate) attempt: u32,
    pub(crate) of: u32,
}

/// The characters Claude Code's status line starts with while it moves.
const SPINNER: &str = "·✢✳✶✻✽*∗";

fn compact(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

fn is_rule(line: &str) -> bool {
    line.starts_with("───")
}

/// The status line of the screen: the last thing at the left edge above the input box. What a person
/// or the agent said starts with its own mark there and is indented below it, so it never counts.
fn status_line(screen: &str) -> Option<String> {
    let lines: Vec<&str> = screen.lines().map(str::trim_end).collect();
    let bottom = lines.iter().rposition(|l| is_rule(l))?;
    let top = (0..bottom).rev().find(|&i| is_rule(lines[i]))?;
    if !lines[top + 1].starts_with(['❯', '!']) { return None; }
    let first = (0..top).rev().find(|&i| lines[i].starts_with(|c: char| !c.is_whitespace()))?;
    if !lines[first].starts_with(|c| SPINNER.contains(c)) { return None; }
    // A narrow pane wraps the line, inside words too, so it is put together without its spaces.
    let line: String = lines[first..top].iter().take_while(|l| !l.is_empty()).map(|l| compact(l)).collect();
    line.chars().nth(1)?;
    Some(line.chars().skip(1).collect())
}

pub(crate) fn parse(screen: &str) -> Option<Retry> {
    static RETRYING: LazyLock<regex::Regex> = LazyLock::new(||
        regex::Regex::new(r"^(.+?)·retrying(?:…|\.\.\.|in[0-9hms]+)·attempt([0-9]+)/([0-9]+)").unwrap());
    let line = status_line(screen)?;
    let found = RETRYING.captures(&line)?;
    let (attempt, of) = (found[2].parse().ok()?, found[3].parse().ok()?);
    Some(Retry { cause: cause_of(&found[1]), attempt, of })
}

fn cause_of(text: &str) -> Cause {
    static STATUS: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^(?:apierror:)?(?:repeated)?([45][0-9]{2})").unwrap());
    let text = compact(text).to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| text.contains(w));
    match STATUS.captures(&text).and_then(|c| c[1].parse::<u64>().ok()) {
        Some(529) => return Cause::Overloaded,
        Some(429) => return Cause::Limit,
        Some(500..) => return Cause::Server,
        _ => {}
    }
    if has(&["overloaded", "atcapacity"]) { return Cause::Overloaded; }
    if has(&["ratelimit"]) { return Cause::Limit; }
    if has(&["can'treach", "unabletoconnect", "connection", "enotfound", "econn", "etimedout", "eai_again", "enetunreach",
        "ehostunreach", "network", "internet", "timedout", "fetchfailed", "sockethangup"]) { return Cause::Connection; }
    // A narrow pane gets the short form, without the number.
    if has(&["servererror"]) { return Cause::Server; }
    Cause::Unknown
}

/// Why Claude Code stopped trying, from the notice it leaves as its reply. None for an error that
/// another try does not help: a used-up plan, a bad login, a conversation that is too long.
pub(crate) fn gave_up_cause(text: &str, status: Option<u64>) -> Option<Cause> {
    match status {
        Some(529) => Some(Cause::Overloaded),
        Some(429) => (cause_of(text) == Cause::Limit).then_some(Cause::Limit),
        Some(500..) => Some(Cause::Server),
        Some(_) => None,
        None => match cause_of(text) {
            cause @ (Cause::Connection | Cause::Overloaded) => Some(cause),
            _ => None,
        },
    }
}

/// How long no new row must have come before the screen is worth a look.
const QUIET: Duration = Duration::from_secs(5);
/// The Chat, the project list and the seat tiles ask about the same pane: one read serves them.
const SAME_READ: Duration = Duration::from_millis(4_900);

fn quiet(spoken: Option<Spoken>, now_ms: u64) -> bool {
    match spoken {
        Some(Spoken { ended: true, .. }) => false,
        Some(Spoken { ts: Some(ts), .. }) => now_ms.saturating_sub(ts) >= QUIET.as_millis() as u64,
        // Only bookkeeping at the end of the file: nobody has said anything for a while.
        _ => true,
    }
}

type Reads = HashMap<String, (Instant, Option<Retry>)>;
static READS: LazyLock<Mutex<Reads>> = LazyLock::new(Mutex::default);

fn retry_with(reads: &Mutex<Reads>, pane: &str, now: Instant, read: impl FnOnce() -> String) -> Option<Retry> {
    if let Some((at, found)) = crate::lock_or_recover(reads).get(pane) {
        if now.saturating_duration_since(*at) < SAME_READ { return found.clone(); }
    }
    let found = parse(&read());
    let mut reads = crate::lock_or_recover(reads);
    reads.retain(|_, (at, _)| now.saturating_duration_since(*at) < Duration::from_secs(60));
    reads.insert(pane.to_string(), (now, found.clone()));
    found
}

/// What the working Claude session in `pane` is waiting for, if its status line says it tries again.
pub(crate) fn retry_of(pane: &str, transcript: &Path) -> Option<Retry> {
    let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64;
    if !quiet(last_spoken(transcript), now_ms) { return None; }
    retry_with(&READS, pane, Instant::now(), || visible_screen(pane))
}

/// The same for a project's orchestrator pane. Other agents than Claude are left alone.
pub(crate) fn orchestrator_retry(project: &str, pane: &str) -> Option<Retry> {
    let transcript = crate::chat::claude_orchestrator_transcript(project)?;
    retry_of(pane, &transcript)
}

/// Project -> what its working orchestrator waits for. Only projects that wait are in it.
#[tauri::command]
pub(crate) async fn orchestrator_retries(projects: Vec<String>) -> Result<HashMap<String, Retry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let rows = std::fs::read_to_string(crate::desktop_bus_dir().join("crew-windows.txt")).unwrap_or_default();
        projects.into_iter().filter_map(|project| {
            let pane = crate::panes::orch_pane_from_rows(&rows, &project)?;
            let retry = orchestrator_retry(&project, &pane)?;
            Some((project, retry))
        }).collect()
    }).await.map_err(|e| e.to_string())
}

#[cfg(test)]
#[path = "api_retry_tests.rs"]
mod tests;

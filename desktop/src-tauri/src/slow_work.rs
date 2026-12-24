//! Work that changes something is never cut short: a killed commit leaves its lock, its staged
//! files and its hook behind (#16846). When it takes long the window says so, and waits.
use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// After this long the window says what is still running.
pub(crate) const PATIENCE: Duration = Duration::from_secs(10);

struct Entry {
    text: String,
    since: Instant,
    told: bool,
    over: bool,
}

/// One change to what the window shows.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct News {
    pub(crate) id: u64,
    pub(crate) text: String,
    pub(crate) running: bool,
}

static ENTRIES: Mutex<BTreeMap<u64, Entry>> = Mutex::new(BTreeMap::new());

fn entries() -> MutexGuard<'static, BTreeMap<u64, Entry>> {
    ENTRIES.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Held for as long as the work runs.
pub(crate) struct Work(u64);

/// `doing` completes the sentence "Still ...".
pub(crate) fn begin(doing: &str) -> Work {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let text = format!("Still {doing}");
    entries().insert(id, Entry { text, since: Instant::now(), told: false, over: false });
    Work(id)
}

impl Drop for Work {
    fn drop(&mut self) {
        let mut entries = entries();
        if entries.get(&self.0).is_some_and(|entry| entry.told) {
            if let Some(entry) = entries.get_mut(&self.0) {
                entry.over = true;
            }
        } else {
            entries.remove(&self.0);
        }
    }
}

/// What became slow, or ended after it was called slow, since the last call.
pub(crate) fn news(patience: Duration) -> Vec<News> {
    let mut entries = entries();
    let mut news = Vec::new();
    for (id, entry) in entries.iter_mut() {
        if entry.over || (!entry.told && entry.since.elapsed() >= patience) {
            entry.told = true;
            news.push(News { id: *id, text: entry.text.clone(), running: !entry.over });
        }
    }
    entries.retain(|_, entry| !entry.over);
    news
}

#[cfg(test)]
mod tests {
    use super::*;

    fn about(what: &str, patience: Duration) -> Vec<bool> {
        let text = format!("Still {what}");
        news(patience).into_iter().filter(|n| n.text == text).map(|n| n.running).collect()
    }

    // One test: `news` is shared, so two at once would take each other's.
    #[test]
    fn slow_work_is_told_once_and_again_when_it_ends() {
        let hour = Duration::from_secs(3600);
        drop(begin("being quick"));
        assert!(about("being quick", Duration::ZERO).is_empty());

        let work = begin("committing");
        assert!(about("committing", hour).is_empty());
        assert_eq!(about("committing", Duration::ZERO), [true]);
        assert!(about("committing", Duration::ZERO).is_empty());
        drop(work);
        assert_eq!(about("committing", hour), [false]);
        assert!(about("committing", Duration::ZERO).is_empty());
    }
}

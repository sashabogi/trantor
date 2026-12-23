//! The PATH a login shell has, asked once per app run. A shell that answers too late is not a
//! shell without an answer: the usual folders serve meanwhile, and it is asked again (#16846).
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

const FIRST: Duration = Duration::from_secs(30);
/// Nothing waits for a later try, so it may take its time.
const LATER: Duration = Duration::from_secs(300);
const AGAIN: Duration = Duration::from_secs(60);

pub(crate) enum Answer {
    Known(String),
    /// The shell was too slow. This is the PATH without it.
    Late(String),
}

enum State {
    Unasked,
    Known(String),
    Late { path: String, since: Instant, asking: bool },
}

pub(crate) struct Memory(Mutex<State>);

impl Memory {
    pub(crate) const fn new() -> Self {
        Self(Mutex::new(State::Unasked))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn path(&'static self, ask: fn(Duration) -> Answer) -> String {
        self.path_after(ask, AGAIN)
    }

    fn path_after(&'static self, ask: fn(Duration) -> Answer, again: Duration) -> String {
        let mut state = self.state();
        match &mut *state {
            State::Known(path) => return path.clone(),
            State::Late { path, since, asking } => {
                if !*asking && since.elapsed() >= again {
                    *asking = true;
                    std::thread::spawn(move || {
                        let answer = ask(LATER);
                        self.keep(&mut self.state(), answer)
                    });
                }
                return path.clone();
            }
            State::Unasked => {}
        }
        // Held while asking: the others wait for this one shell instead of starting their own.
        self.keep(&mut state, ask(FIRST))
    }

    fn keep(&self, state: &mut State, answer: Answer) -> String {
        let (next, path) = match answer {
            Answer::Known(path) => (State::Known(path.clone()), path),
            Answer::Late(path) => {
                let since = Instant::now();
                (State::Late { path: path.clone(), since, asking: false }, path)
            }
        };
        *state = next;
        path
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    #[test]
    fn a_late_shell_is_asked_again_and_its_answer_kept() {
        static ASKED: AtomicU32 = AtomicU32::new(0);
        static MEMORY: Memory = Memory::new();
        fn ask(_: Duration) -> Answer {
            match ASKED.fetch_add(1, Ordering::SeqCst) {
                0 => Answer::Late("/fallback".into()),
                _ => Answer::Known("/nvm:/fallback".into()),
            }
        }
        assert_eq!(MEMORY.path_after(ask, AGAIN), "/fallback");
        assert_eq!(MEMORY.path_after(ask, AGAIN), "/fallback");
        assert_eq!(ASKED.load(Ordering::SeqCst), 1, "not once per command");
        let deadline = Instant::now() + Duration::from_secs(20);
        while MEMORY.path_after(ask, Duration::ZERO) != "/nvm:/fallback" {
            assert!(Instant::now() < deadline, "the timeout was kept for the whole run");
            std::thread::yield_now();
        }
        MEMORY.path_after(ask, Duration::ZERO);
        assert_eq!(ASKED.load(Ordering::SeqCst), 2);
    }
}

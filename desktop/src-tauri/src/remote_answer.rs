//! The final phone answer reads and writes, with herdr injected for crate tests.
use super::*;

trait Terminal {
    fn scroll(&self) -> Result<u64, String>;
    fn screen(&self) -> Result<String, String>;
    fn blocked(&self) -> Option<bool>;
    fn send_text(&self, keys: &str) -> Result<(), String>;
    fn type_answer(&self, keys: &str) -> Result<(), String>;
    fn press(&self, keys: &[&'static str]) -> Result<(), String>;
}

struct LiveTerminal<'a>(&'a str);
impl Terminal for LiveTerminal<'_> {
    fn scroll(&self) -> Result<u64, String> {
        herdr::pane_scroll(self.0, None).map(|scroll| scroll.offset_from_bottom)
    }
    fn screen(&self) -> Result<String, String> { panes::visible_screen_checked(self.0) }
    fn blocked(&self) -> Option<bool> {
        herdr::agent_statuses().map(|statuses| statuses.get(self.0).is_some_and(|status| status == "blocked"))
    }
    fn send_text(&self, keys: &str) -> Result<(), String> { herdr::send_text(self.0, keys) }
    fn type_answer(&self, keys: &str) -> Result<(), String> { crate::ask_type::type_answer(self.0, keys) }
    fn press(&self, keys: &[&'static str]) -> Result<(), String> { panes::press_keys(self.0, keys) }
}

struct Guard<'a> {
    check: &'a session_check::Check,
    current: &'a dyn Fn() -> Result<(), panes::PromptDelivery>,
    active: &'a dyn Fn() -> bool,
    begin: &'a dyn Fn() -> bool,
}

pub(super) fn answer_ready(
    prompt: &Value, pane: &str, execution: &ClaimExecution, check: &session_check::Check,
    current: impl Fn() -> Result<(), panes::PromptDelivery>,
) -> panes::PromptDelivery {
    ready(prompt, &crate::desktop_bus_dir().join("asks"), &LiveTerminal(pane), Guard {
        check, current: &current, active: &|| active(execution), begin: &|| begin(execution),
    })
}

enum Prepared {
    Screen(String),
    Choice(bool),
    Text,
}

fn prepare(prompt: &Value, terminal: &impl Terminal, guard: &Guard<'_>) -> Option<Result<Prepared, panes::PromptDelivery>> {
    if let Err(delivery) = (guard.current)() { return Some(Err(delivery)); }
    if prompt["toolId"].as_str().is_some_and(|id| id.starts_with(screen_prompt::ID_PREFIX)) {
        let offset = terminal.scroll().ok()?;
        if offset > 0 {
            return Some(Err(screen_delivery(Err("The terminal on the Mac is scrolled up, so the question can't be checked. Nothing was typed.".into()))));
        }
        return terminal.screen().ok().map(|screen| Ok(Prepared::Screen(screen)));
    }
    if prompt["choice"].as_str().is_some_and(|choice| !choice.is_empty()) {
        return terminal.blocked().map(|blocked| Ok(Prepared::Choice(blocked)));
    }
    Some(Ok(Prepared::Text))
}

fn ready(prompt: &Value, dir: &Path, terminal: &impl Terminal, guard: Guard<'_>) -> panes::PromptDelivery {
    let prepared = match guard.check.retry(|| prepare(prompt, terminal, &guard), guard.active) {
        Ok(Ok(prepared)) => prepared,
        Ok(Err(delivery)) => return delivery,
        Err(error) => return panes::PromptDelivery { outcome: "not_ready", error: Some(error) },
    };
    // After retries, validate the latest question before starting a single send.
    match prepared {
        Prepared::Screen(screen) => screen_delivery(screen_prompt::answer(
            prompt["session"].as_str().unwrap_or_default(), prompt["toolId"].as_str().unwrap_or_default(),
            prompt["choice"].as_str().unwrap_or_default(), || Ok(screen), |keys| {
                if !(guard.begin)() { return Err(CLAIM_LOST.into()); }
                terminal.send_text(keys)
            },
        )),
        Prepared::Choice(blocked) => deliver_choice(prompt, dir, || blocked, |keys| {
            if !(guard.begin)() { return Err(CLAIM_LOST.into()); }
            terminal.press(keys)
        }),
        Prepared::Text => {
            let (_, keys) = match answer_keys(prompt, dir) {
                Ok(answer) => answer,
                Err(delivery) => return delivery,
            };
            if !(guard.begin)() {
                return panes::PromptDelivery { outcome: "not_ready", error: Some(CLAIM_LOST.into()) };
            }
            answer_result(terminal.type_answer(&keys))
        }
    }
}

#[cfg(test)]
#[path = "remote_answer_tests.rs"]
mod tests;

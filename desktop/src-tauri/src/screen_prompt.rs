//! A numbered question on a waiting session's own screen, for the phone. The hook's note can be about
//! another tool, the screen is what gets answered. A choice is sent only when that question is still there.
use serde_json::{json, Value};
use std::hash::{Hash, Hasher};

pub(crate) const ID_PREFIX: &str = "screen_";
const CHOICE_PREFIX: &str = "row:";
const ROWS_MAX: usize = 9;

#[derive(Debug, Hash, PartialEq)]
struct Question {
    title: String,
    text: String,
    options: Vec<String>,
}

#[derive(Debug, PartialEq)]
pub(crate) struct ScreenPrompt {
    question: Question,
    selected: usize,
}

fn is_rule(row: &str) -> bool {
    let row = row.trim();
    row.starts_with("────") || row.starts_with("╌╌╌╌")
}

/// "Esc to cancel", "Enter to confirm": the line under the choices, which proves that they are live.
fn is_footer(row: &str) -> bool {
    let row = row.to_ascii_lowercase();
    ["esc to ", "enter to "].iter().any(|key| row.contains(key))
}

/// A row that wants words can't be answered by picking it.
fn needs_more(label: &str) -> bool {
    label.to_ascii_lowercase().starts_with("type something")
}

/// A list of boxes to tick takes a key for each box and one to submit.
fn has_box(row: &str) -> bool {
    row.contains(['☐', '☑', '☒']) || ["[ ]", "[x]", "[✔]"].iter().any(|mark| row.contains(mark))
}

pub(crate) fn read(screen: &str) -> Option<ScreenPrompt> {
    let rows = crate::asks::dialog_rows(screen);
    let footer = rows.len().checked_sub(1).filter(|last| is_footer(rows[*last]))?;
    let first = rows[..footer].iter().rposition(|row| matches!(crate::asks::numbered_option(row), Some((1, _))))?;
    let mut options = Vec::<String>::new();
    let mut selected = None;
    for row in &rows[first..footer] {
        // Lines between two rows describe the one above.
        let Some((number, label)) = crate::asks::numbered_option(row) else { continue };
        if number != options.len() + 1 || label.is_empty() || has_box(row) { return None; }
        if row.trim_start().starts_with('❯') && selected.replace(options.len()).is_some() { return None; }
        options.push(crate::panes::bound_text(label).chars().take(300).collect());
    }
    if !(2..=ROWS_MAX).contains(&options.len()) { return None; }
    let top = rows[..first].iter().rposition(|row| row.trim_start().starts_with("────")).map_or(0, |rule| rule + 1);
    let above: Vec<&str> = rows[top..first].iter().map(|row| row.trim()).filter(|row| !is_rule(row)).collect();
    let asked = above.iter().rposition(|row| row.trim_end().ends_with('?')).filter(|at| above.len() - at <= 3)?;
    // A quoted question runs over as many rows as it needs.
    let begins = above[..asked].iter().rposition(|row| !row.starts_with('│')).map_or(0, |row| row + 1);
    let begins = if above[asked].starts_with('│') { begins } else { asked };
    let words: Vec<&str> = above[begins..=asked].iter().map(|row| row.trim_start_matches('│').trim()).collect();
    let title = crate::panes::bound_text(&words.join(" "));
    let mut text: Vec<&str> = above[..begins].iter().map(|row| row.trim_start_matches('│').trim())
        .filter(|row| !row.starts_with("(ctrl+o")).collect();
    // The hub cuts a title at 300 characters.
    if title.chars().count() > 300 { text.push(&title); }
    // The buttons carry the choices; only what is said about them is still missing. Never the cursor, it moves.
    let choices = &rows[first..footer];
    if choices.iter().any(|row| crate::asks::numbered_option(row).is_none()) {
        text.extend(choices.iter().map(|row| row.trim_start().trim_start_matches('❯').trim()));
    }
    Some(ScreenPrompt {
        question: Question { title: title.chars().take(300).collect(), text: crate::panes::screen_lines(&text.join("\n")), options },
        selected: selected?,
    })
}

/// Claude Code counts down inside the question ("will automatically block this request in 1:18"). The time
/// left is not part of what is asked: with it in the id, a question became a new one every few seconds and an
/// answer that waited for Touch ID was thrown away. Only that sentence is touched, never the command above it.
fn without_countdown(text: &str) -> String {
    const PHRASE: &str = "Claude Code will automatically ";
    let Some(at) = text.rfind(PHRASE) else { return text.to_string() };
    let (asked, sentence) = text.split_at(at);
    let mut out = asked.to_string();
    let mut after_in = false;
    // A shorter time can also move the line breaks of this sentence.
    for word in sentence.split_whitespace() {
        let time = after_in && word.starts_with(|c: char| c.is_ascii_digit())
            && word.chars().all(|c| c.is_ascii_digit() || matches!(c, ':' | 'h' | 'm' | 's' | ',' | '.'));
        if !time {
            after_in = word == "in";
            out.push_str(word);
            out.push(' ');
        }
    }
    out
}

impl ScreenPrompt {
    fn id(&self, session: &str) -> String {
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        let Question { title, text, options } = &self.question;
        (session, title, without_countdown(text), options).hash(&mut hash);
        format!("{ID_PREFIX}{:016x}", hash.finish())
    }

    /// The hub's `prompt` object. The kind is one every phone since 0.1.0 (40) draws with buttons.
    pub(crate) fn offer(&self, session: &str, since: u64) -> Value {
        let options: Vec<_> = self.question.options.iter().enumerate()
            .filter(|(_, label)| !needs_more(label))
            .map(|(row, label)| json!({"id": format!("{CHOICE_PREFIX}{row}"), "label": label})).collect();
        json!({"id": self.id(session), "kind": "permission", "title": self.question.title,
            "text": self.question.text, "answerable": !options.is_empty(), "options": options, "since": since})
    }

    fn keys(&self, choice: &str) -> Option<String> {
        let row: usize = choice.strip_prefix(CHOICE_PREFIX)?.parse().ok()?;
        self.question.options.get(row).filter(|label| !needs_more(label))?;
        let (key, steps) = if row < self.selected { ("\x1b[A", self.selected - row) } else { ("\x1b[B", row - self.selected) };
        Some(format!("{}\r", key.repeat(steps)))
    }
}

/// Ok(true): sent. Ok(false): that question is no longer on the screen, nothing was typed.
pub(crate) fn answer(
    session: &str,
    id: &str,
    choice: &str,
    screen: impl FnOnce() -> Result<String, String>,
    send: impl FnOnce(&str) -> Result<(), String>,
) -> Result<bool, String> {
    let Some(prompt) = read(&screen()?).filter(|prompt| prompt.id(session) == id) else { return Ok(false) };
    let keys = prompt.keys(choice).ok_or("That choice is not offered for this prompt. Nothing was typed.")?;
    send(&keys).map(|()| true)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TWO_TOOLS: &str = "⏺ Bash(grep -rn total src; echo done)\n  ⎿  Waiting…\n› Message from @duty: your inbox has 1 unread\n────────────────────────────\n Tool use\n Example Notes — Read Comments Tool: (MCP)\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌\n page: \"harbor\"\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌\n About the tool:\n │ Reads the comments. The user is asked before each read.\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n tab to amend · ctrl+x r to report unwanted prompt · esc to cancel\n──────────────────── harbor ─\n";
    const PICKER: &str = "● Reading the brief first.\n────────────────────────────\n  Ask  Clinic   Names   Submit\n\n  │ The brief allows demo data only. Which clinic should the pictures\n  │ come from?\n    1. Demo clinic (Recommended)\n       Made-up patients, full book.\n  ❯ 2. Skip them\n       Leave the pictures out for now.\n    3. Type something else\n\n  ↑/↓ to navigate · enter to select · esc to cancel\n";

    #[test]
    fn a_permission_beside_other_tools_is_offered_with_its_own_rows() {
        let offer = read(TWO_TOOLS).unwrap().offer("sid", 7);
        assert_eq!(offer["title"], "Do you want to proceed?");
        assert_eq!(offer["options"], json!([{"id": "row:0", "label": "Yes"}, {"id": "row:1", "label": "No"}]));
        assert_eq!(offer["answerable"], true);
        let text = offer["text"].as_str().unwrap();
        assert!(text.contains("Read Comments Tool") && text.contains("harbor"), "{text}");
        assert!(!text.contains("Message from") && !text.contains("╌╌") && !text.contains("grep"), "only the question: {text}");
    }

    #[test]
    fn a_picker_leaves_out_the_row_that_wants_words() {
        let prompt = read(PICKER).unwrap();
        let offer = prompt.offer("sid", 7);
        assert_eq!(offer["title"], "The brief allows demo data only. Which clinic should the pictures come from?");
        assert_eq!(offer["options"].as_array().unwrap().len(), 2);
        assert_eq!(prompt.keys("row:0").as_deref(), Some("\x1b[A\r"));
        assert_eq!(prompt.keys("row:1").as_deref(), Some("\r"));
        assert_eq!(prompt.keys("row:2"), None);
    }

    #[test]
    fn a_long_question_is_whole_in_the_text() {
        let long = format!("Which clinic, {}and why?", "with its own calendar, ".repeat(20));
        let offer = read(&PICKER.replace("The brief allows demo data only. Which clinic should the pictures", &long)).unwrap().offer("sid", 7);
        assert_eq!(offer["title"].as_str().unwrap().chars().count(), 300);
        assert!(offer["text"].as_str().unwrap().contains("and why? come from?"));
    }

    #[test]
    fn nothing_is_offered_without_a_live_list_of_choices() {
        for screen in ["", "Do you want to proceed?\n ❯ 1. Yes\n   2. No\n", "Plan:\n1. Read\n2. Write\nesc to interrupt\n",
            &TWO_TOOLS.replace('❯', " "), &TWO_TOOLS.replace("2. No", "3. No"), &format!("{TWO_TOOLS}\nReady\n")] {
            assert_eq!(read(screen), None, "{screen}");
        }
        assert_eq!(read(&TWO_TOOLS.replace("1. Yes", "1. [ ] One")), None, "boxes need more than one key");
        assert_eq!(read(&TWO_TOOLS.replace("1. Yes", "1. ☐ One")), None);
    }

    /// The operator's screen of 2026-12-27: the answer was dropped while Touch ID was open.
    const COUNTDOWN: &str = "────────────────────────────\n Bash command\n\n   npm run build; tail -5 build.log\n   Run the production build\n\n Claude Code can't be sure it read this command the way the shell will.\n ⚠ Claude Code will automatically block this request in 1:18, to avoid\n holding up an unattended session\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend\n";

    #[test]
    fn a_countdown_leaves_the_question_the_same() {
        let offer = |screen: &str| read(screen).unwrap().offer("sid", 7);
        let first = offer(COUNTDOWN);
        assert!(first["text"].as_str().unwrap().contains("1:18"), "the person still sees the time left");
        for later in ["1:15", "0:59", "45s", "1m 5s"] {
            let screen = COUNTDOWN.replace("1:18", later);
            assert_eq!(offer(&screen)["id"], first["id"], "{later}");
            let sent = std::cell::RefCell::new(String::new());
            let id = first["id"].as_str().unwrap();
            assert_eq!(answer("sid", id, "row:0", || Ok(screen), |keys| { *sent.borrow_mut() = keys.into(); Ok(()) }), Ok(true));
            assert_eq!(*sent.borrow(), "\r");
        }
        let wrapped = COUNTDOWN.replace("in 1:18, to avoid\n holding", "in 9s, to avoid holding");
        assert_eq!(offer(&wrapped)["id"], first["id"], "the line can break elsewhere");
        for other in [("tail -5", "tail -50"), ("npm run build;", "npm run deploy;"), ("block this request", "allow this request")] {
            assert_ne!(offer(&COUNTDOWN.replace(other.0, other.1))["id"], first["id"], "{} is another question", other.1);
        }
        // The same words inside a command are the command.
        let quoted = COUNTDOWN.replace("npm run build;", "echo Claude Code will automatically run in 5; ");
        assert_ne!(offer(&quoted)["id"], offer(&quoted.replace("run in 5", "run in 6"))["id"]);
    }

    #[test]
    fn a_choice_is_sent_only_to_the_question_it_was_made_for() {
        let id = read(TWO_TOOLS).unwrap().offer("sid", 7)["id"].as_str().unwrap().to_string();
        let sent = std::cell::RefCell::new(Vec::new());
        let go = |screen: &str, session: &str, choice: &str| answer(session, &id, choice, || Ok(screen.into()), |keys| { sent.borrow_mut().push(keys.to_string()); Ok(()) });
        // The cursor may have moved, and other lines may have arrived above.
        assert_eq!(go(&format!("more output\n{}", TWO_TOOLS.replace("❯ 1. Yes\n   2.", "  1. Yes\n ❯ 2.")), "sid", "row:0"), Ok(true));
        assert_eq!(go(TWO_TOOLS, "sid", "row:1"), Ok(true));
        assert_eq!(*sent.borrow(), ["\x1b[A\r", "\x1b[B\r"]);
        assert_eq!(go(&TWO_TOOLS.replace("harbor\"", "lantern\""), "sid", "row:0"), Ok(false), "another call of the same tool");
        assert_eq!(go(PICKER, "sid", "row:0"), Ok(false));
        assert_eq!(go(TWO_TOOLS, "other", "row:0"), Ok(false));
        assert!(go(TWO_TOOLS, "sid", "row:5").is_err());
        assert!(answer("sid", &id, "row:0", || Err("late".into()), |_| panic!("nothing may be sent")).is_err());
        assert_eq!(sent.borrow().len(), 2);
    }
}

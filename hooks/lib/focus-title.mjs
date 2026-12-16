// The focus card's title, derived from an operator prompt (#16829). Pure text rules, no I/O: the
// UserPromptSubmit hook (hooks/prompt-focus.mjs) decides WHETHER a prompt is a focus and what the
// card is called from here, and test/hooks/test-focus-title.mjs exercises the same functions.

// A prompt that is JUST an acknowledgement/continuation (anchored to end) — not a new focus.
export const ACK = /^(y|yes|yep|yeah|ok|okay|sure|go|go ahead|continue|proceed|do it|please|thanks|thank you|ty|next|k|cool|nice|great|perfect|sounds good|👍)[\s.!]*$/i;

// HARNESS-INJECTED prompts are not a human's focus. A CLOSED list of known prefixes, not "starts
// with <": a paste merely happens to start with a tag, and a human quoting JSON is still a human.
// (The old ^\s*[<{[] heuristic silently dropped every pasted operator prompt, #11110.)
const HARNESS_MARKERS = [
  "<task-notification", "<system-reminder", "<teammate-message", "<cross-session-message",
  "<command-name", "<environment_context", "[SYSTEM NOTIFICATION",
];
export const isHarnessInjection = (t) => HARNESS_MARKERS.some(m => String(t || "").startsWith(m));

// Prompts trantor itself types into a session. They arrive as ordinary prompts, so each one used to
// become the session's focus card and its header: after a baton pass every project read "You have
// just taken over via handoff…" (#16829). A closed list of prefixes, each named by its sender:
//   handoff kickoff   desktop succession KICKOFF_PROMPT, bin/baton-pane.mjs, hooks/lib/handoff.mjs RECAP_CMD
//   crew boot prompt  bin/crew-runner.mjs
//   runner wake       bin/crew-runner.mjs bus delivery
//   duty nudge        lib/duty-nudges.mjs dutyNudgeDirective
// desktop/src/v2/screens/Workspace/sessionTitle.ts carries the same list for the Chat header.
const BOILERPLATE_PREFIXES = [
  "You have just taken over via handoff",
  "You just joined (your arrival was",
  "NEW BUS MESSAGE for you:",
  "NEW BUS MESSAGES for you:",
  "MECHANICAL DUTY NUDGE REQUIREMENT",
];
export function isBoilerplatePrompt(t) {
  const s = String(t || "").trim().replace(/^["'`]+\s*/, "");
  return BOILERPLATE_PREFIXES.some(m => s.startsWith(m));
}

// A paste arrives wrapped in `<pasted_content id="…">…</pasted_content>`: the wrapper is transport,
// not content — the operator typed what is inside (#10027's chat.rs rule, same channel). Peel it so
// the marker check and the focus title see the words, never the tag. Unwrapped text passes through.
export function unwrapPasted(t) {
  const s = String(t || "").trim();
  if (!s.startsWith("<pasted_content")) return s;
  const gt = s.indexOf(">");
  if (gt < 0) return s;
  const close = s.lastIndexOf("</pasted_content>");
  return (close > gt ? s.slice(gt + 1, close) : s.slice(gt + 1)).trim();
}

// CC 2.1.299 runs the hook BEFORE a slash command expands, so it sees the raw `/foo args`.
// A bare command is never a focus; with arguments the focus is the arguments. Anchored on
// `/name` then whitespace or end, so an absolute path ("/Users/x/y") is not a command.
const SLASH_COMMAND = /^\/[A-Za-z][\w:.-]*(?:\s+([\s\S]*))?$/;
export function stripSlashCommand(text) {
  const m = SLASH_COMMAND.exec(text);
  return m ? (m[1] || "").trim() : text;
}

const IMAGE_MARKER = /\[Image #\d+\]/g;
const PASTED_BLOCK = /<pasted_content\b[^>]*>[\s\S]*?(?:<\/pasted_content>|$)/g;
const PASTED_TAG = /<\/?pasted_content\b[^>]*(?:>|$)/g;
const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();
const MIN_WORDS = 12;   // the hook's own floor for "this is a focus, not a continuation"

// The operator's words in a prompt that may carry screenshot markers and pastes anywhere, not only
// as the first character: "[Image #10] [Image #11] <pasted_content id=…" was titled verbatim. What
// the operator TYPED around a paste names the work better than the paste does, so typed words win
// when there are enough of them; a prompt that is only a paste falls back to the pasted words.
export function operatorWords(prompt) {
  const raw = String(prompt || "");
  const typed = squash(raw.replace(PASTED_BLOCK, " ").replace(IMAGE_MARKER, " "));
  if (typed.length >= MIN_WORDS) return typed;
  return squash(raw.replace(PASTED_TAG, " ").replace(IMAGE_MARKER, " "));
}

// The first sentence long enough to name work. A boundary is end punctuation followed by a capital,
// so "e.g. the", "2.1.108" and "foo.mjs" do not split.
function firstRealSentence(s) {
  const parts = s.split(/(?<=[.!?])\s+(?=[A-Z])/);
  let head = "";
  for (const part of parts) {
    head = head ? `${head} ${part}` : part;
    if (head.replace(/[.!?\s]+$/, "").length >= MIN_WORDS) return head;
  }
  return s;
}

export function titleFrom(prompt) {
  let s = operatorWords(prompt);
  // strip a leading politeness/imperative wrapper so the card reads as the WORK, not "can you please…"
  s = s.replace(/^(please|can you|could you|would you|hey,?|ok,?|now,?|let's|lets|i want you to|i'd like you to|i need you to|go ahead and)\s+/i, "");
  return firstRealSentence(s).slice(0, 120);
}

/** The text a prompt contributes as a focus, or "" when the prompt is not a new focus at all. */
export function focusText(prompt) {
  const trimmed = squash(prompt);
  const text = stripSlashCommand(unwrapPasted(trimmed));   // a paste's wrapper is transport; a raw /command is not the work
  // skip empties, tiny continuations, and pure acks — they're not a new focus
  if (!text || text.length < MIN_WORDS || ACK.test(text)) return "";
  // The Accounts ask drill launches a real Claude session, so its scripted prompt traverses the
  // hook just like operator work. It is harness traffic, though, and must never become a focus card.
  if (/\bTRANTOR ASK DRILL\b/.test(text)) return "";
  // Task notifications, hook reminders and protocol frames arrive through the same UserPromptSubmit
  // channel, and carding one titled a board card "<task-notification> <task-id>bavlqfmzq</task-id>…"
  // — pure noise a human cannot read.
  if (isHarnessInjection(text) || isBoilerplatePrompt(text)) return "";
  // Screenshots alone say nothing the board can show.
  if (operatorWords(text).length < MIN_WORDS) return "";
  return text;
}

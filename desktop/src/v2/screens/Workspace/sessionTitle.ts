// What the Chat header calls a session (#16829): the project, then what the session is doing.
// The header used to be the session's first user message, which after a baton pass is always the
// handoff kickoff, so every project's orchestrator read the same sentence.
import { cleanTitle } from "../../../shared/Avatar";

// Prompts trantor itself types into a session; none of them says what the session is doing.
// The same closed list as hooks/lib/focus-title.mjs, which keeps them off the board.
const BOILERPLATE_PREFIXES = [
  "You have just taken over via handoff",   // succession KICKOFF_PROMPT, bin/baton-pane.mjs, RECAP_CMD
  "You just joined (your arrival was",      // crew boot prompt
  "NEW BUS MESSAGE for you:",               // runner wake
  "NEW BUS MESSAGES for you:",
  "MECHANICAL DUTY NUDGE REQUIREMENT",      // lib/duty-nudges.mjs
];

export function isBoilerplatePrompt(text: string): boolean {
  const t = text.trim().replace(/^["'`]+\s*/, "");
  return BOILERPLATE_PREFIXES.some(m => t.startsWith(m));
}

const MAX_FOCUS = 120;

/** One readable line of what a prompt or card title asks for, or null when it names no work. */
export function focusLine(raw: string | null | undefined): string | null {
  const text = String(raw ?? "");
  if (!text.trim() || isBoilerplatePrompt(text)) return null;
  const clean = cleanTitle(text);
  if (clean === "untitled" || isBoilerplatePrompt(clean)) return null;
  return clean.length > MAX_FOCUS ? `${clean.slice(0, MAX_FOCUS - 1).trimEnd()}…` : clean;
}

/** A card as one line: the board's own summary when it has one, else the cleaned title. */
export function cardLine(card: { title: string; summary?: string } | null | undefined): string | null {
  if (!card) return null;
  return focusLine(card.summary) ?? focusLine(card.title);
}

/** Only task metadata names a session. Raw transcript prompts are never header titles. */
export function sessionHeaderTitle(input: {
  project: string;
  card?: { title: string; summary?: string; source?: string } | null;
  prompts?: readonly string[];
  handoffTask?: string | null;
}): string {
  const project = input.project.trim();
  const card = input.card;
  // Session and Capture cards can hold verbatim operator dictation until summarized.
  const focus = focusLine(card?.summary) ?? focusLine(input.handoffTask) ??
    (card && card.source !== "session" && card.source !== "capture" ? focusLine(card.title) : null);
  if (!project) return focus ?? "New chat";
  return focus ? `${project} · ${focus}` : project;
}

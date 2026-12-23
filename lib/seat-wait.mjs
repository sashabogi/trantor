// #17932: what a seat waits for and what ends the wait, read from its record. Status lines are written from this,
// so no two of them can disagree.
import { parkDescription } from "./runner-park.mjs";

const NEVER = Number.MAX_SAFE_INTEGER;
const count = n => `${n} message${n === 1 ? "" : "s"}`;

export function seatWait(state, now = Date.now()) {
  const held = state?.wake?.length || 0;
  const park = state?.park;
  if (park) {
    return { for: "park", reason: park.reason, held, until: park.until < NEVER ? park.until : 0,
      ends: park.bounded ? "the time below or a direct message" : park.until < NEVER ? "the time below" : "a restart of the seat" };
  }
  if (state?.ask) return { for: "answer", ask: state.ask.id, held, until: 0, ends: `an answer from ${state.ask.to || "the assigner"}` };
  if (held && state.attempts?.retryAt > now) return { for: "retry", held, until: state.attempts.retryAt, ends: "the next attempt" };
  return { for: held ? "turn" : "message", held, until: 0, ends: held ? "the next turn" : "a new message" };
}

/// What a runner says on the bus when it starts. `damaged` is where its unreadable record went.
export function startLine(agent, state, { model = "", revive = "", damaged = "", now = Date.now() } = {}) {
  const wait = seatWait(state, now);
  if (damaged) {
    const got = wait.held ? `${count(wait.held)} recovered from the older copy` : "no owed message found in an older copy";
    return `${agent} reporting — its saved state could not be read and is kept as ${damaged}; ${got}. Check your open contracts with this seat and send again what is missing`;
  }
  if (wait.for === "park") return `${agent} reporting — ${parkDescription(state.park, now, revive)}`;
  if (wait.held) return `${agent} reporting — ${wait.held} owed message(s) re-queued after runner restart${wait.for === "answer" ? "; waiting for the assigner’s answer" : ""}`;
  return `${agent} reporting — ready for a contract${model ? ` (${model})` : ""}`;
}

/// One sentence for a seat that holds work without a turn running, "" when it holds none.
export function holdLine(state, now = Date.now()) {
  const wait = seatWait(state, now);
  if (wait.for === "answer") return `waits for ${wait.ends} to question #${wait.ask}${wait.held ? `, holding ${count(wait.held)}` : ""}`;
  if (wait.for === "retry") return `holds ${count(wait.held)} until the next attempt at ${new Date(wait.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  return "";
}

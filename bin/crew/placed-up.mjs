// #18236: a seat goes to the default machine, and starts here only when it surely did not start there.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { normalizeUpSeat } from "../../lib/seat-revival.mjs";
import { readRows } from "./state.mjs";

/** The `trantor up` arguments that repeat these parsed options on another machine. */
export function upArgs({ task, difficulty, persona, awaitContract, job, specs }) {
  const args = ["--task", task, "--difficulty", difficulty];
  if (persona) args.push("--as", persona);
  if (job) args.push("--job", job);
  if (awaitContract) args.push("--await-contract");
  return [...args, ...specs];
}

/** The seat these options name, if it was started on this machine before. "" for a new seat. */
export function seatLivingHere(ctx, options) {
  const { persona } = normalizeUpSeat(options);
  if (!persona) return "";
  const known = existsSync(join(ctx.home, ".agent-bus", "personas", encodeURIComponent(ctx.project), `${persona}.json`))
    || readRows(ctx).some(row => row.project === ctx.project && row.persona === persona);
  return known ? persona : "";
}

export const seatsOn = (names, machine) => String(names || "").split(",").filter(Boolean).map(seat => ({ seat, machine }));

/** The specs that surely did not start, or null when that is not certain. Only the two fields the other
 *  machine's `trantor up --json` sets for this count, never the text of its reason. */
export function surelyUnstarted(result, specs) {
  if (result.ok) return [];
  if (result.nothingStarted === true) return specs;
  if (!Array.isArray(result.notStarted) || !result.notStarted.length) return null;
  const left = [...result.notStarted];
  const matched = specs.filter(spec => {
    const at = left.indexOf(spec);
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  });
  return left.length ? null : matched;
}

async function attempt(there, specs) {
  try { return await there(specs); }
  catch (error) { return { ok: false, reason: error.message, nothingStarted: error.nothingStarted === true, beforeStart: error.nothingStarted === true }; }
}

function describe(refused) {
  const reasons = [...new Set(refused.map(row => row.reason))];
  return reasons.map(reason => `${refused.filter(row => row.reason === reason).map(row => row.spec).join(", ")} (${reason})`).join("; ");
}

const oneLine = text => String(text || "it gave no reason").replace(/\s+/g, " ").trim();
const names = seats => seats.map(row => row.seat).join(",");

// #19113: a machine answers a sign-in check in a moment of doubt (a token refresh) — the doubt is
// asked twice, and only a second no is believed. A first no never starts anything: the check runs
// before any seat spawns.
export const SIGNIN_DOUBT = /signed out|not signed in/i;
export async function startThereAskedTwice(machine, args, startThere, { say = console.error, pause = ms => new Promise(done => setTimeout(done, ms)), pauseMs = 5000 } = {}) {
  let result = await startThere(machine, args);
  if (result.ok || !SIGNIN_DOUBT.test(String(result.reason || ""))) return result;
  say(`[crew] ${machine} answered "${oneLine(result.reason)}" — asking again to be sure`);
  await pause(pauseMs);
  result = await startThere(machine, args);
  if (!result.ok) result = { ...result, reason: `${result.reason} (asked twice, same answer)` };
  return result;
}

/** All seats in one start first. When that starts nothing and names no machine-wide cause, one by one, so a
 *  seat that can run there does. `uncertain` stops everything: a second start could double a seat. */
async function startThere(machine, specs, there) {
  const seats = [], refused = [];
  let groups = [specs];
  while (groups.length) {
    const group = groups.shift();
    const result = await attempt(there, group);
    const missing = surelyUnstarted(result, group);
    if (!missing) return { seats, refused, uncertain: result };
    if (missing.length === group.length && group.length > 1 && !result.beforeStart) { groups = group.map(spec => [spec]); continue; }
    if (missing.length < group.length) seats.push(...seatsOn(result.seat, machine));
    refused.push(...missing.map(spec => ({ spec, reason: oneLine(result.reason) })));
  }
  return { seats, refused };
}

export async function upThereOrHere({ machine, specs, there, here, say = console.error, allowHere = true }) {
  const { seats, refused, uncertain } = await startThere(machine, specs, there);
  if (uncertain) {
    const rest = refused.length ? ` Not started anywhere: ${describe(refused)}.` : "";
    return { ok: false, machine, uncertain: true, seat: uncertain.seat || names(seats), seats, reason: `${uncertain.reason || "The remote start gave no reason."}${rest}` };
  }
  if (!refused.length) return { ok: true, machine, seat: names(seats), seats };
  const fallbackReason = describe(refused);
  // #19113: a hub-chosen machine refusing never starts the seat here by the back door.
  if (!allowHere || !here) {
    return { ok: false, machine, seat: names(seats), seats, refused, reason: `meant for ${machine}: ${fallbackReason}`, fallbackReason };
  }
  say(`[crew] meant for ${machine}, starting here instead: ${fallbackReason}`);
  try {
    const local = await here(refused.map(row => row.spec));
    const all = [...seats, ...local.seats];
    return { ok: local.ok, seat: names(all), seats: all, fallbackReason };
  } catch (error) {
    const failed = { ok: false, seat: names(seats), seats, fallbackReason, reason: `${error.message} (meant for ${machine}: ${fallbackReason})` };
    if (error.alternatives) failed.alternatives = error.alternatives;
    return failed;
  }
}

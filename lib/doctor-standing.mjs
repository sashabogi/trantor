// The doctor under the monitoring doctrine (#15475): a standing condition is reported ONCE, with
// how long it has stood — never once per event. The rows below turn a pile of repeated findings
// into state, so the one current problem stays visible.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { asNumber, asRecord, asString } from "./decode.mjs";

// How long a duty-reach episode stays news. The hub escalates only ids younger than a day, so past
// this the doctor stops repeating a failure that has simply been standing.
export const DUTY_EPISODE_MS = 24 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;

export function standingAge(ms) {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (24 * 60))}d`;
}

// The projects with a session the fleet hub counts as online. null means the roster could not be
// read: unknown is never the same as "nobody is live".
export function liveProjects(roster) {
  const peers = asRecord(roster)?.peers;
  if (!Array.isArray(peers)) return null;
  const live = new Set();
  for (const entry of peers) {
    const peer = asRecord(entry);
    const project = peer ? asString(peer.project) : null;
    if (peer?.online === true && project) live.add(project);
  }
  return live;
}

// frozenProjects in the machine config is the operator's "this one is quiet on purpose".
export function pausedProjects(config) {
  const listed = asRecord(config)?.frozenProjects;
  return (Array.isArray(listed) ? listed : []).map(asString).filter(Boolean);
}

// One pass over the hub's duty-reach failures. `live` rows are red and say how long the episode has
// stood; `dormant` projects are named once, quietly; everything else has stopped being news.
export function dutyEpisodeRows({ failures, now = Date.now(), episodeMs = DUTY_EPISODE_MS, live = null, hasCheckout = () => false, paused = [] }) {
  const rows = { live: [], dormant: [], expired: 0 };
  for (const entry of Array.isArray(failures) ? failures : []) {
    const failure = asRecord(entry);
    const project = failure ? asString(failure.project) || "" : "";
    if (!failure || !project) continue;
    // A hub that predates the episode record stamps only the last report.
    const reportedAt = asNumber(failure.ts);
    const age = asNumber(failure.ageMs);
    const ageMs = Math.max(0, Number.isFinite(age) ? age : now - (Number.isFinite(reportedAt) ? reportedAt : now));
    // Paused on purpose is dormant whatever else is true of the project, and whatever its age.
    if (paused.includes(project)) { rows.dormant.push({ project, ageMs, paused: true }); continue; }
    // Dormant is proven by TWO absences, so an unreadable roster never talks the doctor out of a
    // real failure: with no roster only the age applies.
    if (live && !live.has(project) && !hasCheckout(project)) { rows.dormant.push({ project, ageMs, paused: false }); continue; }
    if (ageMs > episodeMs) { rows.expired++; continue; }
    const focusCard = asNumber(failure.focusCard);
    rows.live.push({
      project, ageMs,
      message: `${asString(failure.text) || `duty seat cannot reach project ${project}`} — failing for ${standingAge(ageMs)}`,
      fix: focusCard ? `open focus card #${focusCard} in ${project}` : `open the ${project} project board; no active focus card was found`,
    });
  }
  rows.dormant.sort((a, b) => b.ageMs - a.ageMs);
  return rows;
}

export function dormantLine(dormant) {
  const names = dormant.map(({ project, ageMs, paused }) => `${project} ${standingAge(ageMs)}${paused ? " (paused on purpose)" : ""}`).join(", ");
  const one = dormant.length === 1;
  return `${dormant.length} dormant project${one ? "" : "s"} (duty cannot reach ${one ? "it" : "them"}, which is not a failure — no live session and no checkout here, or paused on purpose in frozenProjects): ${names}`;
}

// Every identity with an orchestrator row and no checkout, on ONE line, each with the command that
// reclaims it — a rename is repaired by claiming the id inside the renamed checkout.
export function orphanLine(orphans, { pinned = [] } = {}) {
  const names = orphans.map(id => (pinned.includes(id) ? `${id} (pinned)` : id)).join(", ");
  const commands = orphans.map(id => `trantor project ${id}`).join("; ");
  const one = orphans.length === 1;
  return `${orphans.length} orphaned identit${one ? "y" : "ies"} (an orchestrator session row with no checkout on this machine carrying the id): ${names} — reclaim ${one ? "it" : "each"} inside its checkout, where the pin, board and orchestrator row then follow the id: ${commands}`;
}

// ── gone seats (#15770) ──────────────────────────────────────────────────────────────────────
// `trantor up` gives a seat a worktree under ~/.agent-bus/worktrees/<project>/<agent> and a row on
// its hub; `trantor down` takes both away and writes `stopped` in the seat's ledger; idle retirement
// writes retired-<persona>-<project>.json and keeps the worktree.

// Each of those leaves the pending queue behind. A queue whose seat was ended on purpose, or has
// neither worktree nor hub row left, is leftover mail, not a live stall.

// The persona and project behind a queue, as the runner wrote them into the file. An older file
// names only the project, so the persona is then recovered from the file name against it.
export function queueSeat(seat, snapshot) {
  const record = asRecord(snapshot);
  const project = asString(record?.project) || "";
  const name = String(seat);
  const persona = asString(record?.persona) || (project && name.endsWith(`-${project}`) ? name.slice(0, -project.length - 1) : "");
  return { persona, project };
}

// Every seat that still has its worktree here, named the way the runner names its queue file
// (`<agent>-<project>`), so a queue is matched without splitting its name at a hyphen that may
// belong to either half. A root that cannot be read is null: there the absence proves nothing.
export function worktreeSeats(root) {
  let projects;
  try { projects = readdirSync(root, { withFileTypes: true }); } catch { return null; }
  const seats = new Set();
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    let agents;
    try { agents = readdirSync(join(root, project.name), { withFileTypes: true }); } catch { continue; }
    for (const agent of agents) if (agent.isDirectory()) seats.add(`${agent.name}-${project.name}`);
  }
  return seats;
}

// Every seat the hubs still list for THIS machine, as `<agent>-<project>`. A row another machine
// stamped is that machine's seat — the same name can run in two places — and an unlabelled row
// could be either, so it counts here. null when no roster answered: unknown is never the same as
// "no hub knows this seat".
export function registeredSeats(rosters, { machine = "" } = {}) {
  const seats = new Set();
  let answered = false;
  for (const roster of Array.isArray(rosters) ? rosters : []) {
    const peers = asRecord(roster)?.peers;
    if (!Array.isArray(peers)) continue;
    answered = true;
    for (const entry of peers) {
      const peer = asRecord(entry);
      const session = asString(peer?.session) || "";
      const where = asString(peer?.machine) || "";
      const at = session.lastIndexOf(":");
      if (at <= 0 || (machine && where && where !== machine)) continue;
      seats.add(`${session.slice(0, at)}-${session.slice(at + 1)}`);
    }
  }
  return answered ? seats : null;
}

// What the seat's own records say. The runner appends `boot` to its ledger at every start and
// `trantor down` appends `stopped`; a retirement record is never removed, so each counts only
// while no start came after it. A retirement that never completed says nothing.
export function seatEnd({ ledger = "", retired = null } = {}) {
  let boot = 0, stopped = 0;
  for (const line of String(ledger).split("\n")) {
    let row = null;
    try { row = JSON.parse(line); } catch { /* not a ledger row */ }
    const ts = asNumber(asRecord(row)?.ts);
    if (!Number.isFinite(ts)) continue;
    if (row.boot === true) boot = Math.max(boot, ts);
    else if (row.stopped === true) stopped = Math.max(stopped, ts);
  }
  const record = asRecord(retired);
  const retiredAt = record?.phase === "retired" ? asNumber(record.ts) : null;
  if (stopped > 0 && stopped >= boot) return { end: "stopped", at: stopped };
  if (Number.isFinite(retiredAt) && retiredAt >= boot) return { end: "retired", at: retiredAt };
  return { end: "", at: 0 };
}

// Whether the seat's own runner is up, read the way the runner's dead-row sweep reads it: by the
// label on the crew-runner command line (the swap record's label when there is one, else the
// persona), or by `--persona`. A same-named seat in another project reads as alive too: that
// only keeps a queue red, which is the safe way to be wrong.
export function runnerAlive(commands, { persona, label = persona } = {}) {
  const name = asString(persona) || "";
  const tag = asString(label) || name;
  if (!name) return false;
  return (Array.isArray(commands) ? commands : []).some(command => {
    const line = String(command);
    const at = line.indexOf("crew-runner.mjs ");
    if (at < 0) return false;
    const args = line.slice(at + "crew-runner.mjs ".length).trim().split(/\s+/);
    const named = args.indexOf("--persona");
    return args[0] === tag || (named >= 0 && args[named + 1] === name);
  });
}

// The stuck-looking queues whose seat is gone, on either proof: its records say it was stopped or
// retired and its runner is not up; or it has no worktree here AND no hub row from this machine.
// A read that did not answer is unknown, never gone — a seat a hub still lists stays red, and so
// does every seat while no roster answers, and one whose runner is up whatever its records say.
export function goneQueues(queues, { homed, registered }) {
  const vanished = Boolean(homed) && Boolean(registered);
  return (Array.isArray(queues) ? queues : []).filter(queue =>
    (queue.end && queue.alive === false) ||
    (vanished && queue.alive !== true && !homed.has(queue.seat) && !registered.has(queue.seat)));
}

// Every gone seat on ONE line: how much mail it still holds and the command that clears it.
export function goneSeatLine(gone, bus) {
  const total = gone.reduce((sum, queue) => sum + queue.held, 0);
  const one = gone.length === 1;
  const names = gone.map(queue => `${queue.seat} (${queue.held})`).join(", ");
  const files = gone.flatMap(queue => queue.files || [`pending-${queue.seat}.json`]).join(" ");
  return `${gone.length} gone seat${one ? "" : "s"} hold${one ? "s" : ""} ${total} undelivered message(s) (stopped or retired, or no worktree here and no hub row from this machine — the seat no longer exists, so its queue is leftover mail, not a live stall): ${names} — clear: cd ${JSON.stringify(bus)} && rm ${files}`;
}

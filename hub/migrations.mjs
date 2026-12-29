/* oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: These steps read rows saved before the current shape existed. */
// The saved hub state as numbered steps, recorded as state.stateVersion. The JSON file keeps it at
// the top level and Postgres in kv `meta`, so both stores run this one list.
import { latestVersion, pendingSteps, readableFrom } from "../lib/store-steps.mjs";
import { storeRequests } from "./state-step-requests.mjs";

const LOG_ROWS = 40;
const LOG_TEXT = 2000;
const CAPTURE_TEXT = 256 * 1024;
const LOG_BY = 120;

function cleanNotes(task) {
  if (!Array.isArray(task.log)) { delete task.log; return; }
  task.log = task.log
    .filter(e => e && typeof e === "object" && typeof e.text === "string")
    .map(e => ({
      ts: Number.isFinite(Number(e.ts)) && Number(e.ts) > 0 ? Math.floor(Number(e.ts)) : Date.now(),
      by: String(e.by || "").slice(0, LOG_BY),
      text: e.text.replace(/\u0000/g, "").slice(0, e.text.startsWith("capture:") ? CAPTURE_TEXT : LOG_TEXT),
    }))
    .slice(-LOG_ROWS);
  if (!task.log.length) delete task.log;
}

function startTimesAndNotes(state) {
  const now = Date.now();
  for (const task of state.tasks) {
    if (!task || typeof task !== "object") continue;
    if (!task.ts) task.ts = task.history?.[0]?.ts || task.updated || now;
    cleanNotes(task);
  }
}

const isSubagent = task => task?.source === "cc-subagent";
const fingerprint = title => String(title || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80);

// The merge itself is upkeep, see subagent-cards.mjs.
function keyPerSubagentCard(state) {
  for (const task of state.tasks.filter(isSubagent)) {
    task._fp ||= fingerprint(task.title);
    task.count ??= 1;
  }
}

// Before v0.17.37 these costs were read from the parent session and cannot be repaired per card.
function dropInflatedSubagentCosts(state) {
  if (state.subagentCostReset) return;
  for (const task of state.tasks.filter(isSubagent)) {
    if (task.costUsd == null && !task.tokens) continue;
    task.costUsd = null;
    task.tokens = null;
    task.costNote = "reset v0.17.37: the earlier figure was inflated (parent transcript bug)";
  }
  state.subagentCostReset = true;
}

function eventsFromCardHistory(state) {
  if (state.cardEventsBackfilled && state.events.length) return;
  const events = state.tasks.flatMap(t => (t?.history || []).map(h => ({
    ts: h.ts || 0, type: h.from ? "moved" : "created", taskId: t.id, project: t.project,
    title: t.title, from: h.from || null, to: h.to || null, by: h.by || "",
    difficulty: t.difficulty || null, assignee: t.assignee || null,
  }))).sort((a, b) => a.ts - b.ts).slice(-5000);
  if (events.length) {
    // Event ids are shared by every organization in a Postgres database, so continue after the highest.
    const base = Number(state.eventSeq || 0);
    events.forEach((event, i) => { event.id = base + i + 1; });
    state.eventSeq = base + events.length;
    state.events = events;
  }
  state.cardEventsBackfilled = true;
}

function reviewsPerProject(state) {
  for (const meta of Object.values(state.projectMeta)) meta.reviews ||= { version: 1, seats: {} };
}

function liveState(state) {
  state.liveItems ||= []; state.liveUploads ||= [];
  state.liveSettings ||= { enabled: true, keepDays: 30, phone: true };
}

export const STATE_STEPS = Object.freeze([
  { version: 1, readableFrom: 1, name: "card start times and clean notes", run: startTimesAndNotes },
  { version: 2, readableFrom: 1, name: "a key and count on every sub-agent card", run: keyPerSubagentCard },
  { version: 3, readableFrom: 1, name: "drop inflated sub-agent costs", run: dropInflatedSubagentCosts },
  { version: 4, readableFrom: 1, name: "events from card history", run: eventsFromCardHistory },
  { version: 5, readableFrom: 1, name: "reviews per project", run: reviewsPerProject },
  { version: 6, readableFrom: 1, name: "a stored request for everything that waits on a person", run: storeRequests },
  { version: 7, readableFrom: 1, name: "Live items and resumable uploads", run: liveState },
]);

export const STATE_VERSION = latestVersion(STATE_STEPS);

export const pendingStateSteps = (saved, what = "The saved hub state") =>
  pendingSteps(STATE_STEPS, { version: Number(saved?.stateVersion ?? 0), readableFrom: saved?.stateReadableFrom }, what);

// Saving drops the fields only a newer Trantor knows, so newer state is marked with the version of
// this code and the newer steps run again after the next update.
export function stateMark(version) {
  const stateVersion = Math.min(version, STATE_VERSION);
  return { stateVersion, stateReadableFrom: readableFrom(STATE_STEPS, stateVersion) };
}

// Works in memory only: the caller saves the state and its version together.
export function migrateState(state) {
  const pending = pendingStateSteps(state);
  for (const { version, name, run } of pending) {
    try {
      run(state);
    } catch (error) {
      throw new Error(`state step ${version} (${name}) failed: ${error.message}`, { cause: error });
    }
    Object.assign(state, stateMark(version));
  }
  return pending.map(step => step.version);
}

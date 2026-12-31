/* oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: State normalization is the persisted-data boundary; these checks preserve the legacy decoder byte-for-byte during a structural-only split. */
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { createLogoStore } from "./logo-store.mjs";
import { createPersistHealth } from "../lib/persist-health.mjs";
import { DEFAULT_ORG } from "../lib/store-contract.mjs";
import { createDispatcherOperations } from "../lib/dispatcher/operations.mjs";
import { measureSync } from "../lib/hub-diagnostics.mjs";
import { machineHealthRows } from "../lib/capacity-machines.mjs";
import { seatsView } from "../lib/capacity.mjs";
import { discoverModels, CACHE_TTL_MS } from "../lib/discovery/index.mjs";
import { readConfig } from "../lib/project.mjs";
import { loadWorld } from "../bin/advise.mjs";
import { discard, removeLeftovers } from "../lib/temp-files.mjs";
import { boundSaved, idBound, keepCounting, trackMessageIds } from "./message-ids.mjs";
import { emptyIntake, normalizeIntake } from "../lib/capture/intake-state.mjs";
import { migrateState, pendingStateSteps, stateMark } from "./migrations.mjs";

export function snapshotInstances(instances, previous = {}) {
  return Object.fromEntries(Object.entries(instances).map(([key, row]) =>
    [key, Object.hasOwn(previous, key) && isDeepStrictEqual(previous[key], row)
      ? previous[key] : structuredClone(row)]));
}

export async function createStoreRuntime({ STORE_KIND, PG_URL, ORG_ID, DATA, diagnostics = null, readOnly = false }) {
function emptyState() {
  return { stateVersion: 0, stateReadableFrom: 0, messages: [], peers: {}, seq: 0, tasks: [], taskSeq: 0, projectMeta: {}, lessons: [], events: [], cardEventsBackfilled: false, aliases: {}, phaseMeta: {}, verifyGates: [], verifyGateSeq: 0, proposals: [], proposalSeq: 0, requests: [], requestSeq: 0, balances: { ts: 0, by: "", entries: [] }, balancesByMachine: {}, rentProviders: {}, subagentCostReset: false, handoffLog: [], identities: {}, devices: [], notificationRefs: [], liveActivities: [], inviteTokens: {}, focus: {}, orgPolicy: {}, overseerState: {}, instances: {}, dutySession: "", contractReap: {}, eventSeq: 0, sessionPrompts: [], sessionPromptSeq: 0, capturePeople: [], captureIntake: emptyIntake(), sendIds: [], keeperDrains: {}, keeperMode: "off", keeperReservations: [] };
}

const CARD_LOG_MAX = 40;
const CARD_LOG_TEXT_MAX = 2000;
// Capture cards carry the complete draft so remote seats do not need the local bundle.
const cardLogLimit = text => String(text).startsWith("capture:") ? 256 * 1024 : CARD_LOG_TEXT_MAX;
const CARD_LOG_BY_MAX = 120;
const stripNulText = (value) => String(value ?? "").replace(/\u0000/g, "");
function appendTaskLog(t, by, text, ts = Date.now()) {
  if (typeof text !== "string" || text.trim() === "") return false;
  const entry = {
    ts: Number.isFinite(Number(ts)) && Number(ts) > 0 ? Math.floor(Number(ts)) : Date.now(),
    by: String(by || "").slice(0, CARD_LOG_BY_MAX),
    text: stripNulText(text).slice(0, cardLogLimit(text)),
  };
  const log = Array.isArray(t.log) ? t.log : [];
  log.push(entry);
  if (log.length > CARD_LOG_MAX) log.splice(0, log.length - CARD_LOG_MAX);
  t.log = log;
  return true;
}
function appendTaskNote(t, b, ts = Date.now()) {
  if (!b || typeof b.note !== "string") return false;
  return appendTaskLog(t, b.by || "", b.note, ts);
}
function copyTask(task) {
  const index = state.tasks.indexOf(task);
  if (index < 0) return task;
  const copy = JSON.parse(JSON.stringify(task));
  state.tasks[index] = copy;
  return copy;
}
function copyMessage(message) {
  const index = state.messages.indexOf(message);
  if (index < 0) return message;
  const copy = { ...message };
  if (Array.isArray(message.refs)) copy.refs = message.refs.slice();
  state.messages[index] = copy;
  return copy;
}
// #6452: a card's drill line (build doctrine rule 1) — the `drill` field, a checklist item or a log
// note starting "Drill:", or the move's own note; that note also counts when it names the gate
// command it ran (the orchestrator closes with "verified at <sha>" + the gate). The command shapes
// mirror hooks/lib/hollow-move.mjs, minus bare pass counts: "12/12" names no gate.
const DRILL_MAX = 300;
const DRILL_LINE = /^\s*drill:/i;
const GATE_CMD = /(node\s+test\/|npm\s+(run\s+)?test|pnpm\s+test|yarn\s+test|vitest|pytest|go\s+test|cargo\s+test|make\s+test)/i;
function cleanDrill(v) {
  const s = stripNulText(v).replace(/\s+/g, " ").trim();
  return s ? s.slice(0, DRILL_MAX) : "";
}
function hasDrillLine(t, b = {}) {
  if (cleanDrill(b.drill) || cleanDrill(t.drill)) return true;
  if (Array.isArray(t.checklist) && t.checklist.some(c => DRILL_LINE.test(String(c?.text ?? "")))) return true;
  if (Array.isArray(t.log) && t.log.some(e => DRILL_LINE.test(String(e?.text ?? "")))) return true;
  return typeof b.note === "string" && (DRILL_LINE.test(b.note) || GATE_CMD.test(b.note));
}

const CHECKLIST_EVIDENCE_MAX = 300;
function cleanChecklistNote(v) {
  if (typeof v !== "string") return "";
  const s = stripNulText(v).replace(/\s+/g, " ").trim();
  return s ? s.slice(0, CHECKLIST_EVIDENCE_MAX) : "";
}
function cleanChecklist(v) {
  if (!Array.isArray(v)) return null;
  return v.slice(0, 20)
    .map(it => {
      if (typeof it === "string") return { text: stripNulText(it).slice(0, 200), done: false };
      const dropped = cleanChecklistNote(it?.dropped);
      if (dropped) return { text: stripNulText(it?.text ?? "").slice(0, 200), done: false, dropped };
      const item = { text: stripNulText(it?.text ?? "").slice(0, 200), done: !!it?.done };
      const evidence = item.done ? cleanChecklistNote(it?.evidence) : "";
      if (evidence) item.evidence = evidence;
      return item;
    })
    .filter(it => it.text);
}
function normalizeState(loaded = {}) {
  const s = emptyState();
  Object.assign(s, stateMark(Number(loaded.stateVersion || 0)));
  s.messages = Array.isArray(loaded.messages) ? loaded.messages : [];
  s.seq = Number(loaded.seq || 0);
  s.tasks = Array.isArray(loaded.tasks) ? loaded.tasks : [];
  s.taskSeq = Number(loaded.taskSeq || Math.max(0, ...s.tasks.map(t => Number(t.id) || 0))) || 0;
  s.projectMeta = loaded.projectMeta && typeof loaded.projectMeta === "object" ? loaded.projectMeta : {};
  s.lessons = Array.isArray(loaded.lessons) ? loaded.lessons : [];
  s.events = Array.isArray(loaded.events) ? loaded.events : (Array.isArray(loaded.cardEvents) ? loaded.cardEvents : []);
  s.cardEventsBackfilled = !!loaded.cardEventsBackfilled;
  s.aliases = loaded.aliases && typeof loaded.aliases === "object" ? loaded.aliases : {};
  s.phaseMeta = loaded.phaseMeta && typeof loaded.phaseMeta === "object" ? loaded.phaseMeta : {};
  s.verifyGates = Array.isArray(loaded.verifyGates) ? loaded.verifyGates : [];
  s.verifyGateSeq = Number(loaded.verifyGateSeq || Math.max(0, ...s.verifyGates.map(g => Number(g.id) || 0))) || 0;
  s.proposals = Array.isArray(loaded.proposals) ? loaded.proposals : [];
  s.proposalSeq = Number(loaded.proposalSeq || Math.max(0, ...s.proposals.map(p => Number(p.id) || 0))) || 0;
  s.requests = Array.isArray(loaded.requests) ? loaded.requests : [];
  s.requestSeq = Math.max(Number(loaded.requestSeq) || 0, ...s.requests.map(row => row.id));
  s.balances = loaded.balances && typeof loaded.balances === "object" ? loaded.balances : { ts: 0, by: "", entries: [] };
  s.balancesByMachine = loaded.balancesByMachine && typeof loaded.balancesByMachine === "object" ? loaded.balancesByMachine : {};
  s.rentProviders = loaded.rentProviders && typeof loaded.rentProviders === "object" ? loaded.rentProviders : {};
  s.subagentCostReset = !!loaded.subagentCostReset;
  s.handoffLog = Array.isArray(loaded.handoffLog) ? loaded.handoffLog : [];
  s.identities = loaded.identities && typeof loaded.identities === "object" ? loaded.identities : {};
  s.liveSettings = loaded.liveSettings || { enabled: true, keepDays: 30, phone: true };
  s.liveItems = Array.isArray(loaded.liveItems) ? loaded.liveItems : [];
  s.liveUploads = Array.isArray(loaded.liveUploads) ? loaded.liveUploads : [];
  s.liveBuilds = Array.isArray(loaded.liveBuilds) ? loaded.liveBuilds : [];
  s.liveReaders = loaded.liveReaders && typeof loaded.liveReaders === "object" ? loaded.liveReaders : {};
  s.liveActivities = Array.isArray(loaded.liveActivities) ? loaded.liveActivities : [];
  s.notificationRefs = Array.isArray(loaded.notificationRefs) ? loaded.notificationRefs : [];
  s.devices = Array.isArray(loaded.devices) ? loaded.devices : [];
  s.inviteTokens = loaded.inviteTokens && typeof loaded.inviteTokens === "object" ? loaded.inviteTokens : {};
  s.instances = loaded.instances && typeof loaded.instances === "object" ? loaded.instances : {};
  s.focus = loaded.focus && typeof loaded.focus === "object" ? loaded.focus : {};
  s.orgPolicy = loaded.orgPolicy && typeof loaded.orgPolicy === "object" ? loaded.orgPolicy : {};
  s.overseerState = loaded.overseerState || {};
  s.dutySession = String(loaded.dutySession || "");
  s.contractReap = loaded.contractReap && typeof loaded.contractReap === "object" ? loaded.contractReap : {};
  s.capturePeople = Array.isArray(loaded.capturePeople) ? loaded.capturePeople : [];
  s.captureIntake = normalizeIntake(loaded.captureIntake);
  s.sendIds = Array.isArray(loaded.sendIds) ? loaded.sendIds : [];
  // #19113: machine-keeper drains survive a hub restart.
  s.keeperDrains = loaded.keeperDrains && typeof loaded.keeperDrains === "object" ? loaded.keeperDrains : {};
  // #19113: the keeper mode (off/advise/on) survives a hub restart.
  s.keeperMode = loaded.keeperMode === "advise" || loaded.keeperMode === "on" ? loaded.keeperMode : "off";
  // #19274 I: live reservations survive a hub restart, so a slot is never given out twice.
  s.keeperReservations = Array.isArray(loaded.keeperReservations) ? loaded.keeperReservations : [];
  // #12129: the phone's prompt queue survives a hub restart (JSON store); the id high-water mark
  // is rebuilt from the rows so a reloaded queue never mints a colliding id.
  s.chatHosts = loaded.chatHosts || {};
  s.sessionPrompts = Array.isArray(loaded.sessionPrompts) ? loaded.sessionPrompts : [];
  s.sessionPromptSeq = Number(loaded.sessionPromptSeq || Math.max(0, ...s.sessionPrompts.map(p => Number(p.id) || 0))) || 0;
  // The event id high-water mark. Seeded from the store's own MAX(id) where it supplied one, and
  // otherwise from the largest id in the array — never from the array TAIL, which is exactly the
  // assumption that let a clobbered id mint colliding event ids and kill the log.
  s.eventSeq = Math.max(
    Number(loaded.eventSeq || 0),
    ...s.events.map(e => Number(e?.id) || 0),
    0,
  );
  for (const [session, v] of Object.entries(loaded.peers || {})) {
    // migrate old numeric form
    s.peers[session] = typeof v === "number"
      ? { lastSeen: v, status: "", project: "" }
      // #6170/#14760: this explicit projection must retain every durable peer field.
      : { lastSeen: v.lastSeen || 0, status: v.status || "", project: v.project || "", pubkey: v.pubkey || "", identity: v.identity || null, authWarning: v.authWarning || "", hookVersion: v.hookVersion || "", kind: v.kind || "", machine: v.machine || "", llm: v.llm || "", model: v.model || "", accountIdentity: v.accountIdentity || null, adapterVersion: v.adapterVersion || null, unmerged: v.unmerged || null, gitRoot: v.gitRoot || loaded.overseerState?.roots?.[session] || "", deliveredUpTo: v.deliveredUpTo || v.delivered_up_to || 0, _on: v._on === true || v.online === true };
  }
  return s;
}

let durableStore = null;
if (!readOnly) removeLeftovers(dirname(DATA), base => [basename(DATA), "turns.jsonl"].includes(base));
// A read-only start meets the tables as they are; what a waiting step will add may be missing.
const loadOr = (load, empty) => load().catch(error => {
  if (durableStore.waitingSteps.length && ["42P01", "42703"].includes(error.code)) return empty;
  throw error;
});
let state = emptyState();
if (STORE_KIND === "pg" || STORE_KIND === "postgres") {
  try {
    const { createPgStore } = await import("../lib/store-pg.mjs");
    durableStore = createPgStore({ url: PG_URL, readOnly, diagnostics });
    // An event insert that hits ON CONFLICT DO NOTHING is a LOST append, not a no-op. Silence here
    // hid a dead log for 18 days. Never let it be quiet again.
    durableStore.onDroppedEvent = ({ id, type }) => {
      process.stderr.write(`[trantor] EVENT DROPPED: id ${id} (${type}) already exists — the append-only log is not appending. This is a bug, not routine.\n`);
    };
    durableStore.onOpenCommit = error => persistHealth.unknown(`the connection broke at COMMIT (${error.message}), waiting to hear from the database whether that save went through`);
    await durableStore.init();
    if (ORG_ID !== DEFAULT_ORG && !readOnly) await durableStore.createOrg({ id: ORG_ID, name: ORG_ID, ownerPubkey: "local-owner" });
    const saved = await loadOr(() => durableStore.loadSnapshot(ORG_ID), {});
    pendingStateSteps(saved);
    state = normalizeState(saved);
  } catch (e) {
    process.stderr.write(`[trantor] failed to initialise Postgres store: ${e.message || e}\n`);
    process.exit(1);
  }
} else {
  let saved = null;
  try {
    if (existsSync(DATA)) saved = JSON.parse(readFileSync(DATA, "utf8"));
  } catch {}
  try {
    pendingStateSteps(saved, `The saved hub state in ${DATA}`);
  } catch (e) {
    process.stderr.write(`[trantor] ${e.message}\n`);
    process.exit(1);
  }
  if (saved) state = normalizeState(saved);
}

const TURNS_FILE = join(dirname(DATA), "turns.jsonl");
const TURN_RETENTION_MS = 180 * 86400000;
const turnRows = new Map();
const dailyTurns = new Map();
let recentTurnTs = [];
let lastTurnTs = null;
const successfulOutcomes = new Set(["completed", "asked", "blocked"]);
const turnDay = ts => new Date(ts).toISOString().slice(0, 10);
function addTurnToTotals(row) {
  const day = turnDay(row.ts);
  const projects = dailyTurns.get(day) || new Map();
  const agents = projects.get(row.project) || new Map();
  const total = agents.get(row.agent) || { day, project: row.project, agent: row.agent, turns: 0, failed: 0, outcomes: {}, models: new Set(), lastFailure: null };
  total.turns++;
  total.outcomes[row.outcome] = (total.outcomes[row.outcome] || 0) + 1;
  if (row.model) total.models.add(row.model);
  if (!successfulOutcomes.has(row.outcome)) {
    total.failed++;
    if (!total.lastFailure || row.ts > total.lastFailure.ts) {
      total.lastFailure = { ts: row.ts, outcome: row.outcome, model: row.model, exit: row.exit, card: row.card };
    }
  }
  agents.set(row.agent, total);
  projects.set(row.project, agents);
  dailyTurns.set(day, projects);
}
function rebuildTurnTotals() {
  dailyTurns.clear();
  recentTurnTs = [...turnRows.values()].map(row => row.ts).sort((a, b) => a - b);
  lastTurnTs = recentTurnTs.at(-1) ?? null;
  for (const row of turnRows.values()) addTurnToTotals(row);
}
function compactTurnFile(rows) {
  const tmp = `${TURNS_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, rows.map(row => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""));
  renameSync(tmp, TURNS_FILE);
}
const bootTurnCutoff = Date.now() - TURN_RETENTION_MS;
if (durableStore) {
  if (!readOnly) await durableStore.pruneTurns(ORG_ID, bootTurnCutoff);
  for (const row of await loadOr(() => durableStore.loadTurns(ORG_ID, bootTurnCutoff), [])) turnRows.set(row.id, row);
} else if (existsSync(TURNS_FILE)) {
  let source = null;
  try { source = readFileSync(TURNS_FILE, "utf8"); } catch {}
  if (source !== null) {
    for (const line of source.split("\n")) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (row && typeof row.id === "string" && Number.isFinite(row.ts) && row.ts >= bootTurnCutoff) turnRows.set(row.id, row);
      } catch {}
    }
    if (!readOnly) compactTurnFile([...turnRows.values()]);
  }
}
rebuildTurnTotals();
function trackTurn(row) {
  turnRows.set(row.id, row);
  addTurnToTotals(row);
  let lo = 0, hi = recentTurnTs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (recentTurnTs[mid] <= row.ts) lo = mid + 1; else hi = mid;
  }
  recentTurnTs.splice(lo, 0, row.ts);
  lastTurnTs = Math.max(lastTurnTs ?? 0, row.ts);
}
async function appendTurns(rows) {
  let storedRows, duplicates;
  if (durableStore) {
    ({ storedRows, duplicates } = await durableStore.appendTurns(ORG_ID, rows));
  } else {
    storedRows = rows.filter(row => !turnRows.has(row.id));
    duplicates = rows.length - storedRows.length;
    const unique = [];
    const seen = new Set();
    for (const row of storedRows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      unique.push(row);
    }
    duplicates += storedRows.length - unique.length;
    storedRows = unique;
    if (storedRows.length) appendFileSync(TURNS_FILE, storedRows.map(row => JSON.stringify(row)).join("\n") + "\n");
  }
  for (const row of storedRows) trackTurn(row);
  return { stored: storedRows.length, duplicates };
}
async function pruneTurns(olderThanMs = Date.now() - TURN_RETENTION_MS) {
  const cutoff = Number(olderThanMs);
  if (durableStore) await durableStore.pruneTurns(ORG_ID, cutoff);
  for (const [id, row] of turnRows) if (row.ts < cutoff) turnRows.delete(id);
  if (!durableStore) compactTurnFile([...turnRows.values()]);
  rebuildTurnTotals();
}
const readTurnTotals = () => [...dailyTurns.values()].flatMap(projects =>
  [...projects.values()].flatMap(agents => [...agents.values()].map(total => ({
    day: total.day,
    project: total.project,
    agent: total.agent,
    turns: total.turns,
    failed: total.failed,
    outcomes: { ...total.outcomes },
    models: [...total.models].sort(),
    lastFailure: total.lastFailure ? { ...total.lastFailure } : null,
  }))));
function readTurnRows({ project = "", agent = "", since = 0, until = Number.MAX_SAFE_INTEGER, limit } = {}) {
  const rows = [...turnRows.values()]
    .filter(row => (!project || row.project === project) && (!agent || row.agent === agent) && row.ts >= since && row.ts <= until)
    .sort((a, b) => b.ts - a.ts || String(b.id).localeCompare(String(a.id)));
  const capped = Number.isSafeInteger(limit) && limit >= 0 ? Math.min(limit, 1000) : rows.length;
  return rows.slice(0, capped).map(row => ({ ...row }));
}
function turnHealth() {
  const cutoff = Date.now() - 86400000;
  let lo = 0, hi = recentTurnTs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (recentTurnTs[mid] < cutoff) lo = mid + 1; else hi = mid;
  }
  return { lastRowTs: lastTurnTs, rows24h: recentTurnTs.length - lo };
}
let retentionError = "";
const retentionTimer = setInterval(async () => {
  try {
    await pruneTurns();
    retentionError = "";
  } catch (error) {
    const message = String(error?.message || error);
    if (message !== retentionError) process.stderr.write(`[trantor] turn retention failed: ${message}\n`);
    retentionError = message;
  }
}, 86400000);
retentionTimer.unref?.();
const turnTelemetry = { append: appendTurns, prune: pruneTurns, readTotals: readTurnTotals, readRows: readTurnRows, health: turnHealth };

let dirty = false;
// Persist the unified log under `events`, AND mirror the card-only subset under the legacy
// `cardEvents` key — so downgrading to a pre-0.17.54 hub still boots with its full TIMELINE
// instead of a silently empty history. Cheap insurance on a live hub; drop the mirror later.
let persisting = false;
let persistPending = null;
let persistError = null;
let snapshots = 0;   // how many were taken, and the newest one that is saved
let saved = 0;
let joining = null;
const persistHealth = createPersistHealth({
  baseMs: process.env.RELAY_PERSIST_RETRY_BASE_MS,
  maxMs: process.env.RELAY_PERSIST_RETRY_MAX_MS,
  logIntervalMs: process.env.RELAY_PERSIST_LOG_INTERVAL_MS,
});
// Events are append-only: share rows between PG snapshots so unchanged rows skip JSON stringifying.
// Copy the array so later appends/trims cannot change prior membership. JSON writes stringify now,
// so sharing immutable event rows is safe there too.
let priorInstances = {};
const snapshotState = () => measureSync(diagnostics, "snapshot.prepare", () => {
  const events = state.events.slice();
  const cardEvents = events.filter(e => ["created", "moved", "updated"].includes(e?.type));
  const messages = state.messages.slice();
  const tasks = state.tasks.slice();
  // Retain immutable copies of unchanged instance rows instead of round-tripping the whole registry.
  const instances = snapshotInstances(state.instances, priorInstances);
  priorInstances = instances;
  const serialized = JSON.stringify({ ...state, events: [], cardEvents: [], messages: [], tasks: [], instances: {}, sendIds: [] });
  diagnostics?.recordStep("snapshot.serialize", Buffer.byteLength(serialized));
  const snapshot = JSON.parse(serialized);
  snapshot.events = events;
  snapshot.cardEvents = cardEvents;
  snapshot.messages = messages;
  snapshot.tasks = tasks;
  snapshot.instances = instances;
  snapshot.sendIds = state.sendIds;   // replaced on every change, never edited in place
  snapshot.seq = idBound(state);
  return snapshot;
});
// This hub's writer id: saveDelta stamps it into every NOTIFY so we can tell our own change
// notifications apart from a second writer's (importer, admin psql, another hub instance).
const HUB_SRC = `hub-${process.pid}-${randomBytes(4).toString("hex")}`;
// What the DB currently holds, as of our last successful persist. saveDelta diffs against this and
// writes ONLY the difference — it never deletes rows it has not seen, so a second writer's rows
// survive our persist ticks (the old saveSnapshot wholesale delete+rewrite destroyed them).
let lastPersisted = durableStore ? snapshotState() : null;
const projectLogos = createLogoStore({ pool: durableStore?.pool, orgId: ORG_ID, directory: DATA + ".logos", readOnly });
if (await projectLogos.migrate(state.projectMeta)) dirty = true;
if (!readOnly) trackMessageIds(state, `${DATA}.ids`);
if (pendingStateSteps(state).length) {
  // Snapshots share rows, so without copies a step's edits would look already saved.
  if (lastPersisted) for (const rows of ["tasks", "messages", "events"]) lastPersisted[rows] = structuredClone(lastPersisted[rows]);
  const applied = migrateState(state);
  process.stderr.write(`[trantor] saved state moved to version ${state.stateVersion} (steps ${applied.join(", ")})\n`);
  dirty = true;
}
const recordPersistFailure = (kind, error) => {
  persistError = error;
  dispatcher?.store.closeAdmission();
  dirty = true;
  const failure = persistHealth.failed(error);
  if (failure.shouldLog) {
    process.stderr.write(`[trantor] ${kind} persist failing: ${failure.health.retries} retries over ${failure.health.failingSinceMs}ms; last error: ${failure.health.lastError}\n`);
  }
};
const persist = () => {
  if (readOnly) return;
  if (persisting) return persistPending;
  if (!dirty || !persistHealth.canAttempt()) return;
  if (durableStore) {
    const snapshot = snapshotState();
    const number = ++snapshots;
    dirty = false; persisting = true;
    persistHealth.started();
    persistPending = durableStore.saveDelta(ORG_ID, lastPersisted, snapshot, { src: HUB_SRC }).then(() => {
      lastPersisted = snapshot;
      boundSaved(state, snapshot.seq);
      saved = number;
      persistError = null;
      persistHealth.succeeded();
    }).catch(e => {
      recordPersistFailure("Postgres", e);
    }).finally(() => {
      persisting = false;
      persistPending = null;
    });
    return persistPending;
  }
  try {
    const snapshot = snapshotState();
    const serialized = JSON.stringify(snapshot);
    diagnostics?.recordStep("json.persist.serialize", Buffer.byteLength(serialized));
    // Readers and a stopped hub must retain the last complete snapshot.
    const temporary = `${DATA}.${process.pid}.tmp`;
    writeFileSync(temporary, serialized);
    renameSync(temporary, DATA);
    boundSaved(state, snapshot.seq);
    saved = ++snapshots;
    dirty = false;
    persistError = null;
    persistHealth.succeeded();
  } catch (e) {
    discard(`${DATA}.${process.pid}.tmp`);
    recordPersistFailure("JSON", e);
  }
};
const flush = async ({ signal } = {}) => {
  do {
    signal?.throwIfAborted();
    await persist();
    signal?.throwIfAborted();
    if (persistError) throw persistError;
  } while (dirty || persisting);
};
// Resolves once every change made before this call is saved. Unlike flush it does not wait for later
// changes, so a busy hub still answers, and calls that come together share one save. It gives up before
// clients do (8 s), so they hear "not saved yet" instead of nothing.
const stored = async ({ limitMs = 5000 } = {}) => {
  const wanted = dirty ? snapshots + 1 : snapshots;
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("the save is still running")), limitMs);
  });
  try {
    while (saved < wanted) {
      joining ||= new Promise(resolve => setImmediate(resolve)).then(() => { joining = null; return persist(); });
      await Promise.race([joining, late]);
      if (saved < wanted && persistError) throw persistError;
    }
  } finally { clearTimeout(timer); }
};
const persistTickMs = Math.min(1000, Math.max(10, Number(process.env.RELAY_PERSIST_RETRY_BASE_MS) || 1000));
setInterval(persist, persistTickMs).unref?.();

  let changes = 0;
  const markDirty = () => { dirty = true; changes++; };
  const replaceState = loaded => {
    const own = state.seq;
    for (const key of Object.keys(state)) delete state[key];
    Object.assign(state, normalizeState(loaded));
    keepCounting(state, own, Number(loaded.seq) || 0);
  };
  // A hub that is never quiet would never get to reload, so after a few tries new requests wait for it.
  // Not while saves fail: then waiting brings the reload no nearer.
  let gate = null;
  let missed = 0;
  const holdRequests = () => {
    let open;
    const held = gate = new Promise(resolve => { open = resolve; });
    const timer = setTimeout(open, 5000);
    return () => { clearTimeout(timer); open(); if (gate === held) gate = null; };
  };
  let reloadTimer = null;
  let reloading = false;
  let reloadAgain = false;
  let onReload = () => {};
  const scheduleReload = (pauseMs = 250) => {
    if (reloadTimer || reloading) { reloadAgain = reloading; return; }
    reloadTimer = setTimeout(() => { reloadTimer = null; reload(); }, pauseMs);
    reloadTimer.unref?.();
  };
  const reload = async () => {
    if (!durableStore || reloading) { reloadAgain = reloading; return false; }
    reloading = true;
    let loaded = false, failed = false;
    const release = missed >= 3 && persistHealth.view().ok ? holdRequests() : null;
    try {
    for (let i = 0; i < 100 && (dirty || persisting); i++) {
      persist();
      if (!persistHealth.view().ok) release?.();
      await new Promise(resolve => setTimeout(resolve, 50));
    }
      if (dirty || persisting) {
        missed++;
        reloadAgain = true;
      } else {
        const before = changes;
        const fresh = await durableStore.loadSnapshot(ORG_ID);
        // Anything accepted while it loaded is not in it.
        if (changes !== before || dirty || persisting) { missed++; reloadAgain = true; }
        else {
          const held = Number(fresh.seq) || 0;
          replaceState(fresh);
          // What the database holds, not the bound this hub would like to reserve: that is still to be saved.
          lastPersisted = { ...snapshotState(), seq: held };
          if (await projectLogos.migrate(state.projectMeta)) markDirty();
          loaded = true;
          missed = 0;
          onReload();
        }
      }
    } catch (error) {
      failed = true;
      process.stderr.write(`[trantor] store reload failed: ${error.message || error}\n`);
    } finally {
      reloading = false;
      release?.();
      if (reloadAgain || failed) { reloadAgain = false; scheduleReload(failed ? 5000 : 250); }
    }
    return loaded;
  };
  const startChangeSubscription = callback => {
    onReload = typeof callback === "function" ? callback : onReload;
    if (!durableStore?.subscribeChanges) return;
    durableStore.subscribeChanges(payload => {
      if (payload && payload.src === HUB_SRC) return;
      scheduleReload();
    }).catch(error => process.stderr.write(`[trantor] LISTEN ${error.message || error} — external writes will NOT surface until restart\n`));
  };

  let dispatcher = null;
  if (durableStore) {
    const migrated = (await durableStore.pool.query("SELECT to_regclass('dispatcher_integration_migrations') AS name")).rows[0]?.name;
    if (migrated) {
      let discovery = null;
      let discoveryAt = 0;
      const evidenceSources = {
        balances: () => Object.keys(state.balancesByMachine).length
          ? Object.entries(state.balancesByMachine).map(([machine, snapshot]) => ({ ...snapshot, machine }))
          : [state.balances],
        machines: () => machineHealthRows(Date.now()),
        seats: () => {
          const nowMs = Date.now();
          const lastRows = measureSync(diagnostics, "dispatcher.telemetry.read", () => turnTelemetry.readRows({ since: nowMs - 7 * 86400e3 }));
          return measureSync(diagnostics, "dispatcher.seats.project", () => seatsView({ peers: state.peers, messages: state.messages, nowMs,
            onlineMs: Number(process.env.RELAY_ONLINE_MS || 5 * 60 * 1000), lastRows })
            .map(seat => {
              const turn = lastRows.find(row => `${row.persona}:${row.project}` === seat.session && row.ts === seat.lastTurn?.ts);
              return { ...seat, accountIdentity: state.peers[seat.session]?.accountIdentity,
                adapterVersion: state.peers[seat.session]?.adapterVersion,
                lastTurn: seat.lastTurn ? { ...seat.lastTurn, attemptId: turn?.executionAttemptId ?? turn?.attempt?.id ?? null,
                  effort: turn?.attempt?.effort ?? 'default' } : null };
            }));
        },
        discovery: () => {
          if (!discovery || Date.now() - discoveryAt >= CACHE_TTL_MS) {
            discoveryAt = Date.now();
            discovery = discoverModels(measureSync(diagnostics, "dispatcher.discovery.world", () => loadWorld().roster)).catch(error => { discovery = null; throw error; });
          }
          return discovery;
        },
      };
      dispatcher = createDispatcherOperations({ durableStore, orgId: ORG_ID, source: HUB_SRC, evidenceSources, diagnostics,
        dispatcherBridgeGrant: process.env.RELAY_DISPATCHER_BRIDGE_GRANT || readConfig().dispatcherBridgeGrant || null });
    }
  }
  return {
    dispatcher,
    async mutateDispatcherCard(input, auth) {
      if (!dispatcher) return null;
      const managed = (await durableStore.pool.query("SELECT card FROM dispatcher_cards WHERE org_id=$1 AND card=$2 AND row->>'depsBasis' IS DISTINCT FROM 'board'", [ORG_ID, input.id])).rows[0];
      if (!managed) return null;
      if (!auth?.pubkey || !auth.identity || auth.warning) throw Object.assign(new Error('permission_denied'), { status: 403, code: 'permission_denied' });
      const task = await dispatcher.mutateCard(ORG_ID, input, { pubkey: auth.pubkey, checkOrchestrator: auth.checkOrchestrator });
      changes++;
      const at = state.tasks.findIndex(t => t.id === task.id);
      if (at !== -1) state.tasks[at] = task;
      const previous = lastPersisted.tasks.findIndex(t => t.id === task.id);
      if (previous !== -1) lastPersisted.tasks[previous] = task;
      return task;
    },
    state, durableStore, projectLogos, persist, flush, stored, ready: () => gate, persistHealth, markDirty, copyTask, copyMessage, reload, startChangeSubscription,
    turnTelemetry, HUB_SRC, appendTaskLog, appendTaskNote, cleanChecklist, cleanChecklistNote, cleanDrill, hasDrillLine, stripNulText,
  };
}

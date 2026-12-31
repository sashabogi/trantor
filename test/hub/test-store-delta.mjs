#!/usr/bin/env node
// saveDelta + LISTEN/NOTIFY: the persist tick touches only rows this hub has seen, so a second
// writer's rows survive. Mock-pool checks always run; set RELAY_TEST_PG_URL to also run them live.
import { PgStore } from "../../lib/store-pg.mjs";
import { CHANGE_CHANNEL } from "../../lib/store-contract.mjs";
import { routeAdmin } from "../../hub/routes/admin.mjs";
import { eventually } from "../lib/waits.mjs";

let pass = 0, fail = 0;
const ok = (cond, name) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`); }
};

// --- Section 1: mock-pool unit tests ------------------------------------------------------------
function mockPool() {
  const log = [];
  const client = {
    query: async (sql, vals) => { log.push({ sql: String(sql), vals }); return { rows: [], rowCount: 0 }; },
    release: () => {},
    on: () => client,
    once: () => client,
  };
  return { log, pool: { query: client.query, connect: async () => client } };
}

const baseState = (over = {}) => ({
  messages: [], peers: {}, seq: 0, tasks: [], taskSeq: 0, projectMeta: {}, lessons: [],
  events: [], cardEventsBackfilled: false, aliases: {}, phaseMeta: {}, verifyGates: [],
  verifyGateSeq: 0, balances: { ts: 0, by: "", entries: [] }, subagentCostReset: false,
  handoffLog: [], identities: {}, inviteTokens: {}, focus: {}, orgPolicy: {}, ...over,
});

const task = (id, over = {}) => ({ id, project: "p", title: `t${id}`, status: "todo", assignee: "", source: "", difficulty: "", model: "", phase: "", costUsd: null, deps: [], history: [], ts: 1, updated: 1, ...over });
const event = (id, over = {}) => ({ id, ts: 1, type: "created", project: "p", by: "s", taskId: id, ...over });

console.log("saveDelta: statement selection");
{
  const { log, pool } = mockPool();
  const store = new PgStore({ pool });
  const prev = baseState({ tasks: [task(1), task(2)], events: [event(1)], focus: { a: 1 } });
  const next = baseState({
    tasks: [task(2, { status: "done" }), task(3)],          // 1 removed, 2 changed, 3 added
    events: [event(1), event(2)],                            // 2 appended
    focus: { a: 2 },                                         // kv changed
  });
  const n = await store.saveDelta("local", prev, next, { src: "test-hub" });

  const stmts = log.map(l => l.sql);
  const taskInserts = log.filter(l => l.sql.includes("INSERT INTO tasks"));
  const taskDeletes = log.filter(l => l.sql.includes("DELETE FROM tasks"));
  const eventInserts = log.filter(l => l.sql.includes("INSERT INTO events"));
  const kvInserts = log.filter(l => l.sql.includes("INSERT INTO kv"));
  const notifies = log.filter(l => l.sql.includes("pg_notify"));

  ok(n > 0, "reports changes");
  ok(taskInserts.length === 2 && taskInserts.map(l => l.vals[0]).sort().join(",") === "2,3", "upserts exactly the changed+added tasks (2,3)");
  ok(taskDeletes.length === 1 && JSON.stringify(taskDeletes[0].vals[1]) === "[1]", "deletes exactly the removed task (1) by id list");
  ok(eventInserts.length === 1 && eventInserts[0].vals[0] === 2, "appends only the new event (2)");
  ok(eventInserts.every(l => l.sql.includes("DO NOTHING")), "event insert can never clobber a foreign row (DO NOTHING)");
  ok(kvInserts.length === 1 && kvInserts[0].vals[1] === "focus", "writes only the changed kv key (focus)");
  ok(notifies.length === 1 && notifies[0].vals[0] === CHANGE_CHANNEL && JSON.parse(notifies[0].vals[1]).src === "test-hub", "NOTIFYs the change channel with src");
  ok(!stmts.some(s => /DELETE FROM \w+ WHERE org_id=\$1(?!\s+AND)/.test(s)), "NO blanket per-org delete anywhere");
  ok(!stmts.some(s => s.includes("NOT (id = ANY")), "NO delete-everything-not-in-memory anywhere (foreign rows survive)");
}

console.log("saveDelta: unchanged append-only events keep shared rows without stringify churn");
{
  const { pool } = mockPool();
  const store = new PgStore({ pool });
  let serialized = 0;
  const events = Array.from({ length: 50000 }, (_, i) => ({
    id: i + 1, ts: 1, type: "message", project: "p", by: "seat",
    toJSON() { serialized++; return { id: this.id, ts: this.ts, type: this.type, project: this.project, by: this.by }; },
  }));
  const prev = baseState({ events });
  const next = baseState({ events: events.slice() });
  const changed = await store.saveDelta("local", prev, next, { src: "test-hub" });
  ok(changed === 0, "unchanged event log produces no database writes");
  ok(serialized === 0, "unchanged event rows are not re-stringified on a dirty persist tick");
}

console.log("narrating an event copy-on-writes and persists the changed row");
{
  const { log, pool } = mockPool();
  const store = new PgStore({ pool });
  const original = event(81, { type: "overseer.warn" });
  const previous = baseState({ events: [original] });
  const next = baseState({ events: previous.events.slice() });
  let response;
  await routeAdmin({
    req: { method: "POST" }, res: {}, q: {}, P: "/overseer/narrate", auth: null,
    ctx: {
      state: next, body: async () => ({ eventId: 81, text: "reviewed" }),
      json: (_res, code, body) => { response = { code, body }; return true; },
      markDirty: () => {}, overseer: {},
    },
  });
  const persisted = await store.saveDelta("local", previous, next, { src: "test-hub" });
  const updates = log.filter(entry => entry.sql.startsWith("UPDATE events SET"));
  ok(response?.code === 200 && next.events[0] !== original, "narration replaces rather than mutates the shared event row");
  ok(persisted > 0 && updates.length === 1 && updates[0].vals[0] === 81, "the narrated existing event is updated in Postgres");
  ok(JSON.parse(updates[0]?.vals[7] || "{}").narration === "reviewed", "the event update carries the narration payload");
}

console.log("the append-only log actually appends (the 18-day silent death)");
{
  // eventFromRow spread the JSON payload over the column fields, so a payload carrying its own `id`
  // came back with the wrong one and every later insert hit ON CONFLICT DO NOTHING in silence.
  const { PgStore: PS } = await import("../../lib/store-pg.mjs");

  // 1. the read side: a column can never be clobbered by the payload
  const rows = {
    tasks: [], peers: [], messages: [], identities: [], kv: [],
    events: [{ id: 9903, org_id: "local", ts: 5, type: "moved", project: "p", by_session: "s", task_id: 3125,
               payload: { id: 4655, from: "doing", to: "done" } }],
  };
  const client = {
    query: async (sql) => {
      if (/COALESCE\(MAX\(id\),0\)/.test(String(sql))) return { rows: [{ max_id: 9903 }] };
      const t = String(sql).match(/FROM (\w+)/)?.[1] || "";
      return { rows: rows[t] || [], rowCount: 0 };
    },
    release: () => {}, on: () => client, once: () => client,
  };
  const store = new PS({ pool: { query: client.query, connect: async () => client } });
  const snap = await store.loadSnapshot("local");
  const ev = snap.events[0];
  ok(ev.id === 9903, "a payload id can NEVER overwrite the row id");
  ok(ev.from === "doing" && ev.to === "done", "…while the genuine payload fields still come through");
  ok(snap.eventSeq === 9903, "loadSnapshot reports the table's true MAX(id) as the high-water mark");

  // 2. the write side: a column key riding inside the payload is never stored
  const { log, pool } = mockPool();
  const store2 = new PS({ pool });
  const bad = { id: 12, ts: 1, type: "moved", project: "p", by: "s", taskId: 7, payload: { id: 4655, note: "keep" } };
  await store2.saveDelta("local", baseState({ events: [] }), baseState({ events: [bad] }), { src: "t" });
  const ins = log.filter(l => l.sql.includes("INSERT INTO events"))[0];
  const stored = JSON.parse(ins.vals[7]);
  ok(ins.vals[0] === 12, "the row id is the event's own id");
  ok(!("id" in stored), "a shadow id inside the payload is stripped before storage");
  ok(stored.note === "keep", "…without losing the real payload fields");

  // 3. a dropped append is LOUD, never silent
  let dropped = null;
  const noisy = new PS({ pool: { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => ({
    query: async (sql) => ({ rows: [], rowCount: String(sql).includes("INSERT INTO events") ? 0 : 1 }),
    release: () => {}, on() { return this; }, once() { return this; },
  }) } });
  noisy.onDroppedEvent = (d) => { dropped = d; };
  await noisy.saveDelta("local", baseState({ events: [] }), baseState({ events: [{ id: 3, ts: 1, type: "x", project: "p", by: "s" }] }), { src: "t" });
  ok(dropped && dropped.id === 3, "an ON CONFLICT drop reports itself instead of vanishing");
}

console.log("contractReap: the kv key survives the round-trip (the ghost backlog must not rebuild)");
{
  // The reap record says a dispatched contract's assignee went quiet for good. Held only in memory
  // it would rebuild on every hub restart and the whole ghost backlog would re-announce itself, the
  // same shape as the in-memory escalation set. So it has to be a real kv key in BOTH directions,
  // and the file store proving it is not enough: production is Postgres.
  const { log, pool } = mockPool();
  const store = new PgStore({ pool });
  const reap = { "42": { ts: 7, from: "host:p", to: "codex:p", reason: "assignee codex:p never seen on the bus, past the 60m abandon window", dispatchedTs: 5 } };
  await store.saveDelta("local", baseState({ contractReap: {} }), baseState({ contractReap: reap }), { src: "test-hub" });
  const kvInserts = log.filter(l => l.sql.includes("INSERT INTO kv"));
  ok(kvInserts.length === 1 && kvInserts[0].vals[1] === "contractReap", "saveDelta writes contractReap when it changes");
  ok(JSON.parse(kvInserts[0].vals[2] || "{}")["42"]?.to === "codex:p", "…carrying the record itself, not an empty object");

  // and an UNCHANGED reap map must not be rewritten every persist tick
  const { log: log2, pool: pool2 } = mockPool();
  const store2 = new PgStore({ pool: pool2 });
  await store2.saveDelta("local", baseState({ contractReap: reap, focus: { a: 1 } }), baseState({ contractReap: reap, focus: { a: 2 } }), { src: "test-hub" });
  const kv2 = log2.filter(l => l.sql.includes("INSERT INTO kv"));
  ok(kv2.length === 1 && kv2[0].vals[1] === "focus", "…and is NOT rewritten when it has not changed");
}

{
  // the read half: a kv row must come back as state.contractReap, or the restart forgets everything
  const rows = {
    tasks: [], peers: [], events: [], messages: [], identities: [],
    kv: [{ key: "contractReap", value: { "42": { ts: 7, to: "codex:p", reason: "gone" } } }],
  };
  const client = {
    query: async (sql) => {
      const t = String(sql).match(/FROM (\w+)/)?.[1] || "";
      return { rows: rows[t] || [], rowCount: 0 };
    },
    release: () => {}, on: () => client, once: () => client,
  };
  const store = new PgStore({ pool: { query: client.query, connect: async () => client } });
  const snap = await store.loadSnapshot("local");
  ok(snap.contractReap && snap.contractReap["42"]?.to === "codex:p", "loadSnapshot rehydrates contractReap from kv");
}

console.log("sessionPrompts: a held phone message survives a hub restart on Postgres (#15142)");
{
  // The file store dumps the whole state, so its restart test proves nothing here: on Postgres the
  // prompt queue was memory only, and a message held for hours would vanish at the next restart.
  const held = [{ id: 7, project: "example-project-a", status: "held", text: "ship it", heldAt: 5, heldCount: 1, heldReason: "Allow Bash?", attachments: [{ name: "a.jpg" }] }];
  const { log, pool } = mockPool();
  const store = new PgStore({ pool });
  await store.saveDelta("local", baseState({ sessionPrompts: [] }), baseState({ sessionPrompts: held }), { src: "test-hub" });
  const kvInserts = log.filter(l => l.sql.includes("INSERT INTO kv"));
  ok(kvInserts.length === 1 && kvInserts[0].vals[1] === "sessionPrompts", "saveDelta writes sessionPrompts when a row changes");
  ok(JSON.parse(kvInserts[0].vals[2] || "[]")[0]?.heldReason === "Allow Bash?", "…carrying the held row with its reason and count");

  const chatHosts = { demo: { host: "mac", session: "s", agent: "codex" } };
  const { log: seqLog, pool: seqPool } = mockPool();
  await new PgStore({ pool: seqPool }).saveDelta("local", baseState({ sessionPromptSeq: 6 }), baseState({ sessionPromptSeq: 7, chatHosts }), { src: "test-hub" });
  const metaRow = seqLog.find(l => l.sql.includes("INSERT INTO kv") && l.vals[1] === "meta");
  ok(JSON.parse(metaRow?.vals[2] || "{}").chatHosts?.demo?.host === "mac", "saveDelta persists chat destinations");
  ok(JSON.parse(metaRow?.vals[2] || "{}").sessionPromptSeq === 7, "the prompt id counter is saved, so an id is never minted twice after a restart");

  const rows = { tasks: [], peers: [], events: [], messages: [], identities: [],
    kv: [{ key: "sessionPrompts", value: held }, { key: "meta", value: { sessionPromptSeq: 9, chatHosts } }] };
  const client = {
    query: async (sql) => ({ rows: rows[String(sql).match(/FROM (\w+)/)?.[1] || ""] || [], rowCount: 0 }),
    release: () => {}, on: () => client, once: () => client,
  };
  const snap = await new PgStore({ pool: { query: client.query, connect: async () => client } }).loadSnapshot("local");
  ok(snap.sessionPrompts?.[0]?.status === "held" && snap.sessionPrompts[0].heldCount === 1 && snap.sessionPrompts[0].attachments?.[0]?.name === "a.jpg",
    "loadSnapshot rehydrates the held row, its count and its attachment list");
  ok(snap.chatHosts?.demo?.session === "s", "loadSnapshot restores chat destinations");
  ok(snap.sessionPromptSeq === 9, "loadSnapshot rehydrates the prompt id counter");
  const nothing = { query: async () => ({ rows: [], rowCount: 0 }), release: () => {} };
  const empty = await new PgStore({ pool: { connect: async () => nothing } }).loadSnapshot("local");
  ok(Array.isArray(empty.sessionPrompts) && empty.sessionPrompts.length === 0, "a store with no row yet loads an empty queue");
}

console.log("balancesByMachine: the meta kv row round-trips per-machine snapshots (#12010)");
{
  // remotehost runs the Postgres store, so the per-machine usage snapshots have to survive its meta row
  const byMachine = { "laptop": { ts: 9, by: "", entries: [{ provider: "kimi", ok: true }], profile: { kimi: { tier: "capped-sub" } } } };
  const { log, pool } = mockPool();
  const store = new PgStore({ pool });
  await store.saveDelta("local", baseState({ balancesByMachine: {} }), baseState({ balancesByMachine: byMachine }), { src: "test-hub" });
  const meta = log.filter(l => l.sql.includes("INSERT INTO kv") && l.vals[1] === "meta");
  ok(meta.length === 1 && JSON.parse(meta[0].vals[2] || "{}").balancesByMachine?.["laptop"]?.entries?.[0]?.provider === "kimi",
     "saveDelta writes balancesByMachine inside the meta row");
  const rows = { tasks: [], peers: [], events: [], messages: [], identities: [], kv: [{ key: "meta", value: { balancesByMachine: byMachine } }] };
  const client = {
    query: async (sql) => ({ rows: rows[String(sql).match(/FROM (\w+)/)?.[1] || ""] || [], rowCount: 0 }),
    release: () => {}, on: () => client, once: () => client,
  };
  const loaded = await new PgStore({ pool: { query: client.query, connect: async () => client } }).loadSnapshot("local");
  ok(loaded.balancesByMachine?.["laptop"]?.profile?.kimi?.tier === "capped-sub", "loadSnapshot rehydrates balancesByMachine from meta");
}

console.log("rentProviders: what is left at a rental service survives a restart on Postgres, also a number entered by hand (#19232)");
{
  const rentProviders = { colab: { accounts: [{ name: "", amount: 80 }], at: 9, by: "pat@studio", byHand: true } };
  const { log, pool } = mockPool();
  await new PgStore({ pool }).saveDelta("local", baseState(), baseState({ rentProviders }), { src: "test-hub" });
  const meta = log.find(l => l.sql.includes("INSERT INTO kv") && l.vals[1] === "meta");
  const kv = [{ key: "meta", value: JSON.parse(meta?.vals[2] || "{}") }];
  const client = { query: async sql => ({ rows: /FROM kv/.test(String(sql)) ? kv : [], rowCount: 0 }), release: () => {}, on: () => client, once: () => client };
  const loaded = await new PgStore({ pool: { query: client.query, connect: async () => client } }).loadSnapshot("local");
  ok(loaded.rentProviders?.colab?.accounts[0].amount === 80 && loaded.rentProviders.colab.byHand === true, "the balance entered by hand is written and read back");
}

console.log("task extra fields: pack + unpack (the cost-metadata fidelity fix)");
{
  const { PgStore: PS } = await import("../../lib/store-pg.mjs");
  const { taskExtra } = await import("../../lib/store-pg.mjs");
  // pack: non-column fields → extra; column fields stay out of it
  const t = task(7, { costKind: "subagent-notional", tokens: { input: 5, output: 9 }, count: 3, _aid: "a1" });
  const extra = taskExtra(t);
  ok(extra.costKind === "subagent-notional" && extra.count === 3 && extra._aid === "a1" && extra.tokens?.output === 9,
     "costKind/tokens/count/_aid land in extra");
  ok(!("title" in extra) && !("status" in extra) && !("costUsd" in extra), "column fields stay OUT of extra");
  // write path: the INSERT actually carries the extra parameter
  const { log, pool } = mockPool();
  const store = new PS({ pool });
  await store.saveDelta("local", baseState(), baseState({ tasks: [t] }), { src: "t" });
  const ins = log.find(l => l.sql.includes("INSERT INTO tasks"));
  ok(!!ins && ins.sql.includes("extra") && JSON.parse(ins.vals[15]).costKind === "subagent-notional",
     "task INSERT persists extra as the 16th column");
}

console.log("saveDelta: no-op short-circuit");
{
  const { log, pool } = mockPool();
  const store = new PgStore({ pool });
  const prev = baseState({ tasks: [task(1)], events: [event(1)] });
  const next = JSON.parse(JSON.stringify(prev));
  const n = await store.saveDelta("local", prev, next, { src: "test-hub" });
  ok(n === 0, "identical snapshots report 0 changes");
  ok(log.length === 0, "identical snapshots issue no statements (and no NOTIFY)");
}

console.log("saveDelta: foreign-row immunity by construction");
{
  const { log, pool } = mockPool();
  const store = new PgStore({ pool });
  // A foreign writer added task 999 + event 999 to the DB. The hub has never seen them: they are
  // in NEITHER snapshot. Nothing the delta writes may reference id 999.
  const prev = baseState({ tasks: [task(1)] });
  const next = baseState({ tasks: [task(1, { status: "doing" })] });
  await store.saveDelta("local", prev, next, { src: "test-hub" });
  const touches999 = log.some(l => (l.vals || []).some(v => v === 999 || (Array.isArray(v) && v.includes(999))));
  ok(!touches999, "a row the hub never saw is never referenced");
  ok(log.filter(l => l.sql.includes("DELETE")).length === 0, "an update-only tick issues no deletes at all");
}

console.log("saveDelta: peers + messages diff by natural key");
{
  const { log, pool } = mockPool();
  const store = new PgStore({ pool });
  const prev = baseState({
    peers: { a: { lastSeen: 1, status: "", project: "p" }, b: { lastSeen: 1, status: "", project: "p" } },
    messages: [{ id: 1, ts: 1, from: "a", to: "b", project: "p", text: "hi", refs: [] }],
  });
  const next = baseState({
    peers: { a: { lastSeen: 2, status: "", project: "p" } },                    // b dropped, a touched
    messages: [{ id: 1, ts: 1, from: "a", to: "b", project: "p", text: "hi", refs: [] },
               { id: 2, ts: 2, from: "b", to: "a", project: "p", text: "yo", refs: [] }],
  });
  await store.saveDelta("local", prev, next, { src: "test-hub" });
  const peerUpserts = log.filter(l => l.sql.includes("INSERT INTO peers"));
  const peerDeletes = log.filter(l => l.sql.includes("DELETE FROM peers"));
  const msgInserts = log.filter(l => l.sql.includes("INSERT INTO messages"));
  ok(peerUpserts.length === 1 && peerUpserts[0].vals[0] === "a", "upserts only the touched peer");
  ok(peerDeletes.length === 1 && JSON.stringify(peerDeletes[0].vals[1]) === '["b"]', "deletes only the dropped peer by session list");
  ok(msgInserts.length === 1 && msgInserts[0].vals[0] === 2, "appends only the new message");
}

console.log("#6170: a peer's kind is written, and a kindless beat never demotes it");
{
  const { log, pool } = mockPool();
  const store = new PgStore({ pool });
  await store.touchPeer("local", "claude:p", { project: "p", status: "active", kind: "agent" });
  await store.touchPeer("local", "claude:p", { project: "p", status: "active" });   // a plain heartbeat
  const upserts = log.filter(l => l.sql.includes("INSERT INTO peers"));
  ok(upserts.length === 2 && upserts[0].sql.includes("kind"), "touchPeer writes the kind column");
  ok(upserts[0].vals[9] === "agent", "the declared kind reaches the row");
  ok(upserts[1].vals[9] === "", "a kindless heartbeat sends no kind");
  // The clause is the whole fix: without COALESCE/NULLIF the second beat above blanks the row,
  // which is exactly how the orchestrator kept demoting itself between registrations.
  ok(/kind=COALESCE\(NULLIF\(EXCLUDED\.kind,''\), peers\.kind\)/.test(upserts[1].sql),
     "the upsert keeps the stored kind when the beat carries none");

  // saveDelta is the path a RUNNING hub persists through — the persist tick, not touchPeer. The
  // first live restart of this fix still came back with empty kinds because only the other two
  // writers had the column, so this leg exists to fail loudly if that regresses.
  const { log: dlog, pool: dpool } = mockPool();
  const deltaStore = new PgStore({ pool: dpool });
  await deltaStore.saveDelta("local",
    baseState({ peers: { "mac:p": { lastSeen: 1, project: "p", kind: "orch" } } }),
    baseState({ peers: { "mac:p": { lastSeen: 2, project: "p", kind: "orch" } } }),
    { src: "test-hub" });
  const deltaUpsert = dlog.filter(l => l.sql.includes("INSERT INTO peers"))[0];
  ok(!!deltaUpsert && deltaUpsert.vals[9] === "orch", "saveDelta — the hub's real persist tick — carries the kind");
  ok(!!deltaUpsert && /kind=COALESCE\(NULLIF\(EXCLUDED\.kind,''\), peers\.kind\)/.test(deltaUpsert.sql),
     "…and is non-demoting on that path too");

  const { log: slog, pool: spool } = mockPool();
  const snapStore = new PgStore({ pool: spool });
  await snapStore.saveSnapshot("local", baseState({ peers: { "claude:p": { lastSeen: 1, project: "p", kind: "agent" } } }));
  const snapUpsert = slog.filter(l => l.sql.includes("INSERT INTO peers"))[0];
  ok(!!snapUpsert && snapUpsert.vals[9] === "agent", "the snapshot path writes the kind too");
  ok(!!snapUpsert && /kind=COALESCE\(NULLIF\(EXCLUDED\.kind,''\), peers\.kind\)/.test(snapUpsert.sql),
     "…and is non-demoting as well: a snapshot written from memory that has forgotten the kind must not erase it");
}

// --- Section 2: live Postgres integration (opt-in) ----------------------------------------------
const PG_URL = process.env.RELAY_TEST_PG_URL || "";
if (!PG_URL) {
  console.log("\n(live Postgres section skipped — set RELAY_TEST_PG_URL to run it)");
} else {
  console.log("\nlive Postgres: delta round-trip + LISTEN/NOTIFY + foreign-row survival");
  const A = new PgStore({ url: PG_URL });    // "the hub"
  const B = new PgStore({ url: PG_URL });    // "the second writer"
  await A.init(); await B.init();
  const orgId = `t${Date.now() % 1e9}`;      // fresh org per run — keeps reruns independent
  await A.createOrg({ id: orgId, name: orgId, ownerPubkey: "test" });

  // LISTEN as the hub would
  const notes = [];
  await A.subscribeChanges(p => notes.push(p));

  // hub persists a delta
  const s0 = baseState();
  const s1 = baseState({ tasks: [task(1)], events: [event(1)] });
  await A.saveDelta(orgId, s0, s1, { src: "hub-A" });

  // second writer adds a foreign task directly
  await B.upsertTask(orgId, task(999, { title: "foreign", status: "todo" }));
  await B.notifyChanges("writer-B");

  // hub persists ANOTHER delta (this used to destroy task 999)
  const s2 = baseState({ tasks: [task(1, { status: "done" })], events: [event(1)] });
  await A.saveDelta(orgId, s1, s2, { src: "hub-A" });

  const snap = await A.loadSnapshot(orgId);
  ok(snap.tasks.some(t => t.id === 999 && t.title === "foreign"), "foreign row SURVIVES the hub's persist tick");
  ok(snap.tasks.some(t => t.id === 1 && t.status === "done"), "hub's own delta landed");

  await eventually(() => ["writer-B", "hub-A"].every(src => notes.some(p => p.src === src)), "both change notices");
  ok(notes.some(p => p.src === "writer-B"), "hub RECEIVES the second writer's NOTIFY");
  ok(notes.some(p => p.src === "hub-A"), "hub's own saveDelta also NOTIFYs (for other hub instances)");

  // #6170: the actual bug. Peer kinds lived only in hub memory, so every restart forgot who was
  // crew and who was the orchestrator, and the overseer warned about its own crew (08:05 and
  // 08:20 on 09-03). This is register -> snapshot -> reload, against real Postgres.
  await A.touchPeer(orgId, "claude:p6170", { project: "p6170", status: "active", kind: "agent" });
  await A.touchPeer(orgId, "mac:p6170", { project: "p6170", status: "orchestrating", kind: "orch" });
  await A.touchPeer(orgId, "owner@laptop", { project: "p6170", status: "watching" });   // genuinely kindless

  // the heartbeats that used to erase it: same peers, no kind on the beat
  await A.touchPeer(orgId, "claude:p6170", { project: "p6170" });
  await A.touchPeer(orgId, "mac:p6170", { project: "p6170" });

  // And through saveDelta, the way the live hub writes: state in memory -> persist tick -> reload.
  const beforeTick = baseState({ peers: {} });
  const afterTick = baseState({ peers: {
    "delta:p6170": { lastSeen: 7, project: "p6170", status: "active", kind: "agent" },
  } });
  await A.saveDelta(orgId, beforeTick, afterTick, { src: "hub-A" });

  const reloaded = await A.loadSnapshot(orgId);
  ok(reloaded.peers["delta:p6170"]?.kind === "agent",
     "#6170: a kind persisted by the hub's own delta tick survives the reload");
  ok(reloaded.peers["claude:p6170"]?.kind === "agent", "#6170: a crew seat is still 'agent' after a reload");
  ok(reloaded.peers["mac:p6170"]?.kind === "orch", "#6170: the orchestrator is still 'orch' — not demoted by its own beat");
  ok(!reloaded.peers["owner@laptop"]?.kind, "#6170: a peer that never declared a kind stays blank, not invented");

  // And the exemption that consumes it: same predicate the hub's declaredCrewFor uses.
  const crew = Object.entries(reloaded.peers)
    .filter(([, peer]) => (peer.project || "") === "p6170" && (peer.kind === "agent" || peer.kind === "orch"))
    .map(([sid]) => sid).sort();
  ok(JSON.stringify(crew) === JSON.stringify(["claude:p6170", "delta:p6170", "mac:p6170"]),
     "#6170: the declared crew survives a restart, so the overseer stops warning about its own seats");

  // The migration itself, which is what actually runs on the remotehost hub: its peers table predates
  // the column. Rebuild the OLD shape with a row in it, boot a store over the top, and check the
  // ALTER is additive — column present, existing row untouched, and writable afterwards.
  {
    await A.pool.query("DROP TABLE IF EXISTS peers");
    await A.pool.query(`CREATE TABLE peers (
      session TEXT NOT NULL, org_id TEXT NOT NULL, pubkey TEXT, project TEXT, status TEXT,
      hook_version TEXT, last_seen BIGINT, online BOOLEAN DEFAULT FALSE, delivered_up_to BIGINT DEFAULT 0,
      PRIMARY KEY (org_id, session))`);
    await A.pool.query("INSERT INTO peers(session, org_id, project, status, last_seen) VALUES($1,$2,$3,$4,$5)",
      ["old:p6170", orgId, "p6170", "here before the migration", 42]);
    await A.pool.query("DELETE FROM schema_meta WHERE version > 1");   // that shape was only ever recorded as 1

    const C = new PgStore({ url: PG_URL });
    await C.init();                                   // applies the pending steps to the old table
    const cols = await C.pool.query("SELECT column_name FROM information_schema.columns WHERE table_name='peers'");
    ok(cols.rows.some(r => r.column_name === "kind"), "#6170: booting over an OLD peers table adds the kind column");
    const kept = await C.readPeer(orgId, "old:p6170");
    ok(kept?.status === "here before the migration" && kept?.kind === "",
       "#6170: the pre-migration row survives, with an empty kind rather than a guess");
    await C.touchPeer(orgId, "old:p6170", { project: "p6170", kind: "agent" });
    ok((await C.readPeer(orgId, "old:p6170"))?.kind === "agent", "#6170: and the migrated row takes a kind");
    await C.init();                                   // idempotent: a second boot must not throw
    ok(true, "#6170: the ALTER is idempotent — a second boot is a no-op");
    await C.close();
  }

  await A.close(); await B.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

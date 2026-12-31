// trantor Phase 1 Postgres store: implements the frozen STORE_API from ./store-contract.mjs as the durable
// backing when RELAY_STORE=pg. SAFETY: the typeof checks here decode untrusted jsonb rows at the boundary.
/* oxlint-disable anti-slop/no-runtime-typeof */
import { measureSync } from "./hub-diagnostics.mjs";
import { createDispatcherStore } from "./dispatcher/store.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { KV_KEYS, DEFAULT_ORG, CHANGE_CHANNEL } from "./store-contract.mjs";
import { migrateSchema, pendingSchemaSteps } from "./store-schema.mjs";
import { normalizeIntake } from "./capture/intake-state.mjs";
import { ANSWER_MS, askOnce, hearErrors, keepConnected, patient, upsertRows } from "./pg-connection.mjs";
import { changedSendIds, saveSendIds, sendIdFromRow } from "./store-send-ids.mjs";

const LOAD_MS = 60_000;
const asJson = (v, fallback) => (v === undefined ? fallback : v);
const ms = (v, fallback = Date.now()) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};
const num = (v) => (v == null ? v : Number(v));

// PostgreSQL rejects U+0000 in both text and jsonb. Sanitize the complete row projection here,
// below every caller, so an old client or an imported nested payload cannot poison the delta.
export function stripNulDeep(value) {
  if (typeof value === "string") return value.replace(/\u0000/g, "");
  if (Array.isArray(value)) {
    let changed = false;
    const clean = value.map(child => {
      const next = stripNulDeep(child);
      if (next !== child) changed = true;
      return next;
    });
    return changed ? clean : value;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    let changed = false;
    const clean = {};
    for (const [key, child] of entries) {
      const nextKey = key.replace(/\u0000/g, "");
      const nextValue = stripNulDeep(child);
      if (nextKey !== key || nextValue !== child) changed = true;
      clean[nextKey] = nextValue;
    }
    if (!changed && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) return value;
    return clean;
  }
  return value;
}

const EVENT_COLUMN_KEYS = ["id", "ts", "type", "project", "by", "by_session", "taskId", "task_id", "payload"];
function stripEventPayload(evt = {}) {
  const payload = {};
  if (evt.payload && typeof evt.payload === "object") Object.assign(payload, evt.payload);
  // The nested payload gets the same treatment as the top level. It used to be copied in wholesale,
  // so a column key riding inside it (an `id` from an imported event) was stored and then clobbered
  // the real column on the way back out.
  for (const k of EVENT_COLUMN_KEYS) delete payload[k];
  for (const [k, v] of Object.entries(evt)) {
    if (EVENT_COLUMN_KEYS.includes(k)) continue;
    payload[k] = v;
  }
  return payload;
}

// The COLUMNS are the truth, so the payload spreads FIRST and columns after: a stored `id` spread last
// once overwrote the row id and silently killed the append-only log.
function eventFromRow(row) {
  const payload = row.payload && typeof row.payload === "object" ? row.payload : {};
  const ev = {
    ...payload,
    id: Number(row.id),
    ts: Number(row.ts),
    type: row.type,
    project: row.project || "",
    by: row.by_session || "",
  };
  if (row.task_id != null) ev.taskId = Number(row.task_id);
  return ev;
}

// Task fields WITH a column. Everything else on a card rides in `extra` — the columns win on
// conflict so a stale extra blob can never shadow projected state.
const TASK_COLUMN_KEYS = new Set([
  "id", "project", "title", "status", "assignee", "source", "difficulty", "model", "phase",
  "costUsd", "cost_usd", "deps", "history", "ts", "created", "updated",
]);

export function taskExtra(t = {}) {
  const extra = {};
  for (const [k, v] of Object.entries(t)) if (!TASK_COLUMN_KEYS.has(k) && v !== undefined) extra[k] = v;
  return extra;
}

export function taskFromRow(row) {
  const extra = row.extra && typeof row.extra === "object" ? row.extra : {};
  return {
    ...extra,
    id: Number(row.id),
    project: row.project || "",
    title: row.title || "",
    status: row.status || "todo",
    assignee: row.assignee || "",
    source: row.source || "",
    difficulty: row.difficulty || "",
    model: row.model || "",
    phase: row.phase || "",
    costUsd: row.cost_usd == null ? null : Number(row.cost_usd),
    deps: Array.isArray(row.deps) ? row.deps : [],
    history: Array.isArray(row.history) ? row.history : [],
    ts: row.created == null ? 0 : Number(row.created),
    updated: row.updated == null ? 0 : Number(row.updated),
  };
}

function msgFromRow(row) {
  const m = {
    id: Number(row.id),
    ts: Number(row.ts),
    from: row.from_session || "",
    to: row.to_session || "",
    project: row.project || "",
    text: row.text || "",
    refs: Array.isArray(row.refs) ? row.refs : [],
    // absent rather than 0/null when there is no reply link, so `if (m.re)` reads the same as it
    // does on a message the hub minted this session.
    re: row.re == null ? undefined : Number(row.re),
  };
  // #7140: the two fields contractIsAck() reads. Absent unless the sender said so, exactly as the
  // hub mints them (`wake` only when false, `kind` only when given). A NULL wake stays absent —
  // never false — so a row written before the column existed remains a normal contract.
  if (row.wake === false) m.wake = false;
  if (row.kind) m.kind = String(row.kind);
  if (Array.isArray(row.options)) m.options = row.options;
  return m;
}

// The message columns the ack disposition depends on, in INSERT order. NULL is "not said".
const msgAckCols = (m) => [m.wake === false ? false : null, m.kind ? String(m.kind).slice(0, 40) : null];

function peerFromRow(row) {
  return {
    session: row.session,
    pubkey: row.pubkey || "",
    project: row.project || "",
    status: row.status || "",
    hookVersion: row.hook_version || "",
    lastSeen: row.last_seen == null ? 0 : Number(row.last_seen),
    online: !!row.online,
    deliveredUpTo: row.delivered_up_to == null ? 0 : Number(row.delivered_up_to),
    kind: row.kind || "",   // #6170: survives the restart that used to forget who was crew
    machine: row.machine || "",
    llm: row.llm || "",
    model: row.model || "",
    accountIdentity: row.account_identity || null,
    adapterVersion: row.adapter_version || null,
    unmerged: row.unmerged || null,
  };
}

function identityFromRow(row) {
  if (!row) return null;
  return {
    pubkey: row.pubkey,
    orgId: row.org_id || "",
    name: row.name || "",
    kind: row.kind || "agent",
    scopes: row.scopes && typeof row.scopes === "object" ? row.scopes : {},
    enrolledBy: row.enrolled_by || "",
    createdAt: row.created_at == null ? 0 : Number(row.created_at),
    revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
    revoked: row.revoked_at != null,
  };
}

function deviceFromRow(row) {
  return {
    pubkey: row.pubkey,
    apns_token: row.apns_token,
    env: row.env,
    bundle_id: row.bundle_id,
    name: row.name || "",
    created: Number(row.created || 0),
    last_ok: Number(row.last_ok || 0),
    preview_mode: row.preview_mode || "project",
    muted_projects: Array.isArray(row.muted_projects) ? row.muted_projects : [],
  };
}

// The kv projection of hub state — shared by saveSnapshot and saveDelta so the two can never drift.
function kvFromState(state) {
  return {
    liveSettings: state.liveSettings || { enabled: true, keepDays: 30, phone: true },
    liveItems: state.liveItems || [],
    liveUploads: state.liveUploads || [],
    liveBuilds: state.liveBuilds || [],
    liveReaders: state.liveReaders || {},
    liveActivities: state.liveActivities || [],
    notificationRefs: state.notificationRefs || [],
    // held phone messages wait up to a day and must outlive a restart (#15142)
    sessionPrompts: state.sessionPrompts || [],
    verifyGates: state.verifyGates || [],
    balances: state.balances || { ts: 0, by: "", entries: [] },
    handoffLog: state.handoffLog || [],
    aliases: state.aliases || {},
    phaseMeta: state.phaseMeta || {},
    focus: state.focus || {},
    projectMeta: state.projectMeta || {},
    lessons: state.lessons || [],
    orgPolicy: state.orgPolicy || {},
    proposals: state.proposals || [],
    requests: state.requests || [],
    contractReap: state.contractReap || {},
    // #19113: the machine keeper's mode, drains and live reservations survive a restart on
    // Postgres exactly as they do on a file hub (hub/store.mjs).
    keeperMode: state.keeperMode === "advise" || state.keeperMode === "on" ? state.keeperMode : "off",
    keeperDrains: state.keeperDrains || {},
    keeperReservations: Array.isArray(state.keeperReservations) ? state.keeperReservations : [],
    captureIntake: normalizeIntake(state.captureIntake),
    capturePeople: state.capturePeople || [],
    meta: {
      stateVersion: Number(state.stateVersion || 0),
      stateReadableFrom: Number(state.stateReadableFrom || 0),
      overseerState: state.overseerState || {},
      taskSeq: Number(state.taskSeq || 0),
      verifyGateSeq: Number(state.verifyGateSeq || 0),
      proposalSeq: Number(state.proposalSeq || 0),
      requestSeq: Number(state.requestSeq || 0),
      chatHosts: state.chatHosts || {},
      sessionPromptSeq: Number(state.sessionPromptSeq || 0),
      cardEventsBackfilled: !!state.cardEventsBackfilled,
      eventSeq: Number(state.eventSeq || 0),
      inviteTokens: state.inviteTokens || {},
      instances: state.instances || {},
      balancesByMachine: state.balancesByMachine || {},
      rentProviders: state.rentProviders || {},
    },
    subagentCostReset: !!state.subagentCostReset,
    seq: Number(state.seq || 0),
  };
}

// Diff two entity lists by id: what must be upserted, what must be deleted. Rows the hub has never
// seen (present in NEITHER list — e.g. written by the migration importer or another hub) are
// untouched by construction: that is the property that makes multi-writer safe.
function diffById(prevArr, nextArr, idOf) {
  const prevMap = new Map();
  for (const x of prevArr || []) prevMap.set(idOf(x), x);
  const upserts = [];
  const added = [];
  const updated = [];
  const nextIds = new Set();
  for (const x of nextArr || []) {
    const id = idOf(x);
    nextIds.add(id);
    const p = prevMap.get(id);
    if (p === undefined) { upserts.push(x); added.push(x); }
    else if (p !== x && JSON.stringify(p) !== JSON.stringify(x)) { upserts.push(x); updated.push(x); }
  }
  const deletes = [];
  for (const id of prevMap.keys()) if (!nextIds.has(id)) deletes.push(id);
  return { upserts, added, updated, deletes };
}

export class PgStore {
  // Retried callbacks must contain only database work; external effects belong after commit.
  async transaction(fn, { isolation = "serializable" } = {}) {
    if (!["serializable", "repeatable read", "read committed"].includes(isolation)) {
      throw new RangeError("unsupported transaction isolation");
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      const client = await this.pool.connect();
      let discard;
      try {
        await client.query(`BEGIN ISOLATION LEVEL ${isolation.toUpperCase()}`);
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try { await client.query("ROLLBACK"); }
        catch (rollbackError) { discard = rollbackError; }
        if (!["40001", "40P01"].includes(error.code) || attempt === 3) throw error;
      } finally {
        client.release(discard);
      }
      await delay((10 + Math.floor(Math.random() * 41)) * attempt);
    }
  }

  serializeKv(key, value) {
    const encoded = measureSync(this.diagnostics, `pg.kv.${key}.serialize`, () => JSON.stringify(value));
    this.diagnostics?.recordStep(`pg.kv.${key}.write`, Buffer.byteLength(encoded));
    return encoded;
  }

  createDispatcherStore() {
    return createDispatcherStore({ pool: this.pool, transaction: this.transaction.bind(this), diagnostics: this.diagnostics });
  }

  constructor(options = {}) {
    this.diagnostics = options.diagnostics;
    this.url = options.url || process.env.RELAY_DATABASE_URL || process.env.DATABASE_URL || "";
    this.pool = options.pool || null;
    this.ownsPool = !options.pool;
    this.readOnly = !!options.readOnly;
    this.loadMs = options.loadMs || LOAD_MS;
    this.waitingSteps = [];
  }

  async init() {
    if (!this.pool) {
      if (!this.url) throw new Error("Postgres store selected but RELAY_DATABASE_URL/DATABASE_URL is not set");
      let mod;
      try { mod = await import("pg"); }
      catch (e) { throw new Error(`Postgres store requires the optional 'pg' package: ${e.message}`); }
      const Pool = mod.Pool || mod.default?.Pool;
      if (!Pool) throw new Error("Postgres store could not load pg.Pool");
      this.newPool = extra => hearErrors(new Pool({ connectionString: this.url, connectionTimeoutMillis: ANSWER_MS, keepAlive: true, ...extra }));
      this.pool = this.newPool(this.readOnly && { onConnect: client => client.query("SET default_transaction_read_only = on") });
    }
    if (this.readOnly) {
      const mode = await this.pool.query("SHOW transaction_read_only");
      if (mode.rows[0]?.transaction_read_only !== "on") throw new Error("Postgres did not open read only");
      this.waitingSteps = await pendingSchemaSteps(this.pool);
      return;
    }
    await this.transaction(client => migrateSchema(client), { isolation: "read committed" });
    await this.createOrg({ id: DEFAULT_ORG, name: "Local", ownerPubkey: "local-owner" });
  }

  /// Connections of their own for work that keeps one while it uses the store.
  lockPool() { return this.locks ||= this.newPool?.() || this.pool; }

  async close() {
    this._closed = true;
    if (this.locks && this.locks !== this.pool) await this.locks.end();
    if (this._listenClient) { try { this._listenClient.release(true); } catch {} this._listenClient = null; }
    if (this.pool && this.ownsPool) await this.pool.end();
  }

  async appendEvent(orgId, evt) {
    const r = await this.pool.query(
      `INSERT INTO events(org_id, ts, type, project, by_session, task_id, payload)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb) RETURNING id`,
      [
        orgId,
        ms(evt.ts),
        String(evt.type || ""),
        evt.project || "",
        evt.by ?? evt.by_session ?? "",
        evt.taskId ?? evt.task_id ?? null,
        JSON.stringify(stripEventPayload(evt)),
      ],
    );
    return Number(r.rows[0].id);
  }

  async readEvents(orgId, filters = {}) {
    const limit = Math.min(Math.max(Number(filters.limit || 300), 0), 5000);
    const vals = [orgId];
    const where = ["org_id=$1"];
    if (filters.project) { vals.push(filters.project); where.push(`project=$${vals.length}`); }
    if (filters.by) { vals.push(filters.by); where.push(`by_session=$${vals.length}`); }
    if (filters.since) { vals.push(Number(filters.since)); where.push(`id>$${vals.length}`); }
    const types = String(filters.type || "").split(",").map(s => s.trim()).filter(Boolean);
    if (types.length) {
      const parts = [];
      for (const t of types) {
        vals.push(t.endsWith(".") ? `${t}%` : t);
        parts.push(t.endsWith(".") ? `type LIKE $${vals.length}` : `type=$${vals.length}`);
      }
      where.push(`(${parts.join(" OR ")})`);
    }
    if (filters.taskId != null) {
      vals.push(Number(filters.taskId));
      where.push(`(task_id=$${vals.length} OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(payload->'refs') AS r(v) WHERE r.v=$${vals.length}::text))`);
    }
    vals.push(limit);
    const r = await this.pool.query(
      `SELECT * FROM events WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT $${vals.length}`,
      vals,
    );
    const events = r.rows.map(eventFromRow).reverse();
    const latest = await this.pool.query("SELECT COALESCE(MAX(id),0) AS id FROM events WHERE org_id=$1", [orgId]);
    return { events, cursor: events.length ? events[events.length - 1].id : Number(filters.since || 0), latest: Number(latest.rows[0].id) };
  }

  async pruneEvents(orgId, olderThanMs) {
    const r = await this.pool.query("DELETE FROM events WHERE org_id=$1 AND ts<$2", [orgId, Number(olderThanMs)]);
    return r.rowCount || 0;
  }

  async appendTurns(orgId, rows) {
    const unique = [];
    const seen = new Set();
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      unique.push(row);
    }
    if (!unique.length) return { storedRows: [], duplicates: rows.length };
    const values = [];
    const tuples = unique.map(row => {
      const base = values.length;
      values.push(
        orgId, row.id, row.ts, row.project, row.agent, row.persona, row.machine,
        row.outcome, row.model, row.duration_ms, row.tokens, row.card,
        JSON.stringify(stripNulDeep(row)),
      );
      return `(${Array.from({ length: 13 }, (_, i) => `$${base + i + 1}`).join(",")})`;
    });
    const result = await this.pool.query(
      `INSERT INTO turns(org_id, id, ts, project, agent, persona, machine, outcome, model, duration_ms, tokens, card, row)
       VALUES ${tuples.join(",")} ON CONFLICT(org_id, id) DO NOTHING RETURNING id`,
      values,
    );
    const inserted = new Set(result.rows.map(row => String(row.id)));
    const storedRows = unique.filter(row => inserted.has(row.id));
    return { storedRows, duplicates: rows.length - storedRows.length };
  }

  async loadTurns(orgId, sinceMs = 0) {
    const result = await this.pool.query(
      "SELECT row FROM turns WHERE org_id=$1 AND ts>=$2 ORDER BY ts ASC, id ASC",
      [orgId, Number(sinceMs)],
    );
    return result.rows.map(({ row }) => typeof row === "string" ? JSON.parse(row) : row);
  }

  async pruneTurns(orgId, olderThanMs) {
    const result = await this.pool.query("DELETE FROM turns WHERE org_id=$1 AND ts<$2", [orgId, Number(olderThanMs)]);
    return result.rowCount || 0;
  }

  async upsertTask(orgId, task) {
    await this.transaction(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`dispatcher:${orgId}`]);
      await client.query(
      `INSERT INTO tasks(id, org_id, project, title, status, assignee, source, difficulty, model, phase, cost_usd, deps, history, created, updated, extra)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16::jsonb)
       ON CONFLICT(org_id, id) DO UPDATE SET
         project=EXCLUDED.project, title=EXCLUDED.title, status=EXCLUDED.status, assignee=EXCLUDED.assignee,
         source=EXCLUDED.source, difficulty=EXCLUDED.difficulty, model=EXCLUDED.model, phase=EXCLUDED.phase,
         cost_usd=EXCLUDED.cost_usd, deps=EXCLUDED.deps, history=EXCLUDED.history, created=EXCLUDED.created, updated=EXCLUDED.updated, extra=EXCLUDED.extra`,
      [
        Number(task.id), orgId, task.project || "", task.title || "", task.status || "todo",
        task.assignee || "", task.source || "", task.difficulty || "", task.model || "", task.phase || "",
        typeof task.costUsd === "number" ? task.costUsd : null,
        JSON.stringify(Array.isArray(task.deps) ? task.deps : []),
        JSON.stringify(Array.isArray(task.history) ? task.history : []),
        ms(task.ts || task.created, 0), ms(task.updated || task.ts, 0), JSON.stringify(taskExtra(task)),
      ],
      );
    });
  }

  async readTasks(orgId, filters = {}) {
    const vals = [orgId];
    const where = ["org_id=$1"];
    if (filters.project) { vals.push(filters.project); where.push(`project=$${vals.length}`); }
    if (filters.status) { vals.push(filters.status); where.push(`status=$${vals.length}`); }
    const r = await this.pool.query(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY id ASC`, vals);
    return r.rows.map(taskFromRow);
  }

  async appendMessage(orgId, msg) {
    const refs = Array.isArray(msg.refs) ? msg.refs : [];
    const r = await this.pool.query(
      `WITH next_id AS (SELECT COALESCE(MAX(id),0)+1 AS id FROM messages WHERE org_id=$1)
       INSERT INTO messages(id, org_id, ts, from_session, to_session, project, text, refs, re, wake, kind, options)
       SELECT id, $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11::jsonb FROM next_id RETURNING id`,
      [orgId, ms(msg.ts), msg.from || msg.from_session || "anon", msg.to || msg.to_session || "all", msg.project || "", String(msg.text ?? ""), JSON.stringify(refs), Number(msg.re) > 0 ? Number(msg.re) : null, ...msgAckCols(msg), JSON.stringify(msg.options ?? null)],
    );
    return Number(r.rows[0].id);
  }

  async readInbox(orgId, session, since = 0, options = {}) {
    const r = await this.pool.query(
      `SELECT * FROM messages
       WHERE org_id=$1 AND id>$2 AND (to_session=$3 OR to_session='all') AND from_session<>$3
       ORDER BY id ASC`,
      [orgId, Number(since || 0), session],
    );
    const messages = r.rows.map(msgFromRow);
    const cursor = messages.length ? messages[messages.length - 1].id : Number(since || 0);
    if (!options.peek) await this.markDelivered(orgId, session, cursor);
    return { messages, cursor };
  }

  async markDelivered(orgId, session, upTo) {
    const n = Number(upTo || 0);
    if (!session || !n) return;
    await this.pool.query(
      `INSERT INTO peers(session, org_id, last_seen, delivered_up_to)
       VALUES($1,$2,0,$3)
       ON CONFLICT(org_id, session) DO UPDATE SET delivered_up_to=GREATEST(peers.delivered_up_to, EXCLUDED.delivered_up_to)`,
      [session, orgId, n],
    );
  }

  async touchPeer(orgId, session, patch = {}) {
    if (!session || session === "all") return;
    await this.pool.query(
      `INSERT INTO peers(session, org_id, pubkey, project, status, hook_version, last_seen, online, delivered_up_to, kind, machine, llm, model, account_identity, adapter_version, unmerged)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16::jsonb)
       ON CONFLICT(org_id, session) DO UPDATE SET
         pubkey=COALESCE(EXCLUDED.pubkey, peers.pubkey),
         project=COALESCE(NULLIF(EXCLUDED.project,''), peers.project),
         status=COALESCE(EXCLUDED.status, peers.status),
         hook_version=COALESCE(NULLIF(EXCLUDED.hook_version,''), peers.hook_version),
         last_seen=EXCLUDED.last_seen,
         online=EXCLUDED.online,
         delivered_up_to=GREATEST(peers.delivered_up_to, EXCLUDED.delivered_up_to),
         -- #6170: a KINDLESS beat must never demote a known peer. Most heartbeats carry no kind
         -- (the MCP one only learns it under TRANTOR_ORCH), and plain last_seen refreshes are the
         -- majority of writes here — overwriting on every one is how the orchestrator kept
         -- reverting to a nameless agent between registrations.
         kind=COALESCE(NULLIF(EXCLUDED.kind,''), peers.kind),
         machine=COALESCE(NULLIF(EXCLUDED.machine,''), peers.machine),
         llm=COALESCE(NULLIF(EXCLUDED.llm,''), peers.llm),
         model=COALESCE(NULLIF(EXCLUDED.model,''), peers.model),
         account_identity=COALESCE(EXCLUDED.account_identity, peers.account_identity),
         adapter_version=COALESCE(NULLIF(EXCLUDED.adapter_version,''), peers.adapter_version),
             unmerged=COALESCE(EXCLUDED.unmerged, peers.unmerged)`,
      [
        session, orgId, patch.pubkey || null, patch.project || "", patch.status ?? null,
        patch.hookVersion || patch.hook_version || "", ms(patch.lastSeen || patch.last_seen),
        patch.online ?? true, Number(patch.deliveredUpTo || patch.delivered_up_to || 0),
        patch.kind || "", patch.machine || "", patch.llm || "", patch.model || "",
        patch.accountIdentity ? JSON.stringify(patch.accountIdentity) : null, patch.adapterVersion || null,
        patch.unmerged ? JSON.stringify(patch.unmerged) : null,
      ],
    );
  }

  async readPeers(orgId) {
    const r = await this.pool.query("SELECT * FROM peers WHERE org_id=$1 ORDER BY session ASC", [orgId]);
    return r.rows.map(peerFromRow);
  }

  async readPeer(orgId, session) {
    const r = await this.pool.query("SELECT * FROM peers WHERE org_id=$1 AND session=$2", [orgId, session]);
    return r.rows[0] ? peerFromRow(r.rows[0]) : null;
  }

  async getKV(orgId, key) {
    const r = await this.pool.query("SELECT value FROM kv WHERE org_id=$1 AND key=$2", [orgId, key]);
    return r.rows[0]?.value ?? null;
  }

  async setKV(orgId, key, value) {
    await this.pool.query(
      `INSERT INTO kv(org_id, key, value) VALUES($1,$2,$3::jsonb)
       ON CONFLICT(org_id, key) DO UPDATE SET value=EXCLUDED.value`,
      [orgId, key, JSON.stringify(value ?? null)],
    );
  }

  async upsertIdentity(orgId, identity) {
    await this.pool.query(
      `INSERT INTO identities(pubkey, org_id, name, kind, scopes, enrolled_by, created_at, revoked_at)
       VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8)
       ON CONFLICT(pubkey) DO UPDATE SET
         org_id=EXCLUDED.org_id, name=EXCLUDED.name, kind=EXCLUDED.kind, scopes=EXCLUDED.scopes,
         enrolled_by=EXCLUDED.enrolled_by, revoked_at=EXCLUDED.revoked_at`,
      [
        identity.pubkey, orgId, identity.name || identity.pubkey, identity.kind || "agent",
        JSON.stringify(identity.scopes || {}), identity.enrolledBy || identity.enrolled_by || "",
        ms(identity.createdAt || identity.created_at), identity.revokedAt || identity.revoked_at || null,
      ],
    );
  }

  async readIdentity(pubkey) {
    const r = await this.pool.query("SELECT * FROM identities WHERE pubkey=$1", [pubkey]);
    return identityFromRow(r.rows[0]);
  }

  async createOrg({ id, name, ownerPubkey }) {
    await this.pool.query(
      "INSERT INTO orgs(id, name, owner_pubkey, created_at) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING",
      [id, name || id, ownerPubkey || "", Date.now()],
    );
  }

  async addMember(orgId, pubkey, role) {
    await this.pool.query(
      `INSERT INTO org_members(org_id, pubkey, role, added_at) VALUES($1,$2,$3,$4)
       ON CONFLICT(org_id, pubkey) DO UPDATE SET role=EXCLUDED.role`,
      [orgId, pubkey, ["owner", "admin", "member"].includes(role) ? role : "member", Date.now()],
    );
  }

  async readOrgOf(pubkey) {
    const r = await this.pool.query(
      "SELECT org_id, role FROM org_members WHERE pubkey=$1 ORDER BY CASE role WHEN 'owner' THEN 1 WHEN 'admin' THEN 2 ELSE 3 END LIMIT 1",
      [pubkey],
    );
    return r.rows[0] ? { orgId: r.rows[0].org_id, role: r.rows[0].role } : null;
  }

  async saveSnapshot(orgId, state) {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`dispatcher:${orgId}`]);
      await c.query("DELETE FROM tasks WHERE org_id=$1", [orgId]);
      await c.query("DELETE FROM events WHERE org_id=$1", [orgId]);
      await c.query("DELETE FROM messages WHERE org_id=$1", [orgId]);
      await c.query("DELETE FROM peers WHERE org_id=$1", [orgId]);
      await c.query("DELETE FROM send_ids WHERE org_id=$1", [orgId]);
      await saveSendIds(c, orgId, changedSendIds([], state.sendIds));
      for (const t of state.tasks || []) {
        await c.query(
          `INSERT INTO tasks(id, org_id, project, title, status, assignee, source, difficulty, model, phase, cost_usd, deps, history, created, updated, extra)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16::jsonb)
           ON CONFLICT(org_id, id) DO UPDATE SET
             project=EXCLUDED.project, title=EXCLUDED.title, status=EXCLUDED.status, assignee=EXCLUDED.assignee,
             source=EXCLUDED.source, difficulty=EXCLUDED.difficulty, model=EXCLUDED.model, phase=EXCLUDED.phase,
             cost_usd=EXCLUDED.cost_usd, deps=EXCLUDED.deps, history=EXCLUDED.history, created=EXCLUDED.created, updated=EXCLUDED.updated, extra=EXCLUDED.extra`,
          [
            Number(t.id), orgId, t.project || "", t.title || "", t.status || "todo",
            t.assignee || "", t.source || "", t.difficulty || "", t.model || "", t.phase || "",
            typeof t.costUsd === "number" ? t.costUsd : null,
            JSON.stringify(Array.isArray(t.deps) ? t.deps : []),
            JSON.stringify(Array.isArray(t.history) ? t.history : []),
            ms(t.ts || t.created, 0), ms(t.updated || t.ts, 0), JSON.stringify(taskExtra(t)),
          ],
        );
      }
      await c.query(
        "DELETE FROM tasks WHERE org_id=$1 AND NOT (id = ANY($2::bigint[]))",
        [orgId, (state.tasks || []).map(t => Number(t.id)).filter(Number.isFinite)],
      );
      for (const e of state.events || []) {
        await c.query(
          `INSERT INTO events(id, org_id, ts, type, project, by_session, task_id, payload)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
           ON CONFLICT(id) DO NOTHING`,
          [Number(e.id), orgId, ms(e.ts), e.type || "", e.project || "", e.by || "", e.taskId ?? null, JSON.stringify(stripEventPayload(e))],
        );
      }
      await c.query(
        "DELETE FROM events WHERE org_id=$1 AND NOT (id = ANY($2::bigint[]))",
        [orgId, (state.events || []).map(e => Number(e.id)).filter(Number.isFinite)],
      );
      await c.query("SELECT setval(pg_get_serial_sequence('events','id'), GREATEST((SELECT COALESCE(MAX(id),0) FROM events), 1), true)");
      for (const m of state.messages || []) {
        await c.query(
          `INSERT INTO messages(id, org_id, ts, from_session, to_session, project, text, refs, re, wake, kind, options)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12::jsonb)
           ON CONFLICT(org_id, id) DO UPDATE SET ts=EXCLUDED.ts, from_session=EXCLUDED.from_session, to_session=EXCLUDED.to_session,
             project=EXCLUDED.project, text=EXCLUDED.text, refs=EXCLUDED.refs, re=EXCLUDED.re, wake=EXCLUDED.wake, kind=EXCLUDED.kind, options=EXCLUDED.options`,
          [Number(m.id), orgId, ms(m.ts), m.from || "anon", m.to || "all", m.project || "", String(m.text ?? ""), JSON.stringify(Array.isArray(m.refs) ? m.refs : []), Number(m.re) > 0 ? Number(m.re) : null, ...msgAckCols(m), JSON.stringify(m.options ?? null)],
        );
      }
      await c.query(
        "DELETE FROM messages WHERE org_id=$1 AND NOT (id = ANY($2::bigint[]))",
        [orgId, (state.messages || []).map(m => Number(m.id)).filter(Number.isFinite)],
      );
      for (const [session, p] of Object.entries(state.peers || {})) {
        await c.query(
          `INSERT INTO peers(session, org_id, pubkey, project, status, hook_version, last_seen, online, delivered_up_to, kind, machine, llm, model, account_identity, adapter_version, unmerged)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16::jsonb)
           ON CONFLICT(org_id, session) DO UPDATE SET pubkey=EXCLUDED.pubkey, project=EXCLUDED.project, status=EXCLUDED.status,
             hook_version=EXCLUDED.hook_version, last_seen=EXCLUDED.last_seen, online=EXCLUDED.online, delivered_up_to=GREATEST(peers.delivered_up_to, EXCLUDED.delivered_up_to),
             -- #6170: same non-demoting rule as touchPeer. A snapshot is written from MEMORY, and
             -- memory is exactly where the kind was being lost, so a blank in the snapshot means
             -- "not known right now", never "this peer is nothing".
             kind=COALESCE(NULLIF(EXCLUDED.kind,''), peers.kind),
             machine=COALESCE(NULLIF(EXCLUDED.machine,''), peers.machine),
             llm=COALESCE(NULLIF(EXCLUDED.llm,''), peers.llm),
             model=COALESCE(NULLIF(EXCLUDED.model,''), peers.model),
             account_identity=COALESCE(EXCLUDED.account_identity, peers.account_identity),
             adapter_version=COALESCE(NULLIF(EXCLUDED.adapter_version,''), peers.adapter_version),
             unmerged=COALESCE(EXCLUDED.unmerged, peers.unmerged)`,
          [session, orgId, p.pubkey || "", p.project || "", p.status || "", p.hookVersion || "", Number(p.lastSeen || 0), p._on === true || p.online === true, Number(p.deliveredUpTo || 0), p.kind || "", p.machine || "", p.llm || "", p.model || "", p.accountIdentity ? JSON.stringify(p.accountIdentity) : null, p.adapterVersion || null, p.unmerged ? JSON.stringify(p.unmerged) : null],
        );
      }
      await c.query(
        "DELETE FROM peers WHERE org_id=$1 AND NOT (session = ANY($2::text[]))",
        [orgId, Object.keys(state.peers || {})],
      );
      await c.query("DELETE FROM devices WHERE org_id=$1", [orgId]);
      for (const d of state.devices || []) {
        await c.query(
          `INSERT INTO devices(org_id, pubkey, apns_token, env, bundle_id, name, created, last_ok, muted_projects, preview_mode)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
          [orgId, d.pubkey, d.apns_token, d.env, d.bundle_id, d.name || "", ms(d.created, 0), Number(d.last_ok || 0), JSON.stringify(d.muted_projects || []), d.preview_mode || "project"],
        );
      }
      for (const id of Object.values(state.identities || {})) {
        await c.query(
          `INSERT INTO identities(pubkey, org_id, name, kind, scopes, enrolled_by, created_at, revoked_at)
           VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8)
           ON CONFLICT(pubkey) DO UPDATE SET
             org_id=EXCLUDED.org_id, name=EXCLUDED.name, kind=EXCLUDED.kind, scopes=EXCLUDED.scopes,
             enrolled_by=EXCLUDED.enrolled_by, revoked_at=EXCLUDED.revoked_at`,
          [
            id.pubkey, orgId, id.name || id.pubkey, id.kind || "agent",
            JSON.stringify(id.scopes || {}), id.enrolledBy || id.enrolled_by || "",
            ms(id.createdAt || id.created_at), id.revokedAt || id.revoked_at || null,
          ],
        );
      }
      const kv = kvFromState(state);
      for (const key of KV_KEYS) {
        await c.query(
          `INSERT INTO kv(org_id, key, value) VALUES($1,$2,$3::jsonb)
           ON CONFLICT(org_id, key) DO UPDATE SET value=EXCLUDED.value`,
          [orgId, key, JSON.stringify(kv[key] ?? null)],
        );
      }
      await c.query("COMMIT");
    } catch (e) {
      try { await c.query("ROLLBACK"); } catch {}
      throw e;
    } finally {
      c.release();
    }
  }

  // Incremental persist: touch ONLY rows the hub has seen (diffById), so an external writer survives and
  // the hub stops rewriting every row per tick. Events stay append-only; NOTIFY fires inside the transaction.
  async saveDelta(orgId, prev, next, { src = "" } = {}) {
    const prepareStarted = performance.now();
    this.diagnostics?.recordStep("pg.delta.prepare");
    orgId = String(stripNulDeep(orgId));
    src = String(stripNulDeep(src));
    prev ||= {};
    next ||= {};
    const tasks = diffById(prev.tasks, next.tasks, t => Number(t.id));
    const events = diffById(prev.events, next.events, e => Number(e.id));
    const messages = diffById(prev.messages, next.messages, m => Number(m.id));
    const peers = diffById(
      Object.entries(prev.peers || {}).map(([session, p]) => ({ session, ...p })),
      Object.entries(next.peers || {}).map(([session, p]) => ({ session, ...p })),
      p => p.session,
    );
    const identities = diffById(Object.values(prev.identities || {}), Object.values(next.identities || {}), i => i.pubkey);
    const devices = diffById(prev.devices, next.devices, d => d.apns_token);
    // Instance heartbeats must not sanitize and serialize the entire retained registry per tick.
    const prevInstances = prev.instances || {}, nextInstances = next.instances || {};
    const instancePatch = Object.create(null);
    const instanceDeletes = Object.keys(prevInstances).filter(key => !Object.hasOwn(nextInstances, key));
    for (const [key, row] of Object.entries(nextInstances)) {
      const prior = prevInstances[key];
      if (prior === row) continue;
      if (JSON.stringify(prior) !== JSON.stringify(row)) instancePatch[key] = row;
    }
    const instancesChanged = instanceDeletes.length > 0 || Object.keys(instancePatch).length > 0;
    const prevKv = stripNulDeep(kvFromState({ ...prev, instances: {} }));
    const nextKv = stripNulDeep(kvFromState({ ...next, instances: {} }));
    const kvChanged = KV_KEYS.filter(k => JSON.stringify(prevKv[k] ?? null) !== JSON.stringify(nextKv[k] ?? null));
    if (instancesChanged && !kvChanged.includes("meta")) kvChanged.push("meta");
    const sendIds = changedSendIds(prev.sendIds, next.sendIds);

    const changed = tasks.upserts.length + tasks.deletes.length + events.upserts.length + events.deletes.length
      + messages.upserts.length + messages.deletes.length + peers.upserts.length + peers.deletes.length
      + identities.upserts.length + devices.upserts.length + devices.deletes.length + kvChanged.length
      + sendIds.added.length + sendIds.gone.length;
    this.diagnostics?.recordDuration?.("pg.delta.prepare", performance.now() - prepareStarted);
    if (!changed) return 0;
    this.diagnostics?.recordStep("pg.delta.write");

    let tx, lost = null;
    const c = patient(await this.pool.connect());
    try {
      await c.query("BEGIN");
      // Stage KV before taking the planning lock. All rows and NOTIFY still
      // become durable at one COMMIT; a crash before it rolls back the whole delta.
      // Keep non-KV writes in their original lock order for dispatcher writers.
      if (kvChanged.includes("meta")) {
        const meta = { ...nextKv.meta, instances: stripNulDeep(instancePatch) };
        await c.query(
            `INSERT INTO kv(org_id, key, value) VALUES($1,$2,$3::jsonb)
             ON CONFLICT(org_id, key) DO UPDATE SET value = EXCLUDED.value ||
               jsonb_build_object('instances',
                 (COALESCE(NULLIF(kv.value->'instances', 'null'::jsonb), '{}'::jsonb) - $4::text[]) || (EXCLUDED.value->'instances'))`,
          [orgId, "meta", this.serializeKv("meta", meta), stripNulDeep(instanceDeletes)],
        );
      }
      // The id bound only grows: another hub may have saved a higher one since this one last read it.
      await upsertRows(c,
          `INSERT INTO kv(org_id, key, value) VALUES($1,$2,$3::jsonb)
           ON CONFLICT(org_id, key) DO UPDATE SET value=CASE WHEN kv.key='seq' THEN GREATEST(kv.value, EXCLUDED.value) ELSE EXCLUDED.value END`,
          kvChanged.filter(key => key !== "meta").map(key => [orgId, key, this.serializeKv(key, nextKv[key] ?? null)]),
          row => row[1]);
      if (changed > kvChanged.length) {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`dispatcher:${orgId}`]);
      }
      for (const raw of tasks.upserts) {
        const t = stripNulDeep(raw);
        await c.query(
          `INSERT INTO tasks(id, org_id, project, title, status, assignee, source, difficulty, model, phase, cost_usd, deps, history, created, updated, extra)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16::jsonb)
           ON CONFLICT(org_id, id) DO UPDATE SET
             project=EXCLUDED.project, title=EXCLUDED.title, status=EXCLUDED.status, assignee=EXCLUDED.assignee,
             source=EXCLUDED.source, difficulty=EXCLUDED.difficulty, model=EXCLUDED.model, phase=EXCLUDED.phase,
             cost_usd=EXCLUDED.cost_usd, deps=EXCLUDED.deps, history=EXCLUDED.history, created=EXCLUDED.created, updated=EXCLUDED.updated, extra=EXCLUDED.extra`,
          [
            Number(t.id), orgId, t.project || "", t.title || "", t.status || "todo",
            t.assignee || "", t.source || "", t.difficulty || "", t.model || "", t.phase || "",
            typeof t.costUsd === "number" ? t.costUsd : null,
            JSON.stringify(Array.isArray(t.deps) ? t.deps : []),
            JSON.stringify(Array.isArray(t.history) ? t.history : []),
            ms(t.ts || t.created, 0), ms(t.updated || t.ts, 0), JSON.stringify(taskExtra(t)),
          ],
        );
      }
      if (tasks.deletes.length) await c.query("DELETE FROM tasks WHERE org_id=$1 AND id = ANY($2::bigint[])", [orgId, tasks.deletes]);
      const appended = await upsertRows(c,
          `INSERT INTO events(id, org_id, ts, type, project, by_session, task_id, payload)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
           ON CONFLICT (id) DO NOTHING RETURNING id`,
          events.added.map(stripNulDeep).map(e =>
            [Number(e.id), orgId, ms(e.ts), e.type || "", e.project || "", e.by || "", e.taskId ?? null, JSON.stringify(stripEventPayload(e))]),
          row => row[0]);
      for (const { rows, result } of appended) {
        // DO NOTHING protects a foreign row, but it also swallows a REAL append when the id collides.
        // That is what hid the dead log for 18 days: every event was dropped and nothing said a word.
        // A conflict here is never routine, so say so.
        if (result.rowCount === rows.length) continue;
        const stored = new Set((result.rows || []).map(row => Number(row.id)));
        for (const row of rows) if (!stored.has(row[0])) this.onDroppedEvent?.({ id: row[0], type: row[3], orgId });
      }
      for (const raw of events.updated) {
        const e = stripNulDeep(raw);
        await c.query(
          `UPDATE events SET ts=$3, type=$4, project=$5, by_session=$6, task_id=$7, payload=$8::jsonb WHERE id=$1 AND org_id=$2`,
          [Number(e.id), orgId, ms(e.ts), e.type || "", e.project || "", e.by || "", e.taskId ?? null, JSON.stringify(stripEventPayload(e))],
        );
      }
      if (events.deletes.length) await c.query("DELETE FROM events WHERE org_id=$1 AND id = ANY($2::bigint[])", [orgId, events.deletes]);
      await upsertRows(c,
          `INSERT INTO messages(id, org_id, ts, from_session, to_session, project, text, refs, re, wake, kind, options)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12::jsonb)
           ON CONFLICT (org_id, id) DO UPDATE SET ts=EXCLUDED.ts, from_session=EXCLUDED.from_session, to_session=EXCLUDED.to_session,
             project=EXCLUDED.project, text=EXCLUDED.text, refs=EXCLUDED.refs, re=EXCLUDED.re, wake=EXCLUDED.wake, kind=EXCLUDED.kind, options=EXCLUDED.options`,
          messages.upserts.map(stripNulDeep).map(m => [Number(m.id), orgId, ms(m.ts), m.from || "anon", m.to || "all", m.project || "", String(m.text ?? ""), JSON.stringify(Array.isArray(m.refs) ? m.refs : []), Number(m.re) > 0 ? Number(m.re) : null, ...msgAckCols(m), JSON.stringify(m.options ?? null)]),
          row => row[0]);
      if (messages.deletes.length) await c.query("DELETE FROM messages WHERE org_id=$1 AND id = ANY($2::bigint[])", [orgId, messages.deletes]);
      await upsertRows(c,
          `INSERT INTO peers(session, org_id, pubkey, project, status, hook_version, last_seen, online, delivered_up_to, kind, machine, llm, model, account_identity, adapter_version, unmerged)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16::jsonb)
           ON CONFLICT(org_id, session) DO UPDATE SET pubkey=EXCLUDED.pubkey, project=EXCLUDED.project, status=EXCLUDED.status,
             hook_version=EXCLUDED.hook_version, last_seen=EXCLUDED.last_seen, online=EXCLUDED.online, delivered_up_to=GREATEST(peers.delivered_up_to, EXCLUDED.delivered_up_to),
             -- #6170: THIS is the path a running hub actually persists through — saveDelta on the
             -- persist tick, not touchPeer or saveSnapshot. Adding the column to the other two and
             -- not this one is why the first live restart still came back with empty kinds.
             kind=COALESCE(NULLIF(EXCLUDED.kind,''), peers.kind),
             machine=COALESCE(NULLIF(EXCLUDED.machine,''), peers.machine),
             llm=COALESCE(NULLIF(EXCLUDED.llm,''), peers.llm),
             model=COALESCE(NULLIF(EXCLUDED.model,''), peers.model),
             account_identity=COALESCE(EXCLUDED.account_identity, peers.account_identity),
             adapter_version=COALESCE(NULLIF(EXCLUDED.adapter_version,''), peers.adapter_version),
             unmerged=COALESCE(EXCLUDED.unmerged, peers.unmerged)`,
          peers.upserts.map(stripNulDeep).map(p => [p.session, orgId, p.pubkey || "", p.project || "", p.status || "", p.hookVersion || "", Number(p.lastSeen || 0), p._on === true || p.online === true, Number(p.deliveredUpTo || 0), p.kind || "", p.machine || "", p.llm || "", p.model || "", p.accountIdentity ? JSON.stringify(p.accountIdentity) : null, p.adapterVersion || null, p.unmerged ? JSON.stringify(p.unmerged) : null]),
          row => row[0]);
      if (peers.deletes.length) await c.query("DELETE FROM peers WHERE org_id=$1 AND session = ANY($2::text[])", [orgId, peers.deletes]);
      for (const raw of devices.upserts) {
        const d = stripNulDeep(raw);
        await c.query(
          `INSERT INTO devices(org_id, pubkey, apns_token, env, bundle_id, name, created, last_ok, muted_projects, preview_mode)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)
           ON CONFLICT(org_id, apns_token) DO UPDATE SET pubkey=EXCLUDED.pubkey, env=EXCLUDED.env,
             bundle_id=EXCLUDED.bundle_id, name=EXCLUDED.name, created=EXCLUDED.created,
             last_ok=EXCLUDED.last_ok, muted_projects=EXCLUDED.muted_projects, preview_mode=EXCLUDED.preview_mode`,
          [orgId, d.pubkey, d.apns_token, d.env, d.bundle_id, d.name || "", ms(d.created, 0), Number(d.last_ok || 0), JSON.stringify(d.muted_projects || []), d.preview_mode || "project"],
        );
      }
      if (devices.deletes.length) await c.query("DELETE FROM devices WHERE org_id=$1 AND apns_token = ANY($2::text[])", [orgId, devices.deletes]);
      for (const raw of identities.upserts) {
        const id = stripNulDeep(raw);
        await c.query(
          `INSERT INTO identities(pubkey, org_id, name, kind, scopes, enrolled_by, created_at, revoked_at)
           VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8)
           ON CONFLICT(pubkey) DO UPDATE SET
             org_id=EXCLUDED.org_id, name=EXCLUDED.name, kind=EXCLUDED.kind, scopes=EXCLUDED.scopes,
             enrolled_by=EXCLUDED.enrolled_by, revoked_at=EXCLUDED.revoked_at`,
          [
            id.pubkey, orgId, id.name || id.pubkey, id.kind || "agent",
            JSON.stringify(id.scopes || {}), id.enrolledBy || id.enrolled_by || "",
            ms(id.createdAt || id.created_at), id.revokedAt || id.revoked_at || null,
          ],
        );
      }
      await saveSendIds(c, orgId, sendIds);
      const lastEvent = events.added.length
        ? ", setval(pg_get_serial_sequence('events','id'), GREATEST((SELECT COALESCE(MAX(id),0) FROM events), 1), true)" : "";
      tx = (await c.query(`SELECT pg_notify($1, $2)${lastEvent}, txid_current()::text AS tx`, [CHANGE_CHANNEL, JSON.stringify({ src, orgId })])).rows[0]?.tx;
      await c.query("COMMIT");
    } catch (e) {
      lost = e;
      await c.rollback();
    } finally {
      c.release();
    }
    if (lost && tx) this.onOpenCommit?.(lost);
    if (lost && !(tx && await this.committed(tx))) throw lost;
    return changed;
  }

  // A connection that breaks at COMMIT leaves open whether the change is in. The caller undoes what failed, so it may
  // not hear "failed" about something Postgres kept. No next save starts before this is known.
  async committed(tx) {
    for (let told = false; !this._closed; told = true) {
      try {
        const { rows } = await askOnce(this.pool, ANSWER_MS, "SELECT txid_status($1::bigint) AS status", [tx]);
        if (rows[0]?.status !== "in progress") return rows[0]?.status === "committed";
      } catch (error) {
        if (!told) process.stderr.write(`[trantor] the connection broke at COMMIT, asking Postgres whether it was saved: ${error.message}\n`);
      }
      await delay(500);
    }
    return false;
  }

  // LISTEN on the change channel with a dedicated connection. `handler` receives the parsed
  // NOTIFY payload ({src, orgId}). Reconnects with backoff if the connection drops — a hub that
  // silently stops listening is a hub that silently goes stale again.
  async subscribeChanges(handler) {
    await keepConnected(async (lost, first) => {
      const c = await this.pool.connect();
      const onDrop = () => {
        if (this._listenClient !== c) return;
        this._listenClient = null;
        try { c.release(true); } catch {}
        lost();
      };
      this._listenClient = c;
      c.once("error", onDrop);
      c.once("end", onDrop);
      c.on("notification", (n) => {
        let payload = {};
        try { payload = JSON.parse(n.payload || "{}"); } catch {}
        try { handler(payload); } catch {}
      });
      try { await c.query(`LISTEN ${CHANGE_CHANNEL}`); } catch (error) { onDrop(); throw error; }
      // Whatever others wrote while nobody listened.
      if (!first) handler({ src: "reconnected" });
    }, { closed: () => this._closed });
  }

  // For writers that mutate the store outside saveDelta (the importer, admin scripts).
  async notifyChanges(src = "") {
    await this.pool.query("SELECT pg_notify($1, $2)", [CHANGE_CHANNEL, JSON.stringify({ src })]);
  }

  async loadSnapshot(orgId) {
    const read = (sql, values) => askOnce(this.pool, this.loadMs, sql, values);
    const [tasks, peersRows, eventsRows, messagesRows, identitiesRows, devicesRows, kvRows, eventMaxRow, sendIdRows] = await Promise.all([
      read("SELECT * FROM tasks WHERE org_id=$1 ORDER BY id ASC", [orgId]),
      read("SELECT * FROM peers WHERE org_id=$1 ORDER BY session ASC", [orgId]),
      read("SELECT * FROM events WHERE org_id=$1 ORDER BY id ASC", [orgId]),
      read("SELECT * FROM messages WHERE org_id=$1 ORDER BY id ASC", [orgId]),
      read("SELECT * FROM identities WHERE org_id=$1 ORDER BY created_at ASC", [orgId]),
      read("SELECT * FROM devices WHERE org_id=$1 ORDER BY created ASC", [orgId]),
      read("SELECT key, value FROM kv WHERE org_id=$1", [orgId]),
      // The authoritative high-water mark for event ids. Deriving it from the loaded array is what
      // broke: a clobbered tail reported a lower id than the table actually held. Ask the table.
      // Deliberately NOT scoped to org: the events primary key is (id) alone, so the id space is
      // global and a per-org max would still collide across orgs.
      read("SELECT COALESCE(MAX(id),0) AS max_id FROM events"),
      // A read-only start may come before the step that adds this table.
      read("SELECT * FROM send_ids WHERE org_id=$1 ORDER BY ts ASC, message_id ASC", [orgId]).catch(error => {
        if (this.waitingSteps.length && error.code === "42P01") return { rows: [] };
        throw error;
      }),
    ]);
    const kv = Object.fromEntries(kvRows.rows.map(r => [r.key, r.value]));
    const peers = {};
    for (const row of peersRows.rows) {
      const p = peerFromRow(row);
      peers[p.session] = { ...p, _on: p.online };
      delete peers[p.session].session;
      delete peers[p.session].online;
    }
    const identities = {};
    for (const row of identitiesRows.rows) {
      const id = identityFromRow(row);
      identities[id.pubkey] = id;
    }
    const meta = kv.meta && typeof kv.meta === "object" ? kv.meta : {};
    const verifyGates = Array.isArray(kv.verifyGates) ? kv.verifyGates : [];
    const proposals = Array.isArray(kv.proposals) ? kv.proposals : [];
    return {
      stateVersion: Number(meta.stateVersion || 0),
      stateReadableFrom: meta.stateReadableFrom,
      messages: messagesRows.rows.map(msgFromRow),
      peers,
      seq: Number(kv.seq || Math.max(0, ...messagesRows.rows.map(r => Number(r.id)))) || 0,
      tasks: tasks.rows.map(taskFromRow),
      taskSeq: Number(meta.taskSeq || Math.max(0, ...tasks.rows.map(r => Number(r.id)))) || 0,
      projectMeta: kv.projectMeta && typeof kv.projectMeta === "object" ? kv.projectMeta : {},
      lessons: Array.isArray(kv.lessons) ? kv.lessons : [],
      events: eventsRows.rows.map(eventFromRow),
      cardEventsBackfilled: !!meta.cardEventsBackfilled,
      aliases: kv.aliases && typeof kv.aliases === "object" ? kv.aliases : {},
      phaseMeta: kv.phaseMeta && typeof kv.phaseMeta === "object" ? kv.phaseMeta : {},
      verifyGates,
      verifyGateSeq: Number(meta.verifyGateSeq || Math.max(0, ...verifyGates.map(g => Number(g.id)))) || 0,
      proposals,
      requests: Array.isArray(kv.requests) ? kv.requests : [],
      requestSeq: Number(meta.requestSeq || 0),
      proposalSeq: Number(meta.proposalSeq || Math.max(0, ...proposals.map(p => Number(p.id)))) || 0,
      balances: kv.balances && typeof kv.balances === "object" ? kv.balances : { ts: 0, by: "", entries: [] },
      subagentCostReset: !!kv.subagentCostReset,
      handoffLog: Array.isArray(kv.handoffLog) ? kv.handoffLog : [],
      identities,
      liveSettings: kv.liveSettings || { enabled: true, keepDays: 30, phone: true },
      liveItems: Array.isArray(kv.liveItems) ? kv.liveItems : [],
      liveUploads: Array.isArray(kv.liveUploads) ? kv.liveUploads : [],
      liveBuilds: Array.isArray(kv.liveBuilds) ? kv.liveBuilds : [],
      liveReaders: kv.liveReaders && typeof kv.liveReaders === "object" ? kv.liveReaders : {},
      liveActivities: Array.isArray(kv.liveActivities) ? kv.liveActivities : [],
      notificationRefs: Array.isArray(kv.notificationRefs) ? kv.notificationRefs : [],
      sessionPrompts: Array.isArray(kv.sessionPrompts) ? kv.sessionPrompts : [],
      chatHosts: meta.chatHosts || {},
      sessionPromptSeq: Number(meta.sessionPromptSeq || 0) || 0,
      devices: devicesRows.rows.map(deviceFromRow),
      inviteTokens: meta.inviteTokens && typeof meta.inviteTokens === "object" ? meta.inviteTokens : {},
      instances: meta.instances && typeof meta.instances === "object" ? meta.instances : {},
      balancesByMachine: meta.balancesByMachine && typeof meta.balancesByMachine === "object" ? meta.balancesByMachine : {},
      rentProviders: meta.rentProviders && typeof meta.rentProviders === "object" ? meta.rentProviders : {},
      focus: kv.focus && typeof kv.focus === "object" ? kv.focus : {},
      overseerState: meta.overseerState || {},
      orgPolicy: kv.orgPolicy && typeof kv.orgPolicy === "object" ? kv.orgPolicy : {},
      contractReap: kv.contractReap && typeof kv.contractReap === "object" ? kv.contractReap : {},
      // #19113: the keeper state round-trips through the kv projection like every other field;
      // hub.mjs re-validates it at boot (restoreKeeperMode/Drains/Reservations).
      keeperMode: kv.keeperMode === "advise" || kv.keeperMode === "on" ? kv.keeperMode : "off",
      keeperDrains: kv.keeperDrains && typeof kv.keeperDrains === "object" ? kv.keeperDrains : {},
      keeperReservations: Array.isArray(kv.keeperReservations) ? kv.keeperReservations : [],
      captureIntake: normalizeIntake(kv.captureIntake),
      capturePeople: Array.isArray(kv.capturePeople) ? kv.capturePeople : [],
      sendIds: sendIdRows.rows.map(sendIdFromRow),
      eventSeq: Math.max(Number(eventMaxRow?.rows?.[0]?.max_id || 0), Number(meta.eventSeq || 0)),
    };
  }
}

export function createPgStore(options = {}) {
  return new PgStore(options);
}

export default createPgStore;

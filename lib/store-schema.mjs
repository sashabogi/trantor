// The Postgres schema as numbered steps, recorded in schema_meta.
import { latestVersion, pendingSteps } from "./store-steps.mjs";

const CORE_TABLES = `
CREATE TABLE IF NOT EXISTS orgs (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  owner_pubkey TEXT NOT NULL,
  created_at   BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_members (
  org_id  TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  pubkey  TEXT NOT NULL,
  role    TEXT NOT NULL CHECK (role IN ('owner','admin','member')),
  added_at BIGINT NOT NULL,
  PRIMARY KEY (org_id, pubkey)
);

CREATE TABLE IF NOT EXISTS identities (
  pubkey      TEXT PRIMARY KEY,
  org_id      TEXT REFERENCES orgs(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('human','agent','tool')),
  scopes      JSONB NOT NULL DEFAULT '{}'::jsonb,   -- { "<project>": "owner"|"write"|"read" }
  enrolled_by TEXT,
  created_at  BIGINT NOT NULL,
  revoked_at  BIGINT                                 -- set, never deleted: revocation is audit
);

-- THE LOG. Append-only, never updated, never deleted except by retention. Everything else derives.
CREATE TABLE IF NOT EXISTS events (
  id         BIGSERIAL PRIMARY KEY,
  org_id     TEXT NOT NULL,
  ts         BIGINT NOT NULL,
  type       TEXT NOT NULL,          -- 'created'|'moved'|… (legacy card types) or dotted: 'message', 'presence.online', 'file.claim'
  project    TEXT,
  by_session TEXT,
  task_id    BIGINT,                 -- card events ONLY (see invariant 2 below)
  payload    JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS events_org_ts   ON events (org_id, ts DESC);
CREATE INDEX IF NOT EXISTS events_org_proj ON events (org_id, project, ts DESC);
CREATE INDEX IF NOT EXISTS events_task     ON events (org_id, task_id) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS events_type     ON events (org_id, type, ts DESC);

-- PROJECTIONS. Rebuildable from events; never the source of truth for history.
CREATE TABLE IF NOT EXISTS tasks (
  id         BIGINT NOT NULL,
  org_id     TEXT NOT NULL,
  project    TEXT,
  title      TEXT NOT NULL,
  status     TEXT NOT NULL,
  assignee   TEXT,
  source     TEXT,
  difficulty TEXT,
  model      TEXT,
  phase      TEXT,
  cost_usd   DOUBLE PRECISION,
  deps       JSONB DEFAULT '[]'::jsonb,
  history    JSONB DEFAULT '[]'::jsonb,
  created    BIGINT,
  updated    BIGINT,
  extra      JSONB DEFAULT '{}'::jsonb,   -- every card field WITHOUT a column (costKind, tokens,
                                          -- count, _aid, parent, …). Without this the store
                                          -- silently DROPPED them — /economics had no costKind on
                                          -- the remote hub and the whole cost header came up empty.
  PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS tasks_org_proj ON tasks (org_id, project, status);

CREATE TABLE IF NOT EXISTS messages (
  id       BIGINT NOT NULL,
  org_id   TEXT NOT NULL,
  ts       BIGINT NOT NULL,
  from_session TEXT NOT NULL,
  to_session   TEXT NOT NULL,
  project  TEXT,
  text     TEXT NOT NULL,
  refs     JSONB DEFAULT '[]'::jsonb,
  re       BIGINT,                        -- the message id this one ANSWERS (a contract outcome).
                                          -- Without it /contracts cannot close the right contract
                                          -- after a restart and silently falls back to guessing
                                          -- oldest-open-first.
  wake     BOOLEAN,                       -- false = the SENDER declared this context, not a
                                          -- contract (#7079). NULL is "not said", which reads as
                                          -- a normal contract: an old row must never turn into
                                          -- an ack because the column arrived after it did.
  kind     TEXT,                          -- receipt / status / "": a report owes nothing back.
  PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS messages_org_to ON messages (org_id, to_session, id DESC);

CREATE TABLE IF NOT EXISTS peers (
  session         TEXT NOT NULL,
  org_id          TEXT NOT NULL,
  pubkey          TEXT,
  project         TEXT,
  status          TEXT,
  hook_version    TEXT,
  last_seen       BIGINT,
  online          BOOLEAN DEFAULT FALSE,
  delivered_up_to BIGINT DEFAULT 0,
  kind            TEXT,                  -- #6170: WHAT this session is — 'agent' (crew seat),
                                         -- 'orch', 'genesis', 'tool'. The overseer's crew
                                         -- exemption reads it (#6075/#6148), so when a restart
                                         -- forgot it the hub warned about its own crew.
  machine         TEXT,
  llm             TEXT,
  model           TEXT,
  account_identity JSONB,
  adapter_version TEXT,
  PRIMARY KEY (org_id, session)
);

-- DELIBERATELY no CHECK on peers.kind, unlike identities.kind above. The hub accepts whatever a
-- client stamps (hub.mjs /register takes any string up to 40 chars) and the vocabulary grows with
-- the product — 'genesis' arrived in #6068, 'orch' in #6075. #6169 is the cost of getting this
-- wrong in the other direction: a CHECK narrower than the values in flight poisoned every persist
-- delta for 13 minutes. A column that stores what it is given cannot fail that way.

-- State projections without dedicated columns ride in kv so they survive restart.
CREATE TABLE IF NOT EXISTS kv (
  org_id TEXT NOT NULL,
  key    TEXT NOT NULL,        -- 'verifyGates'|'balances'|'handoffLog'|'aliases'|'phaseMeta'|'focus'|'projectMeta'|'lessons'|'orgPolicy'|'meta'|'contractReap'
  value  JSONB NOT NULL,
  PRIMARY KEY (org_id, key)
);
`;

const DEVICES_TABLE = `
CREATE TABLE IF NOT EXISTS devices (
  org_id         TEXT NOT NULL,
  pubkey         TEXT NOT NULL,
  apns_token     TEXT NOT NULL,
  env            TEXT NOT NULL CHECK (env IN ('sandbox','production')),
  bundle_id      TEXT NOT NULL,
  name           TEXT NOT NULL DEFAULT '',
  created        BIGINT NOT NULL,
  last_ok        BIGINT NOT NULL DEFAULT 0,
  preview_mode TEXT NOT NULL DEFAULT 'project' CHECK (preview_mode IN ('project','private')),
  muted_projects JSONB NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (org_id, apns_token)
);
`;

const TURNS_TABLE = `
CREATE TABLE IF NOT EXISTS turns (
  org_id      TEXT NOT NULL,
  id          TEXT NOT NULL,
  ts          BIGINT NOT NULL,
  project     TEXT NOT NULL,
  agent       TEXT NOT NULL,
  persona     TEXT NOT NULL,
  machine     TEXT NOT NULL,
  outcome     TEXT NOT NULL,
  model       TEXT NOT NULL,
  duration_ms BIGINT,
  tokens      BIGINT,
  card        BIGINT,
  row         JSONB NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE INDEX IF NOT EXISTS turns_org_ts ON turns (org_id, ts DESC);
CREATE INDEX IF NOT EXISTS turns_org_project_agent ON turns (org_id, project, agent, ts DESC);
`;

const SCHEMA_META = `
CREATE TABLE IF NOT EXISTS schema_meta (version INT PRIMARY KEY, applied_at BIGINT NOT NULL);
ALTER TABLE schema_meta ADD COLUMN IF NOT EXISTS readable_from INT;
`;

// Version 1 was recorded for every shape released before this list existed, so a database at 1 may
// lack any table or column. Steps 2 to 7 therefore look before they add.
export const SCHEMA_STEPS = Object.freeze([
  { version: 1, readableFrom: 1, name: "core tables", sql: CORE_TABLES },
  { version: 2, readableFrom: 1, name: "tables added while the version stayed at 1", sql: CORE_TABLES + DEVICES_TABLE + TURNS_TABLE },
  // #6068: the first identity enrols as 'tool'; the narrower check failed every save for 13 minutes.
  { version: 3, readableFrom: 1, name: "tool identities", sql: `
ALTER TABLE identities DROP CONSTRAINT IF EXISTS identities_kind_check;
ALTER TABLE identities ADD CONSTRAINT identities_kind_check CHECK (kind IN ('human','agent','tool'));
` },
  { version: 4, readableFrom: 1, name: "device preview mode", sql: `
ALTER TABLE devices ADD COLUMN IF NOT EXISTS preview_mode TEXT NOT NULL DEFAULT 'project';
` },
  { version: 5, readableFrom: 1, name: "card fields without a column", sql: `
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS extra JSONB DEFAULT '{}'::jsonb;
` },
  // #7140: without wake and kind every restart reloaded each outstanding ack as a blocking contract.
  { version: 6, readableFrom: 1, name: "message replies, acks and options", sql: `
ALTER TABLE messages ADD COLUMN IF NOT EXISTS re BIGINT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS wake BOOLEAN;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS kind TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS options JSONB;
` },
  { version: 7, readableFrom: 1, name: "what each peer is and runs on", sql: `
ALTER TABLE peers ADD COLUMN IF NOT EXISTS kind TEXT;
ALTER TABLE peers ADD COLUMN IF NOT EXISTS machine TEXT;
ALTER TABLE peers ADD COLUMN IF NOT EXISTS llm TEXT;
ALTER TABLE peers ADD COLUMN IF NOT EXISTS model TEXT;
ALTER TABLE peers ADD COLUMN IF NOT EXISTS account_identity JSONB;
ALTER TABLE peers ADD COLUMN IF NOT EXISTS adapter_version TEXT;
` },
  { version: 8, readableFrom: 7, name: "finished commits waiting on main", sql: `
ALTER TABLE peers ADD COLUMN IF NOT EXISTS unmerged JSONB;
` },
  { version: 9, readableFrom: 7, name: "request ids of sent messages", sql: `
CREATE TABLE IF NOT EXISTS send_ids (
  org_id       TEXT NOT NULL,
  from_session TEXT NOT NULL,
  key          TEXT NOT NULL,
  sum          TEXT NOT NULL,
  message_id   BIGINT NOT NULL,
  ts           BIGINT NOT NULL,
  PRIMARY KEY (org_id, from_session, key)
);
` },
  { version: 10, readableFrom: 7, name: "project pictures outside hot snapshots", sql: `
CREATE TABLE IF NOT EXISTS project_logos (
  org_id TEXT NOT NULL,
  project TEXT NOT NULL,
  value JSONB NOT NULL,
  PRIMARY KEY (org_id, project)
);
` },
]);

export const SCHEMA_VERSION = latestVersion(SCHEMA_STEPS);
export const SCHEMA_SQL = [...SCHEMA_STEPS.map(step => step.sql), SCHEMA_META].join("\n");

// Reads only, so the smoke check can ask too. Releases before the steps recorded no readable_from.
export async function pendingSchemaSteps(client, steps = SCHEMA_STEPS) {
  const table = await client.query("SELECT to_regclass('schema_meta') AS name");
  const row = table.rows[0]?.name && (await client.query(
    "SELECT version, to_jsonb(m)->'readable_from' AS readable_from FROM schema_meta m ORDER BY version DESC LIMIT 1")).rows[0];
  return pendingSteps(steps, { version: Number(row?.version ?? 0), readableFrom: row?.readable_from ?? undefined }, "The database");
}

// The caller owns the transaction, so a failed step leaves neither its work nor its record behind.
export async function migrateSchema(client, { steps = SCHEMA_STEPS, now = Date.now } = {}) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('trantor-schema',0))");
  const pending = await pendingSchemaSteps(client, steps);
  if (pending.length) await client.query(SCHEMA_META);
  for (const { version, name, sql, readableFrom } of pending) {
    try {
      await client.query(sql);
    } catch (error) {
      throw Object.assign(new Error(`database step ${version} (${name}) failed: ${error.message}`, { cause: error }), { code: error.code });
    }
    await client.query("INSERT INTO schema_meta(version, applied_at, readable_from) VALUES($1,$2,$3)", [version, now(), readableFrom]);
  }
  return pending.map(step => step.version);
}

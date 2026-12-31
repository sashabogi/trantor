// trantor — the STORE CONTRACT for Phase 1, frozen: the EVENT LOG is the table, board state is a
// PROJECTION of it, and every field below must round-trip.

export const IDENTITY_KINDS = Object.freeze(["human", "agent", "tool"]);

// Every scoped row carries org_id.
export { SCHEMA_SQL, SCHEMA_VERSION } from "./store-schema.mjs";

// Keys that MUST round-trip through kv. `proposals`: a denied proposal is a memory the hub refuses
// re-proposals against. `contractReap`: forgetting it re-announces the whole ghost backlog.
export const KV_KEYS = ["liveSettings", "liveItems", "liveUploads", "liveBuilds", "liveReaders", "liveActivities", "notificationRefs", "sessionPrompts", "verifyGates", "balances", "handoffLog", "aliases", "phaseMeta", "focus",
                        "projectMeta", "lessons", "orgPolicy", "meta", "subagentCostReset", "seq",
                        "proposals", "requests", "contractReap", "captureIntake", "capturePeople",
                        // #19113: the machine keeper's mode, drains and live reservations must
                        // survive a restart on Postgres, like they do on a file hub.
                        "keeperMode", "keeperDrains", "keeperReservations"];

// INVARIANTS carried forward from 0.17.54: legacy flat card
// events, `refs[]` on messages, derived threads, monotonic delivery ledger, time-based retention.

// ---------------------------------------------------------------------------------------------
// STORE SURFACE — what hub.mjs may call. Implementations: pg (remote) and json (local, existing).
// Async everywhere, so the local JSON path and the Postgres path are interchangeable.
// ---------------------------------------------------------------------------------------------
export const STORE_API = Object.freeze({
  init:            "() -> Promise<void>            // create schema if absent, apply migrations",
  close:           "() -> Promise<void>",
  transaction:     "(fn, {isolation='serializable'}?) -> Promise<any> // PG only; three attempts for 40001/40P01; database-only callback",
  createDispatcherStore: "() -> DispatcherStore // PG only; bound transactional admission store",

  appendEvent:     "(orgId, evt) -> Promise<number>   // returns event id; evt: {type,project,by,taskId?,payload}",
  readEvents:      "(orgId, {project,type,by,taskId,since,limit}) -> Promise<{events,cursor,latest}>",
  pruneEvents:     "(orgId, olderThanMs) -> Promise<number>   // TIME-based; must not touch projections",

  upsertTask:      "(orgId, task) -> Promise<void>",
  readTasks:       "(orgId, {project,status}) -> Promise<Task[]>",

  appendMessage:   "(orgId, msg) -> Promise<number>",
  readInbox:       "(orgId, session, since, {peek}) -> Promise<{messages,cursor}>",
  markDelivered:   "(orgId, session, upTo) -> Promise<void>   // MONOTONIC",

  touchPeer:       "(orgId, session, patch) -> Promise<void>",
  readPeers:       "(orgId) -> Promise<Peer[]>",
  readPeer:        "(orgId, session) -> Promise<Peer|null>",

  getKV:           "(orgId, key) -> Promise<any>",
  setKV:           "(orgId, key, value) -> Promise<void>",

  upsertIdentity:  "(orgId, identity) -> Promise<void>",
  readIdentity:    "(pubkey) -> Promise<Identity|null>   // pubkey is globally unique, org comes back on it",

  createOrg:       "({id,name,ownerPubkey}) -> Promise<void>",
  addMember:       "(orgId, pubkey, role) -> Promise<void>",
  readOrgOf:       "(pubkey) -> Promise<{orgId,role}|null>",
});

// Single-tenant local hubs use this so nothing is special-cased on the read path.
export const DEFAULT_ORG = "local";

// Cross-writer change protocol: EVERY writer NOTIFYs this channel after a committed write with
// `{"src":"<writer-id>"}`; the hub LISTENs and reloads its projection on a foreign src.
export const CHANGE_CHANNEL = "trantor_changes";

export const DISPATCHER_INTEGRATION_SQL = `
CREATE TABLE IF NOT EXISTS dispatcher_authority_state (
  org_id TEXT PRIMARY KEY, revision BIGINT NOT NULL DEFAULT 0,
  policy_version TEXT, FOREIGN KEY(org_id,policy_version) REFERENCES dispatcher_policies(org_id,version)
);
CREATE TABLE IF NOT EXISTS dispatcher_evidence (
  org_id TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, revision BIGINT NOT NULL CHECK(revision>0),
  source TEXT NOT NULL, source_ref TEXT NOT NULL, observed_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL, registered_by TEXT NOT NULL, registered_at_ms BIGINT NOT NULL,
  hash TEXT NOT NULL, row JSONB NOT NULL, PRIMARY KEY(org_id,kind,id,revision),
  FOREIGN KEY(org_id,registered_by) REFERENCES identities(org_id,pubkey),
  CHECK(expires_at_ms>observed_at_ms)
);
CREATE TABLE IF NOT EXISTS dispatcher_collectors (
  org_id TEXT NOT NULL, pubkey TEXT NOT NULL, machine TEXT NOT NULL,
  registered_by TEXT NOT NULL, revoked_at_ms BIGINT,
  PRIMARY KEY(org_id,pubkey), FOREIGN KEY(org_id,pubkey) REFERENCES identities(org_id,pubkey)
);
CREATE TABLE IF NOT EXISTS dispatcher_cards (
  org_id TEXT NOT NULL, project TEXT NOT NULL, card BIGINT NOT NULL,
  revision BIGINT NOT NULL CHECK(revision>=0), status TEXT NOT NULL,
  ready_since_ms BIGINT, row JSONB NOT NULL,
  PRIMARY KEY(org_id,project,card)
);
CREATE TABLE IF NOT EXISTS dispatcher_board_revisions (
  org_id TEXT NOT NULL, project TEXT NOT NULL, card BIGINT NOT NULL,
  revision BIGINT NOT NULL, content_hash TEXT NOT NULL,
  PRIMARY KEY(org_id,project,card)
);
-- A transactional change token makes pre-lock board reads safe without scanning
-- timestamps or trusting a process-local task cache. Rollbacks roll this back too.
CREATE TABLE IF NOT EXISTS dispatcher_board_changes (
  org_id TEXT PRIMARY KEY, revision BIGINT NOT NULL
);
CREATE OR REPLACE FUNCTION dispatcher_board_changed() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'tasks' THEN
      -- Notes, beats and unrelated extra fields cannot change the projection.
      IF ROW(OLD.org_id,OLD.id,OLD.project,OLD.status,OLD.difficulty,OLD.created,OLD.deps,
        jsonb_array_length(COALESCE(NULLIF(OLD.history,'null'::jsonb),'[]'::jsonb)),
        jsonb_path_query_array(OLD.history,'$[*] ? (@.to == "done")')->-1->'ts',
        OLD.extra->'drill',OLD.extra->'kind',OLD.extra->'subsystem',OLD.extra->'revision')
        IS NOT DISTINCT FROM
        ROW(NEW.org_id,NEW.id,NEW.project,NEW.status,NEW.difficulty,NEW.created,NEW.deps,
        jsonb_array_length(COALESCE(NULLIF(NEW.history,'null'::jsonb),'[]'::jsonb)),
        jsonb_path_query_array(NEW.history,'$[*] ? (@.to == "done")')->-1->'ts',
        NEW.extra->'drill',NEW.extra->'kind',NEW.extra->'subsystem',NEW.extra->'revision') THEN RETURN NULL; END IF;
    ELSIF TG_TABLE_NAME = 'dispatcher_cards' THEN
      IF ROW(OLD.org_id,OLD.project,OLD.card,OLD.row) IS NOT DISTINCT FROM
        ROW(NEW.org_id,NEW.project,NEW.card,NEW.row) THEN RETURN NULL; END IF;
    ELSIF NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL;
    END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    INSERT INTO dispatcher_board_changes VALUES(OLD.org_id,1)
      ON CONFLICT(org_id) DO UPDATE SET revision=dispatcher_board_changes.revision+1;
  END IF;
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.org_id IS DISTINCT FROM OLD.org_id) THEN
    INSERT INTO dispatcher_board_changes VALUES(NEW.org_id,1)
      ON CONFLICT(org_id) DO UPDATE SET revision=dispatcher_board_changes.revision+1;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DO $$ DECLARE relation TEXT; BEGIN
  FOREACH relation IN ARRAY ARRAY['tasks','dispatcher_cards','dispatcher_board_revisions'] LOOP
    IF to_regclass(relation) IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_trigger
      WHERE tgrelid=to_regclass(relation) AND tgname='dispatcher_board_changed') THEN
      EXECUTE format('CREATE TRIGGER dispatcher_board_changed AFTER INSERT OR UPDATE OR DELETE ON %I
        FOR EACH ROW EXECUTE FUNCTION dispatcher_board_changed()', relation);
    END IF;
  END LOOP;
END $$;
CREATE TABLE IF NOT EXISTS dispatcher_integration_migrations (
  id TEXT PRIMARY KEY, completed_at_ms BIGINT NOT NULL
);
CREATE OR REPLACE FUNCTION dispatcher_card_fence() RETURNS trigger AS $$
DECLARE organization TEXT; card_id BIGINT;
BEGIN
  IF TG_OP='INSERT' THEN
    organization := NEW.org_id;
    card_id := NEW.id;
  ELSE
    organization := OLD.org_id;
    card_id := OLD.id;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('dispatcher:' || organization,0));
  IF TG_OP='INSERT' THEN RETURN NEW; END IF;
  IF current_setting('trantor.dispatcher_card_write',true) = 'on' THEN
    IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  IF EXISTS(SELECT 1 FROM dispatcher_cards WHERE org_id=organization AND card=card_id
    AND row->>'depsBasis' IS DISTINCT FROM 'board') THEN
    IF TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'managed card requires dispatcher transaction' USING ERRCODE='40001';
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$ LANGUAGE plpgsql;
DO $$ BEGIN
  IF to_regclass('tasks') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS dispatcher_card_fence ON tasks;
    CREATE TRIGGER dispatcher_card_fence BEFORE INSERT OR UPDATE OR DELETE ON tasks
      FOR EACH ROW EXECUTE FUNCTION dispatcher_card_fence();
  END IF;
END $$;
INSERT INTO dispatcher_integration_migrations VALUES('dispatcher-b6-v1',
  (extract(epoch from clock_timestamp())*1000)::bigint) ON CONFLICT(id) DO NOTHING;
`;

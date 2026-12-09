#!/usr/bin/env node
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createStoreRuntime } from "../../hub/store.mjs";
import { PgStore } from "../../lib/store-pg.mjs";
import { SCHEMA_SQL } from "../../lib/store-contract.mjs";
import { freePort, startTestHub } from "../lib/test-hub.mjs";

const session = "kimi-9:trantor";
const accountIdentity = { provider: "kimi", subject: `s-${"a".repeat(32)}`, reason: null };
const registration = {
  session, project: "trantor", status: "idle", persona: "kimi-9", agent: "kimi",
  kind: "agent", adapterVersion: "crew-v3", machine: "remotehost", llm: "kimi", model: "kimi-k2", accountIdentity,
};
const peer = {
  adapterVersion: "crew-v3", lastSeen: 7, project: "trantor", status: "idle", kind: "agent",
  machine: "remotehost", llm: "kimi", model: "kimi-k2", accountIdentity,
};
const baseState = (peers = {}) => ({
  messages: [], peers, seq: 0, tasks: [], taskSeq: 0, projectMeta: {}, lessons: [], events: [],
  aliases: {}, phaseMeta: {}, verifyGates: [], proposals: [], balances: {}, balancesByMachine: {},
  handoffLog: [], identities: {}, devices: [], inviteTokens: {}, focus: {}, orgPolicy: {},
  overseerState: {}, instances: {}, contractReap: {},
});
const mockPool = rows => {
  const log = [];
  const client = {
    query: async (sql, vals = []) => {
      log.push({ sql: String(sql), vals });
      const table = String(sql).match(/FROM (\w+)/)?.[1] || "";
      return { rows: rows?.[table] || [], rowCount: 0 };
    },
    release: () => {}, on: () => client, once: () => client,
  };
  return { log, pool: { query: client.query, connect: async () => client } };
};
const assertPeerProjection = (peerRow, withAccount = true) => {
  assert.equal(peerRow?.adapterVersion, "crew-v3");
  assert.equal(peerRow?.machine, "remotehost");
  assert.equal(peerRow?.llm, "kimi");
  assert.equal(peerRow?.model, "kimi-k2");
  if (withAccount) assert.deepEqual(peerRow?.accountIdentity, accountIdentity);
};

for (const column of ["machine", "llm", "model", "account_identity", "adapter_version"]) {
  assert.match(SCHEMA_SQL, new RegExp(`ALTER TABLE peers ADD COLUMN IF NOT EXISTS ${column}\\b`));
}

for (const method of ["touchPeer", "saveSnapshot", "saveDelta"]) {
  const { log, pool } = mockPool();
  const store = new PgStore({ pool });
  if (method === "touchPeer") await store.touchPeer("local", session, peer);
  else if (method === "saveSnapshot") await store.saveSnapshot("local", baseState({ [session]: peer }));
  else await store.saveDelta("local", baseState(), baseState({ [session]: { ...peer, session } }), { src: "test" });
  const insert = log.find(entry => entry.sql.includes("INSERT INTO peers"));
  assert.ok(insert, `${method} writes the peer`);
  assert.equal(insert.vals[14], "crew-v3", `${method} writes adapterVersion`);
  assert.equal(insert.vals[10], "remotehost", `${method} writes machine`);
  assert.equal(insert.vals[11], "kimi", `${method} writes llm`);
  assert.equal(insert.vals[12], "kimi-k2", `${method} writes model`);
  assert.deepEqual(JSON.parse(insert.vals[13]), accountIdentity, `${method} writes accountIdentity`);
  assert.match(insert.sql, /machine=COALESCE\(NULLIF\(EXCLUDED\.machine,''\), peers\.machine\)/);
  assert.match(insert.sql, /account_identity=COALESCE\(EXCLUDED\.account_identity, peers\.account_identity\)/);
}

{
  const rows = { peers: [{
    session, org_id: "local", project: "trantor", status: "idle", last_seen: 7,
    machine: "remotehost", llm: "kimi", model: "kimi-k2", account_identity: accountIdentity, adapter_version: "crew-v3",
  }] };
  const { pool } = mockPool(rows);
  const loaded = await new PgStore({ pool }).loadSnapshot("local");
  assertPeerProjection(loaded.peers[session]);
}

const output = fileURLToPath(new URL("../../.agent-bus-out/", import.meta.url));
mkdirSync(output, { recursive: true });
const dir = mkdtempSync(join(output, "trantor-peer-restart-"));
const port = await freePort();
let hub;
try {
  hub = await startTestHub({ dir, port });
  const response = await fetch(`${hub.base}/register`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(registration),
  });
  assert.equal(response.status, 200);
  await fetch(`${hub.base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session, project: 'trantor', adapterVersion: 'spoofed', hookVersion: '99.0.0' }) });
  await fetch(`${hub.base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: 'old:p', project: 'p', kind: 'agent', hookVersion: '0.18.159' }) });
  const data = join(dir, "bus.json");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (existsSync(data) && JSON.parse(readFileSync(data, "utf8")).peers?.[session]?.accountIdentity) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(existsSync(data), "the registration persisted before restart");
  await hub.stop();
  hub = null;

  hub = await startTestHub({ dir, port });
  const poll = await fetch(`${hub.base}/poll?session=${encodeURIComponent(session)}&since=0&wait=0`);
  assert.equal(poll.status, 200, "an idle heartbeat succeeds without re-registering");
  const { peers } = await (await fetch(`${hub.base}/peers?project=trantor`)).json();
  assertPeerProjection(peers.find(row => row.session === session), false);

  const runtime = await createStoreRuntime({ STORE_KIND: "json", PG_URL: "", ORG_ID: "local", DATA: data });
  assertPeerProjection(runtime.state.peers[session]);
  assert.equal(runtime.state.peers["old:p"].adapterVersion, null);
  console.log("PASS peer runner identity survives JSON and Postgres restart projections");
} finally {
  await hub?.stop();
  rmSync(dir, { recursive: true, force: true });
}

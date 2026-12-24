#!/usr/bin/env node
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decorateUnmerged } from "../../lib/unmerged.mjs";
import { routeUnmerged } from "../../hub/routes/unmerged.mjs";
import { loadOrCreate, signRequest } from "../../lib/identity.mjs";
import { PgStore } from "../../lib/store-pg.mjs";
import { SCHEMA_SQL } from "../../lib/store-contract.mjs";
import { eventually } from "../lib/waits.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const SHA = "a".repeat(40);
const identity = (name, kind = "agent") => ({ name, kind, scopes: [{ project: "trantor", role: "write" }] });
const commit = (sha = SHA, cards = [17952]) => ({
  sha, subject: `feat: finished work ${cards.map(id => `#${id}`).join(" ")}`, committedAt: 1,
  cards, wip: false, docsOnly: false, finished: true,
});
const report = (sha = SHA) => ({
  session: "codex-19:trantor", seat: "codex-19", project: "trantor", branch: "seat/codex-19",
  main: "origin/main", observedAt: 1000, commits: [commit(sha)],
});

function directFixture() {
  const alerts = [];
  const state = {
    peers: {
      "codex-19:trantor": { project: "trantor", kind: "agent" },
      "Mac:trantor": { project: "trantor", kind: "orch" },
    },
    tasks: [{ id: 17952, project: "trantor", status: "testing", log: [{ text: `verified at ${SHA}` }] }],
  };
  const ctx = {
    state, AUTH_MODE: "enforce", ONLINE_MS: 90_000, now: () => 4 * 60 * 60_000,
    body: async req => req.payload, canon: value => value,
    json: (res, code, payload) => { Object.assign(res, { code, payload }); return true; },
    scopeAllows: () => true, crossProjectGuard: () => ({ ok: true }), callerProject: auth => auth?.identity?.name?.split(":").pop(), markDirty: () => {},
    hubSend: (to, text, project) => { alerts.push({ to, text, project }); },
  };
  const call = async (auth, payload) => {
    const res = {};
    const handled = await routeUnmerged({ req: { method: "POST", payload }, res, P: "/unmerged", auth, ctx });
    assert.equal(handled, true);
    return res;
  };
  return { alerts, call, ctx, state };
}

test("only the seat writes its row; stale work alerts once and checks can turn green", async () => {
  const { remindUnmerged } = await import("../../hub/unmerged-reminder.mjs");
  const { alerts, call, ctx, state } = directFixture();
  assert.equal((await call({ identity: identity("other:trantor") }, report())).code, 403);
  assert.equal((await call({ identity: identity("operator", "human") }, report())).code, 403);
  assert.equal((await call({ identity: identity("codex-19:trantor") }, report())).code, 200);
  assert.equal(state.peers["codex-19:trantor"].unmerged.commits[0].sha, SHA);
  remindUnmerged(ctx);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].to, "Mac:trantor");
  assert.match(alerts[0].text, /codex-19/);
  assert.match(alerts[0].text, /17952/);

  await call({ identity: identity("codex-19:trantor") }, report());
  remindUnmerged(ctx);
  assert.equal(alerts.length, 1, "the same commits never alert twice");

  const failedSha = "b".repeat(40);
  state.tasks[0].status = "doing";
  state.tasks[0].log.push({ text: `checks failed at ${failedSha.slice(0, 7)} (round 1 of 3)` });
  assert.equal((await call({ identity: identity("codex-19:trantor") }, report(failedSha))).code, 200);
  remindUnmerged(ctx);
  assert.equal(alerts.length, 1, "a commit whose card check is failing does not alert");
  state.tasks[0].status = "testing";
  state.tasks[0].log.push({ text: `checks passed at ${failedSha.slice(0, 7)}` });
  remindUnmerged(ctx);
  assert.equal(alerts.length, 2, "the same commit alerts after its check turns green");

  assert.equal((await call({ identity: identity("codex-19:trantor") }, { ...report(), commits: [] })).code, 200);
  assert.deepEqual(state.peers["codex-19:trantor"].unmerged.commits, []);
});

test("the signed current orchestrator can report and clear another seat's row", async () => {
  const { call, state } = directFixture();
  const lead = { identity: identity("Mac:trantor"), pubkey: "signed-lead" };
  assert.equal((await call(lead, report())).code, 200);
  assert.equal(state.peers["codex-19:trantor"].unmerged.commits.length, 1);
  assert.equal((await call(lead, { ...report(), commits: [] })).code, 200);
  assert.deepEqual(state.peers["codex-19:trantor"].unmerged.commits, []);
  assert.equal((await call({ identity: identity("other:trantor"), pubkey: "not-the-lead" }, report())).code, 403);
});

test("cards name the seat for both subject references and verified-at notes", () => {
  const second = "c".repeat(40);
  const tasks = [
    { id: 17952, project: "trantor", log: [{ text: `verified at ${SHA}` }] },
    { id: 18000, project: "trantor", log: [] },
    { id: 18001, project: "trantor", log: [] },
  ];
  const peers = {
    "codex-19:trantor": { project: "trantor", unmerged: { commits: [
      { ...commit(SHA, []), wip: true, finished: false },
      { ...commit(second, [18000]), docsOnly: true },
    ] } },
  };
  const decorated = decorateUnmerged(tasks, peers);
  assert.equal(decorated[0].notOnMain, "not on main yet, on codex-19");
  assert.equal(decorated[0].unmerged[0].wip, true);
  assert.equal(decorated[1].notOnMain, "not on main yet, on codex-19");
  assert.equal(decorated[1].unmerged[0].docsOnly, true);
  assert.equal(decorated[2].notOnMain, undefined);
  assert.equal(tasks[0].notOnMain, undefined, "the projection does not mutate stored cards");
});

test("400 cards and 4000 commits read each card log at most once", () => {
  const tasks = Array.from({ length: 400 }, (_, id) => {
    let reads = 0;
    return { id: id + 1, project: "trantor", get log() { reads++; return [{ text: "verified at 0123456" }]; }, reads: () => reads };
  });
  const peers = {};
  let serial = 0;
  for (let seat = 0; seat < 20; seat++) {
    const commits = Array.from({ length: 200 }, () => {
      const sha = (++serial).toString(16).padStart(40, "0");
      return { ...commit(sha, [(serial % 400) + 1]), subject: `work ${serial}` };
    });
    peers[`seat-${seat}:trantor`] = { project: "trantor", unmerged: { seat: `seat-${seat}`, commits } };
  }
  const decorated = decorateUnmerged(tasks, peers);
  assert.equal(decorated.filter(task => task.notOnMain).length, 400);
  assert.equal(tasks.reduce((sum, task) => sum + task.reads(), 0), 400);
  assert(tasks.every(task => task.reads() <= 1));
});

test("the signed route persists its row and board labels clear after the merge", async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "trantor-unmerged-hub-"));
  let hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
  t.after(async () => { await hub.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const owner = loadOrCreate("operator", "human");
  const seat = loadOrCreate("codex-19:trantor", "agent");
  const other = loadOrCreate("other:trantor", "agent");

  const request = async (id, method, path, payload) => {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const headers = { "content-type": "application/json", ...signRequest(id, { method, path, body }) };
    const response = await fetch(hub.base + path, { method, headers, body });
    return { status: response.status, body: await response.json() };
  };
  for (const [id, kind, scopes] of [
    [owner, "human", [{ project: "*", role: "owner" }]],
    [seat, "agent", [{ project: "trantor", role: "write" }]],
    [other, "agent", [{ project: "trantor", role: "write" }]],
  ]) assert.equal((await request(id, "POST", "/enroll", { name: id.name, kind, scopes })).status, 200);
  assert.equal((await request(seat, "POST", "/register", { session: seat.name, project: "trantor", kind: "agent" })).status, 200);
  const created = await request(owner, "POST", "/task", {
    project: "trantor", title: "finished work", status: "testing", assignee: seat.name,
    drill: "see the unmerged marker", note: `verified at ${SHA}`, by: owner.name,
  });
  assert.equal(created.status, 200);
  const id = created.body.task.id;
  const wire = { ...report(), commits: [commit(SHA, [id])] };

  const unsigned = await fetch(hub.base + "/unmerged", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(wire),
  });
  assert.equal(unsigned.status, 401);
  assert.equal((await request(other, "POST", "/unmerged", wire)).status, 403);
  assert.equal((await request(seat, "POST", "/unmerged", wire)).status, 200);
  const cardPath = `/card?project=trantor&id=${id}`;
  await eventually(async () => (await request(owner, "GET", cardPath)).body.task?.notOnMain, "the board's unmerged marker");
  assert.equal((await request(owner, "GET", cardPath)).body.task.notOnMain, "not on main yet, on codex-19");
  await eventually(() => {
    const saved = JSON.parse(fs.readFileSync(join(dir, "bus.json"), "utf8"));
    return saved.peers?.[seat.name]?.unmerged?.commits?.[0]?.sha === SHA;
  }, "the unmerged row to reach durable storage");

  await hub.stop();
  hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
  await eventually(async () => (await request(owner, "GET", cardPath)).body.task?.notOnMain, "the persisted marker after restart");
  assert.equal((await request(owner, "GET", cardPath)).body.task.notOnMain, "not on main yet, on codex-19");

  assert.equal((await request(seat, "POST", "/unmerged", { ...wire, commits: [] })).status, 200);
  await eventually(async () => !(await request(owner, "GET", cardPath)).body.task?.notOnMain, "the merged marker to clear");
});

test("a hub tick alerts for a stopped seat after its fresh commit ages past three hours", async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "trantor-unmerged-tick-"));
  const hub = await startTestHub({ dir, ticks: true, env: { RELAY_AUTH: "off", RELAY_PEER_FORGET_MS: "1000" } });
  t.after(async () => { await hub.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const owner = loadOrCreate("tick-operator", "human");
  const seat = loadOrCreate("codex-19:trantor", "agent");
  const orch = loadOrCreate("Mac:trantor", "agent");
  const request = async (id, method, path, payload) => {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const headers = { "content-type": "application/json", ...signRequest(id, { method, path, body }) };
    const response = await fetch(hub.base + path, { method, headers, body });
    return { status: response.status, body: await response.json() };
  };
  for (const [id, kind, scopes] of [
    [owner, "human", [{ project: "*", role: "owner" }]],
    [seat, "agent", [{ project: "trantor", role: "write" }]],
    [orch, "agent", [{ project: "trantor", role: "write" }]],
  ]) assert.equal((await request(id, "POST", "/enroll", { name: id.name, kind, scopes })).status, 200);
  assert.equal((await request(seat, "POST", "/register", { session: seat.name, project: "trantor", kind: "agent" })).status, 200);
  assert.equal((await request(orch, "POST", "/register", { session: orch.name, project: "trantor", kind: "orch" })).status, 200);
  const created = await request(owner, "POST", "/task", {
    project: "trantor", title: "stopped seat work", status: "testing", assignee: seat.name,
    drill: "hear about the stopped seat", note: `verified at ${SHA}`, by: owner.name,
  });
  const card = created.body.task.id;
  const fresh = { ...report(), commits: [{ ...commit(SHA, [card]), committedAt: Date.now() }] };
  assert.equal((await request(seat, "POST", "/unmerged", fresh)).status, 200);
  await hub.tick("reapStaleCards");
  const inboxPath = `/inbox?session=${encodeURIComponent(orch.name)}&since=0&peek=1`;
  assert.equal((await request(orch, "GET", inboxPath)).body.messages.filter(m => /not on main yet/.test(m.text)).length, 0);

  assert.equal((await request(seat, "POST", "/unregister", { session: seat.name, project: "trantor", retiring: true })).status, 200);
  await hub.tick("reapStaleCards", { later: 4 * 60 * 60_000 });
  const inbox = (await request(orch, "GET", inboxPath)).body.messages.filter(m => /not on main yet/.test(m.text));
  assert.equal(inbox.length, 1, "the hub notices without another seat report");
  const board = await request(owner, "GET", `/card?project=trantor&id=${card}`);
  assert.equal(board.body.task.notOnMain, "not on main yet, on codex-19", "retirement preserves the work row");
  await hub.tick("reapStaleCards");
  assert.equal((await request(orch, "GET", inboxPath)).body.messages.filter(m => /not on main yet/.test(m.text)).length, 1);
  assert.equal((await request(orch, "POST", "/unmerged", { ...fresh, commits: [] })).status, 200);
  assert.equal((await request(owner, "GET", `/card?project=trantor&id=${card}`)).body.task.notOnMain, undefined);
  await hub.tick("prunePeers");
  assert.equal((await request(owner, "GET", `/peer?session=${encodeURIComponent(seat.name)}`)).status, 404, "an empty stopped row can be forgotten");
});

test("an own forgotten commit is named once per episode with its duration, never once per batch", async () => {
  const { remindUnmerged } = await import("../../hub/unmerged-reminder.mjs");
  const { alerts, call, ctx, state } = directFixture();
  let clock = 30 * 60 * 60_000;
  ctx.now = () => clock;

  const firstReport = { ...report(), commits: [{ ...commit(SHA), committedAt: clock - 5 * 60 * 60_000 }] };
  assert.equal((await call({ identity: identity("codex-19:trantor") }, firstReport)).code, 200);
  remindUnmerged(ctx);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /codex-19/);
  assert.match(alerts[0].text, /17952/);
  assert.match(alerts[0].text, /5h\b/, `the reminder names how long it has lasted: ${alerts[0].text}`);

  clock += 25 * 60 * 60_000;
  remindUnmerged(ctx);
  assert.equal(alerts.length, 1, "an unchanged own forgotten commit is named once and not repeated at 24 hours");

  const second = "d".repeat(40);
  const both = [{ ...commit(SHA), committedAt: clock - 30 * 60 * 60_000 }, { ...commit(second), committedAt: clock - 4 * 60 * 60_000 }];
  assert.equal((await call({ identity: identity("codex-19:trantor") }, { ...report(), commits: both })).code, 200);
  remindUnmerged(ctx);
  assert.equal(alerts.length, 2, "a second stale commit after 25 hours brings one new message");
  assert.match(alerts[1].text, new RegExp(SHA.slice(0, 7)));
  assert.match(alerts[1].text, new RegExp(second.slice(0, 7)));
  assert.match(alerts[1].text, /1d 6h/, `the whole list carries its duration: ${alerts[1].text}`);

  const extra = "f".repeat(40);
  both.push({ ...commit(extra), committedAt: clock - 3 * 60 * 60_000 });
  assert.equal((await call({ identity: identity("codex-19:trantor") }, { ...report(), commits: both })).code, 200);
  remindUnmerged(ctx);
  assert.equal(alerts.length, 2, "at most one message per seat in 24 hours even when another batch arrives");

  assert.equal((await call({ identity: identity("codex-19:trantor") }, { ...report(), commits: [] })).code, 200);
  assert.equal(remindUnmerged(ctx), true);
  assert.equal(state.peers["codex-19:trantor"].unmerged.episode, undefined, "the episode ends once commits are gone");

  const third = "e".repeat(40);
  const laterReport = { ...report(third), commits: [{ ...commit(third), committedAt: clock - 4 * 60 * 60_000 }] };
  assert.equal((await call({ identity: identity("codex-19:trantor") }, laterReport)).code, 200);
  remindUnmerged(ctx);
  assert.equal(alerts.length, 3, "a later episode after clearing alerts once again");
});

test("drill: on an isolated hub a seat branch with swarm/merge stays quiet and an own commit alerts once", async t => {
  const { execFileSync } = await import("node:child_process");
  const { scanSeatBranches } = await import("../../lib/unmerged.mjs");
  const dir = fs.mkdtempSync(join(tmpdir(), "trantor-unmerged-drill-"));
  const repo = fs.mkdtempSync(join(tmpdir(), "trantor-unmerged-drill-git-"));
  const hub = await startTestHub({ dir, ticks: true, env: { RELAY_AUTH: "off" } });
  t.after(async () => {
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const owner = loadOrCreate("drill-owner", "human");
  const seat = loadOrCreate("kimi-9:trantor", "agent");
  const orch = loadOrCreate("Mac:trantor", "agent");
  const request = async (id, method, path, payload) => {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const headers = { "content-type": "application/json", ...signRequest(id, { method, path, body }) };
    const response = await fetch(hub.base + path, { method, headers, body });
    return { status: response.status, body: await response.json() };
  };
  for (const [id, kind, scopes] of [
    [owner, "human", [{ project: "*", role: "owner" }]],
    [seat, "agent", [{ project: "trantor", role: "write" }]],
    [orch, "agent", [{ project: "trantor", role: "write" }]],
  ]) assert.equal((await request(id, "POST", "/enroll", { name: id.name, kind, scopes })).status, 200);
  assert.equal((await request(seat, "POST", "/register", { session: seat.name, project: "trantor", kind: "agent" })).status, 200);
  assert.equal((await request(orch, "POST", "/register", { session: orch.name, project: "trantor", kind: "orch" })).status, 200);

  const sh = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  sh("init", "-b", "main");
  sh("config", "user.email", "seat@example.test");
  sh("config", "user.name", "Seat Test");
  fs.writeFileSync(join(repo, "base.txt"), "base\n");
  sh("add", "base.txt");
  sh("commit", "-m", "base");
  const base = sh("rev-parse", "HEAD");
  sh("update-ref", "refs/remotes/origin/main", base);
  sh("checkout", "-b", "seat/other-1");
  fs.writeFileSync(join(repo, "foreign.txt"), "foreign\n");
  sh("add", "foreign.txt");
  sh("commit", "-m", "feat: foreign lane commit #16846");
  sh("checkout", "main");
  sh("checkout", "-b", "swarm/merge");
  sh("merge", "--no-ff", "seat/other-1", "-m", "merge foreign lane");
  sh("checkout", "-b", "seat/kimi-9", "main");
  sh("merge", "--no-ff", "swarm/merge", "-m", "merge swarm/merge into seat");

  const reportFor = async () => {
    const reports = await scanSeatBranches({ cwd: repo, project: "trantor", fetch: async () => {} });
    const own = reports.find(r => r.seat === "kimi-9");
    assert.equal((await request(seat, "POST", "/unmerged", own)).status, 200);
    return own;
  };
  const inboxCount = async () => (await request(orch, "GET", `/inbox?session=${encodeURIComponent(orch.name)}&since=0&peek=1`)).body.messages
    .filter(m => /not on main yet/.test(m.text)).length;

  await reportFor();
  await hub.tick("reapStaleCards", { later: 4 * 60 * 60_000 });
  assert.equal(await inboxCount(), 0, "a seat branch holding swarm/merge's foreign commits gets no reminder");

  const card = (await request(owner, "POST", "/task", {
    project: "trantor", title: "own forgotten work", status: "testing", assignee: seat.name,
    drill: "named once", note: `verified at ${SHA}`, by: owner.name,
  })).body.task.id;
  sh("checkout", "seat/kimi-9");
  fs.writeFileSync(join(repo, "own.txt"), "own\n");
  sh("add", "own.txt");
  sh("commit", "-m", `feat: own fix #${card}\n\nTrantor-Seat: kimi-9:trantor`);
  await reportFor();
  await hub.tick("reapStaleCards");
  assert.equal(await inboxCount(), 1, "the seat's own forgotten commit is named");

  fs.writeFileSync(join(repo, "own2.txt"), "own2\n");
  sh("add", "own2.txt");
  sh("commit", "-m", "feat: second own fix\n\nTrantor-Seat: kimi-9:trantor");
  await reportFor();
  await hub.tick("reapStaleCards", { later: 23 * 60 * 60_000 });
  assert.equal(await inboxCount(), 1, "a second batch inside 24 hours sends nothing yet");
  await hub.tick("reapStaleCards", { later: 2 * 60 * 60_000 });
  assert.equal(await inboxCount(), 2, "after 25 hours the new stale commit is named in one new message");
});

test("Postgres persists and reloads the same peer-row report on every write path", async () => {
  assert.match(SCHEMA_SQL, /ALTER TABLE peers ADD COLUMN IF NOT EXISTS unmerged JSONB/);
  const session = "codex-19:trantor";
  const peer = { project: "trantor", status: "idle", lastSeen: 7, unmerged: { ...report(), alerted: [SHA] } };
  const baseState = (peers = {}) => ({
    messages: [], peers, seq: 0, tasks: [], taskSeq: 0, projectMeta: {}, lessons: [], events: [],
    aliases: {}, phaseMeta: {}, verifyGates: [], proposals: [], balances: {}, balancesByMachine: {},
    handoffLog: [], identities: {}, devices: [], inviteTokens: {}, focus: {}, orgPolicy: {},
    overseerState: {}, instances: {}, contractReap: {},
  });
  const mockPool = (rows = {}) => {
    const log = [];
    const client = {
      query: async (sql, vals = []) => {
        log.push({ sql: String(sql), vals });
        const table = String(sql).match(/FROM (\w+)/)?.[1] || "";
        return { rows: rows[table] || [], rowCount: 0 };
      },
      release: () => {}, on: () => client, once: () => client,
    };
    return { log, pool: { query: client.query, connect: async () => client } };
  };

  for (const method of ["touchPeer", "saveSnapshot", "saveDelta"]) {
    const { log, pool } = mockPool();
    const store = new PgStore({ pool });
    if (method === "touchPeer") await store.touchPeer("local", session, peer);
    else if (method === "saveSnapshot") await store.saveSnapshot("local", baseState({ [session]: peer }));
    else await store.saveDelta("local", baseState(), baseState({ [session]: { ...peer, session } }), { src: "test" });
    const insert = log.find(entry => entry.sql.includes("INSERT INTO peers"));
    assert(insert, `${method} writes the peer`);
    assert.deepEqual(JSON.parse(insert.vals[15]), peer.unmerged, `${method} writes unmerged work`);
    assert.match(insert.sql, /unmerged=COALESCE\(EXCLUDED\.unmerged, peers\.unmerged\)/);
  }

  const { pool } = mockPool({ peers: [{
    session, org_id: "local", project: "trantor", status: "idle", last_seen: 7, unmerged: peer.unmerged,
  }] });
  const loaded = await new PgStore({ pool }).loadSnapshot("local");
  assert.deepEqual(loaded.peers[session].unmerged, peer.unmerged);
});

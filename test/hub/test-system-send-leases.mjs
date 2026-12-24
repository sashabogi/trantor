import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import test from "node:test";
import { generate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { withLease } from "../../hub/orchestrator-leases.mjs";

test("untrusted and superseded duty credentials stay fenced; system authority is send-only", async () => {
  const ctx = { state: { peers: {}, tasks: [] }, duty: { session: "watcher:trantor-duty" },
    leases: { policies: new Map([["demo", []]]), store: { locked: (_, run) => run(null) } },
    json: (_, status, body) => ({ status, body }) };
  const duty = { trusted: true, pubkey: "enrolled", identity: { name: ctx.duty.session, kind: "agent" } };
  const call = (auth, path = "/send") => withLease({ ctx, auth, path, project: "demo",
    input: { to: "all", kind: "delivery", text: "Health report" } }, () => "ok");
  assert.equal(await call(duty), "ok");
  for (const change of [{ trusted: false }, { superseded: true }, { pubkey: "" }]) {
    assert.equal((await call({ ...duty, ...change })).status, 409);
  }
  for (const path of ["/task/update", "/task/checklist-toggle", "/dispatch", "/verify"]) {
    assert.equal((await call(duty, path)).status, 409);
  }
});

test("the phone's approver key answers a question without the lease, a write key and an agent do not", async () => {
  const rank = { write: 2, approver: 3, owner: 4 };
  const ctx = { state: { peers: {}, tasks: [], projectMeta: {}, messages: [
    { id: 7, kind: "ask", project: "demo", from: "seat:demo", to: "owner", text: "May I go on?" }] },
    leases: { policies: new Map([["demo", []]]), store: { locked: (_, run) => run(null) } },
    scopeAllows: (identity, project, need) => project === "demo" && rank[identity.role] >= rank[need],
    json: (_, status, body) => ({ status, body }) };
  const answer = (kind, role, extra = {}) => withLease({ ctx, path: "/send", project: "demo",
    auth: { trusted: true, pubkey: "enrolled", identity: { name: "phone", kind, role } },
    input: { to: "seat:demo", kind: "delivery", text: "Yes", re: 7, ...extra } }, () => "ok");
  for (const role of ["approver", "owner"]) assert.equal(await answer("human", role), "ok", role);
  assert.equal((await answer("human", "write")).status, 409);
  assert.equal((await answer("agent", "approver")).status, 409);
  for (const extra of [{ to: "other:demo" }, { re: 8 }, { re: undefined }, { kind: "contract" }]) {
    assert.equal((await answer("human", "approver", extra)).status, 409, JSON.stringify(extra));
  }
});

// Exercise real enrollment and the request handler: a claimed sender name is not authority.
test("system sends on an orchestrated project require the enrolled duty or owner canary", async t => {
  mkdirSync(".agent-bus-out", { recursive: true });
  const dir = resolve(mkdtempSync(".agent-bus-out/system-send-"));
  const config = join(dir, "orchestration.json");
  writeFileSync(config, JSON.stringify({ projects: { demo: {
    enabled: true, hub: "http://127.0.0.1", mode: "ask", concurrency: 1,
    hosts: ["primary", "standby"].map((machine, i) => ({ machine, session: `${machine}:demo`,
      pubkey: String(i).repeat(64), checkout: dir, agent: "claude" })),
  } } }));
  const hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu",
    AGENT_BUS_DIR: join(dir, ".agent-bus"), TRANTOR_ORCHESTRATION_FILE: config } });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  const request = async (identity, path, payload) => {
    const body = JSON.stringify(payload);
    const headers = identity ? signRequest(identity, { method: "POST", path, body }) : {};
    const response = await fetch(hub.base + path, { method: "POST",
      headers: { "content-type": "application/json", ...headers }, body });
    return { status: response.status, body: await response.json() };
  };
  const owner = generate();
  assert.equal((await request(owner, "/enroll", { name: "owner", kind: "human",
    scopes: [{ project: "*", role: "owner" }] })).status, 200);
  const enroll = async (name, kind, scopes) => {
    const identity = generate();
    const invite = await request(owner, "/invite", { scopes });
    assert.equal(invite.status, 200);
    assert.equal((await request(identity, "/enroll", { token: invite.body.token, name, kind })).status, 200);
    return identity;
  };
  const duty = await enroll("watcher:trantor-duty", "agent", [{ project: "trantor-duty", role: "write" }]);
  assert.equal((await request(owner, "/overseer/duty", { session: "watcher:trantor-duty" })).status, 200);
  const stray = await enroll("stray:demo", "agent", [{ project: "demo", role: "write" }]);
  const reader = await enroll("reader", "human", [{ project: "demo", role: "write" }]);
  const send = (identity, from, extra = {}) => request(identity, "/send", {
    project: "demo", from, to: "all", kind: "canary", text: "Health probe failed", wake: false, ...extra,
  });
  await t.test("owner canary broadcasts and notifies itself without a lease", async () => {
    for (const to of ["all", "owner"]) assert.equal((await send(owner, "owner", { to })).status, 200);
  });
  await t.test("configured duty can report into the project without a peer registration", async () => {
    assert.equal((await send(duty, "watcher:trantor-duty", { kind: "delivery" })).status, 200);
  });
  await t.test("stray seats, non-owner humans and claimed system names stay fenced", async () => {
    for (const [identity, from] of [[stray, "stray:demo"], [stray, "watcher:trantor-duty"],
      [stray, "hub:duty"], [stray, "overseer"], [stray, "owner"], [reader, "reader"]]) {
      assert.equal((await send(identity, from)).status, 409);
    }
    assert.equal((await send(null, "owner")).status, 401);
  });
  await t.test("system exceptions cannot deliver contracts or unrelated owner messages", async () => {
    for (const [identity, from] of [[owner, "owner"], [duty, "watcher:trantor-duty"]]) {
      for (const extra of [{ kind: "contract" }, { text: "Contract #12: implement the change" }, { kind: "ask" }, { to: "recorder" }]) {
        assert.equal((await send(identity, from, extra)).status, 409);
      }
    }
    assert.equal((await send(owner, "owner", { kind: "delivery" })).status, 409);
    assert.equal((await send(owner, "owner", { to: "stray:demo" })).status, 409);
  });
});

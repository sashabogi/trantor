import assert from "node:assert/strict";
import test from "node:test";
import { routeAdmin } from "../../hub/routes/admin.mjs";
import { createLeases, routeLease } from "../../hub/orchestrator-leases.mjs";
import { leaseClient } from "../../lib/orchestration.mjs";

function fixture() {
  let time = 1000, row;
  const host = { machine: "laptop", session: "laptop:demo", pubkey: "durable", project: "demo" };
  const instances = Object.fromEntries(["old-hook", "old-mcp", "new-hook", "new-mcp"].map(instanceId =>
    [instanceId, { name: host.session, instanceId }]));
  const events = [];
  const ctx = { state: { instances, peers: {}, tasks: [] }, overseer: {}, AUTH_MODE: "enforce",
    scopeAllows: () => false, markDirty() {}, now: () => time, canon: x => x,
    json: (_, status, body) => ({ status, body }), body: async req => req.input,
    appendEvent: (...args) => events.push(args) };
  ctx.leases = createLeases({ policies: new Map([["demo", [host]]]), now: ctx.now,
    store: { read: () => row, locked: async (_, run) => run(row, next => { row = next; }) } });
  const auth = id => ({ trusted: true, identity: { name: host.session }, pubkey: host.pubkey,
    instancePubkey: id, superseded: !!instances[id].superseded });
  const client = leaseClient(host, async (_, input) => {
    const r = await routeLease({ ctx, auth: auth("new-mcp"), P: "/orchestrator/lease", req: { method: "POST", input } });
    return { ok: r.status === 200, status: r.status, json: r.body };
  });
  const claim = exceptInstanceIds => routeAdmin({ ctx, auth: auth("new-hook"), P: "/instance/supersede",
    req: { method: "POST", input: { name: host.session, exceptInstanceId: "new-hook", exceptInstanceIds } } });
  return { client, claim, instances, events, advance: () => { time += 60000; } };
}

test("MCP acquires before baton claim; same-session MCP renews each minute and old twins retire", async () => {
  const { client, claim, instances, advance } = fixture();
  const first = await client.beat();
  assert.equal((await claim(["new-mcp"])).body.superseded, 2);
  assert.ok(instances["old-hook"].superseded);
  assert.ok(instances["old-mcp"].superseded);
  assert.equal(instances["old-mcp"].supersededBy, "new-hook");
  assert.equal(instances["new-mcp"].superseded, undefined);
  for (let minute = 1; minute <= 3; minute++) {
    advance();
    const lease = await client.beat();
    assert.equal(lease.generation, first.generation);
    assert.equal(lease.renewedAt, first.renewedAt + minute * 60000);
    assert.equal(client.decorate("/send", {}).orchestratorGeneration, first.generation);
  }
});

test("legacy claim reproduces lease loss; writes retain hub reason and renewal retries recover", async () => {
  const { client, claim, instances, events, advance } = fixture();
  await client.beat();
  assert.equal((await claim()).body.superseded, 3);
  advance();
  await assert.rejects(client.beat(), /unrecognized orchestrator instance/);
  for (const path of ["/send", "/task/update", "/task/checklist-toggle", "/dispatch", "/verify", "/dispatch/x/verify"]) {
    assert.throws(() => client.decorate(path, {}), /orchestrator lease lost: unrecognized orchestrator instance/);
  }
  assert.deepEqual(client.decorate("/register", {}), {});
  assert.equal(events.at(-1)[0], "orchestrator.lease_lost");
  assert.equal(events.at(-1)[3].error, "unrecognized orchestrator instance");
  instances["new-mcp"].superseded = undefined;
  advance();
  await client.beat();
  assert.equal(client.decorate("/send", {}).orchestratorGeneration, 1);
});

test("malformed exemption lists are rejected without superseding any instance", async () => {
  for (const invalid of ["new-mcp", [null], [""], Array(101).fill("new-mcp")]) {
    const { claim, instances } = fixture();
    assert.equal((await claim(invalid)).status, 400);
    assert.ok(Object.values(instances).every(row => !row.superseded));
  }
});

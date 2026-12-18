import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createLeases, fileLeases, routeLease, withLease } from "../../hub/orchestrator-leases.mjs";

function fixture(t) {
  mkdirSync(".agent-bus-out", { recursive: true });
  const dir = mkdtempSync(".agent-bus-out/lease-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "rows");
  let time = 100;
  const now = () => time;
  const hosts = ["laptop", "studio-mac"].map(machine => ({ machine, session: machine + ":demo", pubkey: machine }));
  const policies = new Map([["demo", hosts]]);
  const open = () => createLeases({ policies, store: fileLeases(path), now });
  const auth = (host, instance = host.machine + "-1") => ({ trusted: true, identity: { name: host.session },
    pubkey: host.pubkey, instancePubkey: instance });
  const ctx = { leases: open(), canon: name => name, json: (_, status, body) => ({ status, body }),
    body: async req => req.input, state: { peers: {}, tasks: [] } };
  const beat = (index, generation, signer = auth(hosts[index])) => routeLease({ ctx, auth: signer, P: "/orchestrator/lease",
    req: { method: "POST", input: { project: "demo", machine: hosts[index].machine, generation } } });
  const write = (index, generation, path, run = () => "ok", project = "demo", input = {}) =>
    withLease({ ctx, auth: auth(hosts[index]), path, input: { ...input, orchestratorGeneration: generation }, project }, run);
  return { ctx, open, beat, write, auth, hosts, advance: ms => { time += ms; } };
}

test("signed primary establishes the lease, renews, expires exactly at five minutes and takes back atomically", async t => {
  const { beat, ctx, open, advance, auth, hosts } = fixture(t);
  assert.equal((await beat(1)).status, 409);
  assert.equal((await beat(0, undefined, auth(hosts[1]))).status, 403);
  assert.equal((await beat(0)).body.generation, 1);
  assert.equal((await beat(0, 1, auth(hosts[0], "twin"))).status, 409);
  advance(60_000);
  assert.equal((await beat(0, 1)).body.expiresAt, 360100);
  advance(299_999);
  assert.equal((await beat(1)).status, 409);
  advance(1);
  assert.equal((await beat(0, 1)).status, 409);
  const attempts = await Promise.all([beat(1), beat(1, undefined, auth(hosts[1], "other"))]);
  assert.deepEqual(attempts.map(r => r.status), [200, 409]);
  ctx.leases = open();
  assert.equal((await ctx.leases.view("demo")).generation, 2);
  assert.equal((await beat(0)).body.generation, 3);
  assert.equal((await beat(1, 2)).status, 409);
  assert.equal((await ctx.leases.view("demo")).session, "laptop:demo");
});

test("only opted-in writes are fenced and worker evidence remains scoped", async t => {
  const { ctx, beat, write, advance } = fixture(t);
  await beat(0);
  for (const path of ["/send", "/task/update", "/dispatch", "/task/checklist-toggle"]) {
    assert.equal((await write(0, undefined, path)).status, 409);
    assert.equal((await write(1, 1, path)).status, 409);
    assert.equal(await write(0, 1, path), "ok");
    assert.equal(await write(1, 9, path, undefined, "other"), "ok");
  }
  const auth = { identity: { name: "seat" }, trusted: true, pubkey: "signed" };
  ctx.state.peers.seat = { project: "demo", pubkey: "signed", kind: "agent" };
  ctx.state.tasks.push({ id: 4, project: "demo", assignee: "seat" });
  const move = input => withLease({ ctx, auth, input, project: "demo", path: "/task/update" }, () => "ok");
  assert.equal(await move({ id: 4, status: "testing" }), "ok");
  assert.equal((await move({ id: 4, status: "done" })).status, 409);
  assert.equal((await move({ id: 7, status: "doing" })).status, 409);
  advance(300_000);
  assert.equal((await write(0, 1, "/send")).status, 409);
  await beat(1);
  await beat(0);
  assert.equal((await write(1, 2, "/dispatch")).status, 409);
  assert.equal((await write(0, 1, "/task/update")).status, 409);
});

test("hand-back serializes with a pending dispatch and checks expiry at mutation time", async t => {
  const { ctx, advance, beat, write, auth, hosts } = fixture(t);
  await beat(0);
  advance(300_000);
  await beat(1);
  ctx.state.tasks.push({ source: "capture", approvedBy: "user", project: "demo", id: 1, status: "todo" });
  assert.equal((await write(1, 2, "/dispatch", undefined, "demo", { card: 2 })).status, 403);
  const order = [];
  const dispatch = write(1, 2, "/dispatch", async () => { await Promise.resolve(); order.push("write"); }, "demo", { card: 1 });
  await Promise.all([dispatch, beat(0).then(() => order.push("return"))]);
  assert.deepEqual(order, ["write", "return"]);
  const actor = auth(hosts[0]);
  await assert.rejects(withLease({ ctx, auth: actor, input: { orchestratorGeneration: 3 }, path: "/dispatch", project: "demo" },
    () => { advance(300_000); actor.checkOrchestrator(); }), { code: "stale_orchestrator" });
});

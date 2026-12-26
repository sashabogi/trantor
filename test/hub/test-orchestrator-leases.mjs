import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { PassThrough } from "node:stream";
import { quoteOrder } from "../../lib/turn-policy.mjs";
import { leaseClient, releaseLeaseOnEnd } from "../../lib/orchestration.mjs";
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
  assert.deepEqual(attempts.map(r => r.status), [200, 200]);
  assert.deepEqual(attempts.map(r => r.body.generation), [2, 3]);
  ctx.leases = open();
  assert.equal((await ctx.leases.view("demo")).generation, 3);
  assert.equal((await beat(0)).body.generation, 4);
  assert.equal((await beat(1, 2)).status, 409);
  assert.equal((await ctx.leases.view("demo")).session, "laptop:demo");
});

// #17919: the hub refused every result that quoted its contract, so the lead only read "look at the card".
test("a seat's result may quote its contract, but a seat still can't send one", async t => {
  const { ctx, beat } = fixture(t);
  await beat(0);
  const auth = { identity: { name: "seat" }, trusted: true, pubkey: "signed" };
  ctx.state.peers.seat = { project: "demo", pubkey: "signed", kind: "agent" };
  const send = text => withLease({ ctx, auth, project: "demo", path: "/send", input: { to: "laptop:demo", kind: "receipt", text } }, () => "ok");
  for (const asked of ["Contract #17919: fix it", "contract: card #7101, build", "the contract for #12 waits", "CONTRACT #3 and contract #4"]) {
    const result = `done on seat (exit 0, 90s) · asked: "${asked}"`;
    assert.equal((await send(result)).status, 409, asked);
    assert.equal(await send(quoteOrder(result)), "ok", asked);
  }
  assert.equal(quoteOrder("Contract #17919: fix it"), "#17919: fix it");
  assert.equal(quoteOrder("contract: #12 make it good"), "#12 make it good");
  assert.equal(quoteOrder("a contractor signed 3 contracts"), "a contractor signed 3 contracts");
});

// #18281: a seat's question reaches the orchestrator whatever its words, and a refused seat write
// names the real reason instead of "current orchestrator lease required".
test("a seat's ask passes whatever its words; a refused seat write names the real reason", async t => {
  const { ctx, beat } = fixture(t);
  await beat(0);
  const auth = { identity: { name: "seat" }, trusted: true, pubkey: "signed" };
  ctx.state.peers.seat = { project: "demo", pubkey: "signed", kind: "agent" };
  ctx.state.tasks.push({ id: 4, project: "demo", assignee: "seat" });
  const send = input => withLease({ ctx, auth, project: "demo", path: "/send", input }, () => "ok");
  // The exact question from the card's first note, wrapped the way relay_ask wraps it — and the
  // "contract #12" shape the contract names. Both must reach the orchestrator.
  assert.equal(await send({ to: "laptop:demo", kind: "ask", text: "❓ ask on #4: Please also resend the full contract: it was cut" }), "ok");
  assert.equal(await send({ to: "laptop:demo", kind: "ask", text: "❓ ask on #4: what about contract #12 in the wording" }), "ok");
  // To another seat the same words stay an order, whatever the message calls itself.
  ctx.state.peers["codex:demo"] = { project: "demo", kind: "agent" };
  const sideways = await send({ to: "codex:demo", kind: "ask", text: "❓ ask on #4: contract #12, start now" });
  assert.equal(sideways.status, 409);
  assert.match(sideways.body.error, /work order/);
  assert.equal(await send({ to: "codex:demo", kind: "ask", text: "❓ ask on #4: which port do you use?" }), "ok");
  // ...and only on the seat's own card.
  const foreign = await send({ to: "laptop:demo", kind: "ask", text: "❓ ask on #7: not my card" });
  assert.equal(foreign.status, 409);
  assert.match(foreign.body.error, /not yours/);
  assert.doesNotMatch(foreign.body.error, /current orchestrator lease required/);
  // A plain relay_send that reads like an order stays refused — with the real reason.
  for (const input of [{ to: "laptop:demo", text: "contract: #4 do it now" },
    { to: "laptop:demo", kind: "receipt", text: "done · asked: \"contract: #4 was the order\"" }]) {
    const refused = await send(input);
    assert.equal(refused.status, 409, JSON.stringify(input));
    assert.match(refused.body.error, /work order/);
    assert.doesNotMatch(refused.body.error, /current orchestrator lease required/);
  }
  // The orchestrator without a valid lease keeps the lease answer.
  const hostAuth = { identity: { name: "laptop:demo" }, trusted: true, pubkey: "laptop", instancePubkey: "laptop-1" };
  const stale = await withLease({ ctx, auth: hostAuth, project: "demo", path: "/send", input: { to: "seat", orchestratorGeneration: 99, text: "hi" } }, () => "ok");
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, "current orchestrator lease required");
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

function relay(ctx, host, signer) {
  return leaseClient({ ...host, project: "demo" }, async (path, input) => {
    const result = await routeLease({ ctx, auth: signer, P: path, req: { method: "POST", input } });
    return { ok: result.status === 200, status: result.status, json: result.body };
  });
}

test("same-session reconnect immediately takes over and fences old renewals and writes", async t => {
  const { ctx, beat, write, auth, hosts, open } = fixture(t);
  const old = relay(ctx, hosts[0], auth(hosts[0]));
  await old.beat();
  const replacementAuth = auth(hosts[0], "replacement");
  const replacement = relay(ctx, hosts[0], replacementAuth);
  const lease = await replacement.beat();
  assert.equal(lease.generation, 2);
  assert.equal(lease.renewedAt, 100);
  assert.equal((await beat(0, 1)).status, 409);
  assert.equal((await write(0, 1, "/send")).status, 409);
  assert.equal(await withLease({ ctx, auth: replacementAuth, project: "demo", path: "/send",
    input: replacement.decorate("/send", {}) }, () => "ok"), "ok");
  await assert.rejects(old.beat(), /current orchestrator lease required/);
  await assert.rejects(old.beat(), /current orchestrator lease required/);
  assert.equal((await replacement.beat()).generation, 2);
  assert.equal((await open().view("demo")).generation, 2);
});

test("same rank cannot take over with a different session or pubkey", async t => {
  const { ctx, beat, hosts, auth } = fixture(t);
  await beat(0);
  const original = { ...hosts[0] };
  for (const change of [{ session: "other:demo" }, { pubkey: "other-key" }]) {
    Object.assign(hosts[0], original, change);
    assert.equal((await beat(0, undefined, auth(hosts[0], "other"))).status, 409);
    assert.equal((await ctx.leases.view("demo")).generation, 1);
  }
  Object.assign(hosts[0], original);
  assert.equal((await beat(0, undefined, { ...auth(hosts[0], "other"), superseded: true })).status, 403);
});

test("stdin end releases the relay lease and preserves the next generation", async t => {
  const { ctx, auth, hosts, beat } = fixture(t);
  const client = relay(ctx, hosts[0], auth(hosts[0]));
  await client.beat();
  const input = new PassThrough();
  const timer = setInterval(() => assert.fail("renewal after stdin end"), 60000);
  t.after(() => clearInterval(timer));
  const errors = [];
  let released;
  const finished = new Promise(resolve => { released = resolve; });
  releaseLeaseOnEnd(input, { release: async () => { await client.release(); released(); } }, timer,
    error => { errors.push(error); released(); });
  input.resume();
  input.end();
  await finished;
  assert.deepEqual(errors, []);
  assert.equal((await ctx.leases.view("demo")).state, "absent");
  assert.throws(() => client.decorate("/send", {}), /lease unavailable/);
  await assert.rejects(client.beat(), /lease stopped/);
  assert.equal((await beat(0, undefined, auth(hosts[0], "new"))).body.generation, 2);
});

test("old or incorrect generations cannot release a replacement's lease", async t => {
  const { ctx, auth, hosts, beat } = fixture(t);
  const old = relay(ctx, hosts[0], auth(hosts[0]));
  await old.beat();
  const signer = auth(hosts[0], "new");
  await beat(0, undefined, signer);
  await old.release();
  for (const generation of [undefined, 1]) {
    const result = await routeLease({ ctx, auth: signer, P: "/orchestrator/lease",
      req: { method: "POST", input: { project: "demo", machine: hosts[0].machine, release: true, generation } } });
    assert.equal(result.status, 409);
  }
  assert.equal((await ctx.leases.view("demo")).state, "held");
  assert.equal((await ctx.leases.view("demo")).generation, 2);
});

test("release waits for an in-flight acquisition and prevents later beats", async () => {
  let complete;
  const acquisition = new Promise(resolve => { complete = resolve; });
  const calls = [];
  const host = { project: "demo", machine: "studio-mac", session: "studio-mac:demo" };
  const client = leaseClient(host, async (_, input) => {
    calls.push(input);
    if (!input.release) return acquisition;
    return { ok: true, json: { state: "absent", generation: 1 } };
  });
  const beat = client.beat();
  const release = client.release();
  await assert.rejects(client.beat(), /lease stopped/);
  complete({ ok: true, json: { ...host, generation: 1 } });
  await Promise.all([beat, release]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].release, true);
  assert.equal(calls[1].generation, 1);
  assert.throws(() => client.decorate("/send", {}), /lease unavailable/);
});

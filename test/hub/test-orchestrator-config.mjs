import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { leaseClient, orchestrationPolicies, ORCHESTRATOR_RENEW_MS, primaryHost } from "../../lib/orchestration.mjs";

const hosts = ["laptop", "studio-mac"].map((machine, index) => ({
  machine, session: machine + ":demo", pubkey: String(index).repeat(64), checkout: process.cwd(), agent: "claude",
}));
const hub = "https://hub.example.org";
test("no implicit projects or alternate primary from a different checkout, machine or hub", t => {
  mkdirSync(".agent-bus-out", { recursive: true });
  const dir = mkdtempSync(".agent-bus-out/config-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = resolve(dir, "private.json");
  const parse = policy => {
    writeFileSync(file, JSON.stringify({ projects: { demo: { hosts, hub, mode: "ask", concurrency: 1, ...policy } } }));
    return orchestrationPolicies(file);
  };
  assert.equal(orchestrationPolicies("").size, 0);
  assert.equal(parse({}).size, 0);
  const policies = parse({ enabled: true });
  const args = { policies, machine: "laptop", project: "demo", hub, session: "laptop:demo", directory: process.cwd() };
  assert.equal(primaryHost(args).pubkey, hosts[0].pubkey);
  for (const change of [{ hub: "http://elsewhere.invalid" }, { session: "other" }, { machine: "studio-mac" }, { directory: dir }]) {
    assert.equal(primaryHost({ ...args, ...change }), null);
  }
  for (const change of [{ mode: "auto" }, { concurrency: 2 }, { hosts: [hosts[1], hosts[1]] }, { hosts: [] },
    { hosts: [hosts[0], { ...hosts[1], agent: "shell" }] }]) {
    assert.throws(() => parse({ enabled: true, ...change }));
  }
  const mixed = parse({ enabled: true, hosts: [hosts[0], { ...hosts[1], agent: "codex" }] });
  assert.deepEqual(mixed.get("demo").map(host => host.agent), ["claude", "codex"]);
});

test("MCP renews every minute, fails closed and reacquires after sleep", async () => {
  assert.equal(ORCHESTRATOR_RENEW_MS, 60000);
  const calls = [];
  const primary = { ...hosts[0], project: "demo" };
  const client = leaseClient(primary, async (path, body) => {
    assert.equal(path, "/orchestrator/lease");
    calls.push(body.generation);
    if (calls.length === 2) return { status: 409 };
    if (calls.length === 4) throw new Error("offline");
    return { ok: true, json: { ...primary, generation: calls.length } };
  });
  await Promise.all([client.beat(), client.beat()]);
  assert.equal(client.decorate("/send", {}).orchestratorGeneration, 1);
  await client.beat();
  assert.deepEqual(calls, [undefined, 1, undefined]);
  assert.equal(client.decorate("/dispatch", {}).orchestratorGeneration, 3);
  assert.deepEqual(client.decorate("/register", {}), {});
  await assert.rejects(client.beat(), /offline/);
  assert.throws(() => client.decorate("/task/update", {}), /orchestrator lease lost: offline/);
});

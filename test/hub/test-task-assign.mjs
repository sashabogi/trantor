import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { z } from "zod";
import { createLeases, withLease } from "../../hub/orchestrator-leases.mjs";
import { verifiedSha, appendDeployment } from "../../lib/deploy-verification.mjs";
import { routeCards } from "../../hub/routes/cards.mjs";

const source = readFileSync(new URL("../../mcp.mjs", import.meta.url), "utf8");
function tool(name, api, session = "laptop:demo") {
  let handler;
  const start = source.indexOf(`server.registerTool("${name}"`);
  assert.notEqual(start, -1, `${name} is registered`);
  const end = source.indexOf('\nserver.', start + 1);
  runInNewContext(source.slice(start, end), {
    z, api, PROJECT: "demo", SESSION: session, process: { cwd: () => "." },
    verifiedSha, appendDeployment, deploymentVerdict: async () => ({ state: "skipped", line: "deploy: skipped (fixture)" }),
    markDoing() {}, blastRadius: () => null, hollowVerdict: () => ({ checked: false }),
    server: { registerTool(_name, _schema, fn) { handler = fn; } },
  });
  return handler;
}

function fixture() {
  let row;
  const host = { machine: "laptop", session: "laptop:demo", pubkey: "host-key" };
  const auth = { trusted: true, identity: { name: host.session }, pubkey: host.pubkey, instancePubkey: "host-instance" };
  const worker = { trusted: true, identity: { name: "seat:demo" }, pubkey: "seat-key" };
  const ctx = {
    state: { peers: { "seat:demo": { kind: "agent", project: "demo", pubkey: "seat-key" } },
      tasks: [{ id: 1, project: "demo", assignee: "other:demo", status: "todo" }] },
    now: () => 100, json: (_res, status, body) => ({ status, body }), body: async req => req.input,
    crossProjectGuard: () => ({ ok: true }), markDirty() {}, stripNulText: text => text,
    copyTask(task) { const copy = structuredClone(task); this.state.tasks[0] = copy; return copy; },
    appendTaskLog() {}, appendTaskNote() {}, appendCardEvent() {},
  };
  ctx.copyTask = ctx.copyTask.bind(ctx);
  ctx.leases = createLeases({ policies: new Map([["demo", [host]]]), now: ctx.now,
    store: { read: () => row, locked: async (_project, run) => run(row, next => { row = next; }) } });
  const write = (actor, input, path = "/task/update") => withLease({ ctx, auth: { ...actor }, path, input, project: "demo" },
    () => routeCards({ ctx, auth: actor, P: path, req: { method: "POST", input } }));
  const calls = [];
  const api = actor => async (method, path, input) => {
    calls.push({ method, path, input });
    if (path === "/peers") return { peers: [
      { session: "seat:demo", project: "demo", online: true, kind: "agent" },
      { session: "elsewhere:other", project: "other", online: true, kind: "agent" },
    ] };
    if (path.startsWith("/card?")) return { task: ctx.state.tasks[0], messages: [] };
    const result = await write(actor, { ...input, orchestratorGeneration: actor === auth ? 1 : undefined });
    if (result.status !== 200) throw Object.assign(new Error(result.body.error), { status: result.status, hubError: result.body.error });
    return result.body;
  };
  return { ctx, auth, worker, write, api, calls, acquire: () => ctx.leases.acquire("demo", auth, { machine: host.machine }) };
}

test("wrong owner reports the owner; assignment lets the MCP seat move doing and testing", async () => {
  const f = fixture();
  await f.acquire();
  const refused = await f.write(f.worker, { id: 1, status: "doing" });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, "not_card_owner");
  assert.match(refused.body.error, /card #1 is assigned to other:demo.*relay_task_assign/);
  assert.equal(f.ctx.state.tasks[0].status, "todo");
  const assign = tool("relay_task_assign", f.api(f.auth));
  await assign({ id: 1, assignee: "seat:demo" });
  assert.equal(f.ctx.state.tasks[0].assignee, "seat:demo");
  assert.equal(f.calls.find(c => c.path === "/task/update").input.reassign, true);
  const move = tool("relay_task_move", f.api(f.worker), "seat:demo");
  for (const status of ["doing", "testing"]) {
    const result = await move({ id: 1, status, note: "verified at abc1234; focused checks passed" });
    assert.equal(result.structuredContent.moved, true);
    assert.equal(f.ctx.state.tasks[0].status, status);
  }
});

test("assignment rejects typos and peers of another project before posting", async () => {
  const f = fixture();
  const assign = tool("relay_task_assign", f.api(f.auth));
  for (const assignee of ["typo:demo", "elsewhere:other"]) {
    await assert.rejects(assign({ id: 1, assignee }), /live seats: seat:demo/);
  }
  assert.ok(f.calls.every(c => c.method === "GET"));
  assert.equal(f.ctx.state.tasks[0].assignee, "other:demo");
});

test("assignment remains lease fenced and ownership diagnostics do not mask other refusals", async () => {
  const f = fixture();
  await assert.rejects(tool("relay_task_assign", f.api(f.auth))({ id: 1, assignee: "seat:demo" }), /lease required/);
  await f.acquire();
  // #18281: a refused seat write names the real reason — reassignment is orchestrator-only — not "lease required".
  await assert.rejects(tool("relay_task_assign", f.api(f.worker))({ id: 1, assignee: "seat:demo" }), /only the orchestrator may reassign/);
  for (const input of [{ id: 1, status: "done" }, { id: 1, delete: true }, { id: 1, assignee: "seat:demo" }, { id: 9, status: "doing" }]) {
    assert.equal((await f.write(f.worker, input)).status, 409);
  }
  for (const actor of [{ ...f.worker, trusted: false }, { ...f.worker, superseded: true }, { ...f.worker, pubkey: "wrong" }, f.auth]) {
    assert.equal((await f.write(actor, { id: 1, status: "doing" })).status, 409);
  }
  assert.equal((await f.write(f.worker, { id: 1, index: 0 }, "/task/checklist-toggle")).body.code, "not_card_owner");
});

import assert from "node:assert/strict";
import test from "node:test";
import { markKey, mayDirect } from "../../hub/card-rights.mjs";
import { createLeases } from "../../hub/orchestrator-leases.mjs";
import { isOrchestrator, leadMarks, projectOrchestrator } from "../../hub/project-lead.mjs";
import { createCaptureRelayHub } from "../../hub/capture-relay-hub.mjs";

const project = "demo", minute = 60_000;
function fixture() {
  let time = 100 * minute;
  const state = { peers: {}, projectMeta: {}, tasks: [] };
  const ctx = { state, ONLINE_MS: 5 * minute, now: () => time, canon: name => name, markDirty() {}, scopeAllows: () => false, authMode: "enforce" };
  const auth = session => ({ trusted: true, pubkey: "key-" + session, instancePubkey: "instance-" + session, identity: { name: session, kind: "agent" } });
  const register = (session, body = {}, ago = 0) => {
    markKey(ctx, auth(session), { session, project, ...body });
    state.peers[session] = { project, pubkey: "key-" + session, kind: body.kind || "", lastSeen: time - ago };
  };
  const lead = options => projectOrchestrator(ctx, project, options).session;
  return { ctx, state, auth, register, lead, advance: ms => { time += ms; } };
}
const runner = role => ({ kind: "agent", persona: "codex", agent: "codex", adapterVersion: "1", role });

function withLeases(f) {
  let row;
  const hosts = ["laptop", "studio"].map(machine => ({ machine, session: machine + ":demo", pubkey: "key-" + machine + ":demo" }));
  const store = { read: async () => row, locked: async (_, run) => run(row, next => { row = next; }) };
  f.ctx.leases = createLeases({ policies: new Map([[project, hosts]]), store, now: f.ctx.now });
  return { hosts, store, take: (machine, extra = {}) => f.ctx.leases.acquire(project, f.auth(machine + ":demo"), { machine, ...extra }) };
}

test("without a lease: online before offline, a session that says so before a runner's, then the newest", () => {
  const { register, lead } = fixture();
  assert.equal(lead(), "");
  register("codex-orch:demo", runner("orchestrator"), 6 * minute);
  assert.equal(lead(), "codex-orch:demo", "a Codex orchestrator registers as a plain agent and still leads");
  register("old:demo", { kind: "orch" }, 9 * minute);
  assert.equal(lead(), "old:demo");
  register("codex-orch:demo", runner("orchestrator"));
  assert.equal(lead(), "codex-orch:demo");
  register("mac:demo", { kind: "orch" }, minute);
  assert.equal(lead(), "mac:demo");
  register("newest:demo", { kind: "orch" });
  assert.equal(lead(), "newest:demo");
  assert.equal(lead({ except: "newest:demo" }), "mac:demo");
});

test("a seat's key never leads, also when it comes back as an orchestrator", () => {
  const { ctx, state, register, lead } = fixture();
  register("codex:demo", runner("seat"));
  assert.equal(lead(), "");
  register("codex:demo", { kind: "orch" });
  assert.equal(lead(), "");
  assert.equal(isOrchestrator(ctx, project, "codex:demo"), false);
  assert.equal(leadMarks(ctx)("codex:demo", state.peers["codex:demo"]), false);
});

test("a Codex orchestrator started by the runner counts as one, for its own project only", () => {
  const { ctx, auth, register } = fixture();
  register("codex-orch:demo", runner("orchestrator"));
  assert.equal(isOrchestrator(ctx, project, "codex-orch:demo"), true);
  assert.equal(isOrchestrator(ctx, "other", "codex-orch:demo"), false);
  assert.equal(mayDirect(ctx, auth("codex-orch:demo"), project, "codex-orch:demo"), true);
});

test("with a lease: the holder, the primary while nobody holds it, and no other key", async () => {
  const f = fixture(), { take, hosts } = withLeases(f);
  f.register("newer:demo", { kind: "orch" });
  assert.deepEqual(projectOrchestrator(f.ctx, project), { session: "laptop:demo", state: "absent", machine: "laptop", lastSeen: 0 });
  await take("laptop");
  assert.equal(projectOrchestrator(f.ctx, project).state, "idle", "the lease shows it is there");
  assert.equal(mayDirect(f.ctx, f.auth("laptop:demo"), project, "laptop:demo"), true);
  for (const other of ["newer:demo", "studio:demo"]) assert.equal(mayDirect(f.ctx, f.auth(other), project, other), false, other);
  assert.equal(mayDirect(f.ctx, { ...f.auth("laptop:demo"), pubkey: "key-newer:demo" }, project, "laptop:demo"), false, "the name alone is not enough");
  f.advance(5 * minute);
  assert.equal(f.lead(), "laptop:demo");
  await take("studio");
  assert.equal(f.lead(), "studio:demo");
  assert.equal(f.lead({ except: "studio:demo" }), "", "the lead does not write to itself");
  hosts.pop();
  assert.equal(f.lead(), "laptop:demo", "a holder the owner took off the list no longer leads");
});

test("a slow read of the lease does not bring back the holder before it", async () => {
  const f = fixture(), { take, store } = withLeases(f);
  await take("laptop");
  const before = await store.read();
  let finish;
  store.read = () => new Promise(resolve => { finish = () => resolve(before); });
  const slow = f.ctx.leases.view(project);
  await take("laptop", { generation: 1, release: true });
  await take("studio");
  finish();
  await slow;
  assert.equal(f.lead(), "studio:demo");
});

test("a Capture hand-off goes to the holder, not to a newer session", async () => {
  const f = fixture(), { take } = withLeases(f);
  await take("laptop");
  f.register("newer:demo", { kind: "orch" });
  const sent = [];
  const relay = createCaptureRelayHub({ ...f.ctx, flush: async () => {}, crossProjectGuard: () => ({ ok: true }), touch() {},
    stripNulText: text => text || "", assertNoSecrets: () => ({ ok: true }), pushToStreams: m => sent.push(m), appendEvent() {},
    machineReports: () => [], hubSend() {}, state: Object.assign(f.state, { messages: [], proposals: [], sessionPrompts: [], seq: 0 }) });
  const { message } = await relay.intake({ session: { id: "s", title: "s", project, recorded_by: { name: "Sam" } }, bundle_url: "https://example.org/s", tickets: [] },
    new AbortController().signal);
  assert.equal(message.state, "done");
  assert.deepEqual(sent.map(m => m.to), ["laptop:demo"]);
});

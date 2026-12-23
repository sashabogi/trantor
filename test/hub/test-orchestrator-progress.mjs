import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { createNotifier } from "../../hub/notifier.mjs";
import { notificationTarget, routeNotifications } from "../../hub/routes/notifications.mjs";
import { routeCards } from "../../hub/routes/cards.mjs";
import { routeIntake } from "../../hub/routes/intake.mjs";
import { createEventRuntime } from "../../hub/events.mjs";
import { withLease } from "../../hub/orchestrator-leases.mjs";
import { captureProgress, checkCaptureDeadlines } from "../../hub/capture-progress.mjs";

const project = "demo";
const seat = "seat:demo";
const worker = { trusted: true, pubkey: "key", identity: { name: seat } };
const holder = { state: "held", session: "lead:demo", machine: "studio-mac", generation: 3, renewedAt: 30, expiresAt: 300030 };
function fixture() {
  const task = { id: 61, source: "capture", project, status: "todo", assignee: seat, approvedBy: "owner", approvedAt: 20 };
  const state = { projectMeta: {}, tasks: [task], messages: [], peers: {
    [seat]: { machine: "linuxbox", project, kind: "agent", pubkey: "key" },
    "other:demo": { kind: "orch", project, lastSeen: 59 },
  } };
  const events = [];
  const ctx = { state, leases: { policies: new Map([[project, []]]), view: async () => holder, lead: () => null },
    appendEvent: (type, project, by, extra) => events.push({ type, project, by, ...extra }),
    json: (_, status, body) => ({ status, body }), now: () => 60, CONTRACT_ABANDON_MS: 40 };
  return { ctx, task, events };
}

test("pickup needs signed assigned seat and machine, deduplicates on resume and ignores unapproved cards", () => {
  const { ctx, task, events } = fixture();
  const move = (auth, card = task) => captureProgress(ctx, card, "todo", "doing", auth);
  move(worker, { ...task, needsApproval: true });
  move(worker, { ...task, project: "other" });
  move({ ...worker, pubkey: "fake" });
  move({ ...worker, trusted: false });
  move(worker, { ...task, assignee: "" });
  assert.equal(events.length, 0);
  move(worker);
  captureProgress(ctx, task, "blocked", "doing", worker);
  assert.deepEqual(events, [{ type: "capture.picked_up", project, taskId: 61, by: seat, seat, machine: "linuxbox" }]);
});

test("one alert per stuck episode and only a fenced completion", async () => {
  const { ctx, task, events } = fixture();
  await checkCaptureDeadlines(ctx);
  await checkCaptureDeadlines(ctx);
  captureProgress(ctx, task, "todo", "blocked", worker);
  captureProgress(ctx, task, "blocked", "testing", worker);
  captureProgress(ctx, task, "testing", "failed", worker);
  captureProgress(ctx, task, "testing", "done", worker);
  captureProgress(ctx, task, "testing", "done", { checkOrchestrator() {}, identity: { name: holder.session } });
  assert.deepEqual(events.map(e => e.type), ["capture.stuck", "capture.stuck", "capture.done"]);
});

test("direct filing, approval and signed board updates drive distinct alerts, including a seat confirming doing", async () => {
  const { ctx } = fixture();
  const { state, leases } = ctx;
  Object.assign(state, { tasks: [], taskSeq: 0, events: [] });
  const alerts = [];
  const runtime = createEventRuntime({ state, leases, markDirty() {}, canon: p => p,
    notifier: { notify: event => alerts.push(event.type) } });
  Object.assign(ctx, runtime, { body: req => req.input, canon: p => p, crossProjectGuard: () => ({ ok: true }),
    stripNulText: s => s, markDirty() {}, cleanChecklist() {}, cleanDrill() {}, appendTaskNote() {},
    appendTaskLog() {}, copyTask: task => task, hasDrillLine: () => true, turnTelemetry: { readRows: () => [] } });
  const owner = { trusted: true, pubkey: "owner", identity: { name: "owner", kind: "human" } };
  const lead = { identity: { name: holder.session }, checkOrchestrator() {} };
  const post = (P, input, auth) => (P === "/capture/approve" ? routeIntake : routeCards)(
    { ctx, P, req: { method: "POST", input }, auth });
  const file = () => post("/task", { project, by: "owner", source: "capture", note: "capture:session/1" }, owner);
  const { id } = (await file()).body.task;
  assert.equal((await file()).body.deduped, true);
  const update = (status, auth, extra) => post("/task/update", { id, status, ...extra }, auth);
  assert.equal((await update("doing", worker)).status, 409);
  assert.equal((await post("/capture/approve", { id }, owner)).status, 200);
  await update("doing", lead, { assignee: seat, reassign: true });
  assert.equal(alerts.includes("capture.picked_up"), false);
  await update("doing", worker);
  await update("doing", worker);
  await update("blocked", worker);
  await update("doing", worker);
  await update("testing", worker);
  await update("done", lead);
  assert.deepEqual(alerts.filter(t => t.startsWith("capture.")), [
    "capture.new", "capture.approved", "capture.picked_up", "capture.stuck", "capture.done",
  ]);
  assert.equal(state.events.find(e => e.type === "capture.picked_up").machine, "linuxbox");
});

test("only a signed human handoff for a filed Capture session can deliver to the configured lead without a lease", async () => {
  const { ctx } = fixture();
  ctx.leases.policies.set(project, [{ pubkey: "primary", session: holder.session }]);
  ctx.leases.store = { locked: (_, run) => run(null) };
  ctx.state.projectMeta[project] = { captureKeys: [{ kind: "card", key: "capture:recording/1" }] };
  const auth = { trusted: true, pubkey: "human", identity: { kind: "human", name: "owner" } };
  const send = (extra, signer = auth) => withLease({ ctx, project, path: "/send", auth: signer,
    input: { kind: "delivery", to: holder.session, key: "capture:recording", text: "Capture session", ...extra } }, () => "ok");
  assert.equal(await send({}), "ok");
  for (const extra of [{ key: "capture:missing" }, { to: seat }, { re: 1 }, { text: "Contract #61" }, { kind: "contract" }]) {
    assert.equal((await send(extra)).status, 409);
  }
  assert.equal((await send({}, { ...auth, superseded: true })).status, 409);
});

test("dispatcher receipts pick up unassigned cards once per launch, honor heartbeats and skip superseded reads", async () => {
  const { ctx, task, events } = fixture();
  Object.assign(task, { dispatcherRevision: 2, assignee: "", approvedAt: 30 });
  const row = { id: "attempt", seat: "seat-1", machine: "linuxbox", state: "reserved", started: null };
  ctx.leaseOrg = "org";
  ctx.dispatcher = {};
  ctx.durableStore = { pool: { query: async (_, params) => {
    assert.deepEqual(params, ["org", project, task.id, task.dispatcherRevision]);
    return { rows: [row] };
  } } };
  await checkCaptureDeadlines(ctx);
  assert.equal(events.length, 0);
  Object.assign(row, { state: "running", started: 40, beat: 95 });
  ctx.now = () => 100;
  await checkCaptureDeadlines(ctx);
  await checkCaptureDeadlines(ctx);
  assert.deepEqual(events, [{ type: "capture.picked_up", project, taskId: task.id, by: row.seat,
    seat: row.seat, machine: row.machine }]);
  row.state = "failed";
  await checkCaptureDeadlines(ctx);
  await checkCaptureDeadlines(ctx);
  Object.assign(row, { id: "retry", state: "running" });
  await checkCaptureDeadlines(ctx);
  row.id = "superseded";
  const pending = checkCaptureDeadlines(ctx);
  task.status = "done";
  await pending;
  assert.deepEqual(events.map(e => e.type), ["capture.picked_up", "capture.stuck", "capture.picked_up"]);
});

test("project status uses lease instead of freshest presence only when opted in", async () => {
  const { ctx } = fixture();
  Object.assign(ctx, { prunePeers() {}, filterReadable: (_, rows) => rows, canon: x => x, fmtAge: String,
    ONLINE_MS: 5, PEER_TTL_MS: 10, healthOf: () => "ok" });
  const read = async () => (await routeCards({ ctx, req: { method: "GET" }, q: {}, P: "/projects" })).body.projects[0];
  const row = await read();
  assert.deepEqual(row.orchestratorLease, holder);
  assert.equal(row.orchestrator.session, holder.session);
  ctx.leases.policies.clear();
  const vanilla = await read();
  assert.equal(vanilla.orchestratorLease, undefined);
  assert.equal(vanilla.orchestrator.session, "other:demo");
});

test("mock APNs routes all milestones privately, respecting mutes, scope and revocation", async () => {
  const { ctx, task } = fixture();
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const requests = [];
  const { state } = ctx;
  state.identities = { owner: {}, reader: {}, muted: {}, outside: { denied: true }, old: { revoked: true } };
  state.devices = Object.keys(state.identities).map(pubkey => ({ pubkey, apns_token: pubkey,
    muted_projects: pubkey === "muted" ? [project] : [], preview_mode: pubkey === "owner" ? "private" : "project" }));
  ctx.canRead = ({ identity }) => !identity.denied;
  ctx.markDirty = () => {};
  const notifier = createNotifier({ ...ctx, env: { APNS_KEY_ID: "mock", APNS_TEAM_ID: "mock",
    APNS_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }) },
  transport: async input => { requests.push(input); return { status: 200 }; } });
  for (const type of ["capture.new", "capture.picked_up", "capture.stuck", "capture.done"]) {
    requests.length = 0;
    await notifier.notify({ type, taskId: task.id, project, seat, machine: "linuxbox", title: "private wording", reason: "blocked" });
    assert.deepEqual(requests.map(r => r.path.split("/").pop()), ["owner", "reader"]);
    const [privatePush, visible] = requests.map(r => JSON.parse(r.body));
    assert.equal(privatePush.aps.alert.body, "Open Trantor");
    assert.doesNotMatch(requests[0].body, /linuxbox|seat:demo|private wording/);
    assert.doesNotMatch(requests[1].body, /private wording/);
    if (type === "capture.picked_up") assert.match(visible.aps.alert.body, /seat:demo on linuxbox/);
    const resolve = pubkey => routeNotifications({ ctx, req: { method: "GET" }, P: "/notification/resolve",
      q: { ref: privatePush.ref }, auth: { pubkey, identity: state.identities[pubkey] } });
    assert.deepEqual((await resolve("owner")).body, { kind: type, project, id: 61 });
    assert.equal((await resolve("reader")).status, 404);
    assert.equal((await resolve("old")).status, 401);
    assert.equal(notificationTarget({ kind: type, id: 61, project: "other" }, ctx), null);
  }
});

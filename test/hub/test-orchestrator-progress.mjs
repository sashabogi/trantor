import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { createNotifier } from "../../hub/notifier.mjs";
import { notificationTarget, routeNotifications } from "../../hub/routes/notifications.mjs";
import { routeCards } from "../../hub/routes/cards.mjs";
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
  const ctx = { state, leases: { policies: new Map([[project, []]]), view: async () => holder },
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

test("one alert per stuck episode and only a fenced completion", () => {
  const { ctx, task, events } = fixture();
  checkCaptureDeadlines(ctx);
  checkCaptureDeadlines(ctx);
  captureProgress(ctx, task, "todo", "blocked", worker);
  captureProgress(ctx, task, "blocked", "testing", worker);
  captureProgress(ctx, task, "testing", "failed", worker);
  captureProgress(ctx, task, "testing", "done", worker);
  captureProgress(ctx, task, "testing", "done", { checkOrchestrator() {}, identity: { name: holder.session } });
  assert.deepEqual(events.map(e => e.type), ["capture.stuck", "capture.stuck", "capture.done"]);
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

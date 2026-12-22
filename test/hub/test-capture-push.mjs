import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { createAuthRuntime } from "../../hub/auth.mjs";
import { createNotifier } from "../../hub/notifier.mjs";
import { routeNotifications } from "../../hub/routes/notifications.mjs";

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const env = { APNS_KEY_ID: "test", APNS_TEAM_ID: "test", APNS_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }) };
const pending = { id: 7, type: "intake.pending", project: "", session: { id: "recording", title: "private-title" },
  tickets: [{ intake_id: 4, title: "private-title" }, { intake_id: 5, title: "private-title" }] };
const filed = { id: 8, type: "intake.filed", project: "demo", started: true, tickets: [{ intake_id: 4, card: 18 }, { intake_id: 5, card: 19 }] };
const approved = { id: 9, type: "capture.approved", project: "demo", taskId: 18, title: "private-title" };

function fixture() {
  const identity = project => ({ scopes: [{ project, role: "owner" }] });
  const identities = { owner: identity("*"), local: identity("demo"), elsewhere: identity("elsewhere"), muted: identity("demo") };
  const devices = Object.keys(identities).map(pubkey => ({ pubkey, apns_token: pubkey,
    muted_projects: pubkey === "muted" ? ["demo"] : [], preview_mode: pubkey === "owner" ? "private" : "project" }));
  const state = { identities, aliases: {}, devices, events: [pending, filed, approved],
    tasks: [{ id: 18, project: "demo", approvedBy: "operator" }] };
  const markDirty = () => {};
  const { canRead } = createAuthRuntime({ state, markDirty, AUTH_MODE: "enforce", LOOPBACK_BIND: true });
  const requests = [];
  const notifier = createNotifier({ state, markDirty, canRead, env,
    transport: async request => { requests.push(request); return { status: 200 }; } });
  const resolve = (ref, pubkey = "owner") => routeNotifications({ req: { method: "GET" }, P: "/notification/resolve", q: { ref },
    auth: { identity: identities[pubkey], pubkey }, ctx: { state, markDirty, canRead, json: (_res, status, body) => ({ status, body }) } });
  return { requests, resolve, notifier, state };
}

for (const [event, category, target] of [
  [pending, "INTAKE_PENDING", { id: 7, session: "recording", intakeIds: [4, 5] }],
  [filed, "INTAKE_FILED", { id: 8, started: true, cards: [18, 19] }],
  [approved, "CAPTURE_APPROVED", { id: 18 }],
]) {
  test(`${event.type} respects scope, mute, private preview and authenticated routing`, async () => {
    const { requests, resolve, notifier, state } = fixture();
    await notifier.notify(event);
    const recipients = requests.map(request => request.path.split("/").pop());
    assert.deepEqual(recipients, event.project ? ["owner", "local"] : ["owner"]);
    for (const request of requests) {
      assert.doesNotMatch(request.body, /private-title|recording/);
      assert.equal(request.headers["apns-push-type"], "alert");
      const payload = JSON.parse(request.body);
      assert.equal(payload.aps.category, category);
      assert.equal(payload.kind, event.type);
      assert.equal(payload.id, target.id);
    }
    if (event.project) assert.equal(JSON.parse(requests[1].body).aps.alert.body, "demo");
    const payload = JSON.parse(requests[0].body);
    assert.equal(payload.aps.alert.body, "Open Trantor");
    assert.equal(payload.project, undefined);
    assert.equal(requests[0].headers["apns-collapse-id"], payload.ref);
    assert.deepEqual(await resolve(payload.ref), { status: 200, body: { kind: event.type, project: event.project, ...target } });
    assert.equal((await resolve(payload.ref, "local")).status, 404);
    state.identities.owner.revoked = true;
    assert.equal((await resolve(payload.ref)).status, 401);
  });
}

test("pending prompt has useful copy with project previews and expires with its event", async () => {
  const { requests, resolve, notifier, state } = fixture();
  state.devices[0].preview_mode = "project";
  await notifier.notify(pending);
  const payload = JSON.parse(requests[0].body);
  assert.match(payload.aps.alert.body, /Start a new project/);
  state.events = [];
  assert.equal((await resolve(payload.ref)).status, 404);
});

for (const event of [pending, filed, approved]) {
  test(`${event.type} shows the recorder and relay only in non-private previews`, async () => {
    const attributed = { ...event, recorders: ["Sam"], machine: "relay-mac" };
    const { notifier, requests } = fixture();
    await notifier.notify(attributed);
    assert.doesNotMatch(requests[0].body, /Sam|relay-mac/);
    const preview = fixture();
    preview.state.devices[0].preview_mode = "project";
    await preview.notifier.notify(attributed);
    const body = JSON.parse(preview.requests[0].body).aps.alert.body;
    assert.match(body, /Sam recorded (2 tickets|a ticket) via relay-mac/);
    assert.ok(body.includes(event.project || "Start a new project?"));
  });
}

test("a failed start reaches only owner devices and resolves to the episode decision", async () => {
  const { requests, resolve, notifier, state } = fixture();
  state.identities.reader = { scopes: [{ project: "demo", role: "read" }] };
  state.devices.push({ pubkey: "reader", apns_token: "reader", preview_mode: "project", muted_projects: [] });
  const event = { id: 101, type: "capture.session_needed", project: "demo", cards: [18], request: null, proposal: 3,
    text: "Could not start demo for Capture #18: spawn failed. no owner on the roster for demo." };
  state.events.push(event);
  await notifier.notify(event);
  assert.deepEqual(requests.map(request => request.path.split("/").pop()), ["owner", "local"]);
  const local = JSON.parse(requests[1].body);
  assert.equal(local.aps.alert.title, "Project did not start");
  assert.match(local.aps.alert.body, /spawn failed\. no owner on the roster for demo/);
  const owner = JSON.parse(requests[0].body);
  assert.equal(owner.aps.alert.body, "Open Trantor");
  assert.deepEqual((await resolve(owner.ref)).body, { kind: "capture.session_needed", id: 101, project: "demo",
    cards: [18], request: null, proposal: 3 });
  await notifier.notify({ type: "proposal.filed", project: "demo", proposalId: 3, captureNotice: true });
  assert.equal(requests.length, 2, "the Inbox decision does not send a second push");
});

test("a started project is told to owner devices only and opens its tickets", async () => {
  const { requests, resolve, notifier, state } = fixture();
  state.identities.reader = { scopes: [{ project: "demo", role: "read" }] };
  state.devices.push({ pubkey: "reader", apns_token: "reader", preview_mode: "project", muted_projects: [] });
  const event = { id: 102, type: "capture.session_started", project: "demo", by: "hub:capture", cards: [18],
    machine: "office-mac", text: "Started demo for Capture #18." };
  state.events.push(event);
  await notifier.notify(event);
  assert.deepEqual(requests.map(request => request.path.split("/").pop()), ["owner", "local"]);
  const { alert } = JSON.parse(requests[1].body).aps;
  assert.deepEqual(alert, { title: "Project started", body: "Started demo for Capture #18." });
  assert.deepEqual((await resolve(JSON.parse(requests[0].body).ref)).body,
    { kind: "capture.session_started", id: 102, project: "demo", cards: [18] });
});

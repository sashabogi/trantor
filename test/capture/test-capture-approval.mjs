import assert from "node:assert/strict";
import test from "node:test";
import { startTestHub } from "../lib/test-hub.mjs";
import { wakeApprovedCapture } from "../../hub/capture-handoff.mjs";
import { captureApproval, captureNeedsApproval } from "../../hub/capture-approval.mjs";

test("tickets skip approval unless the project asks or has a stand-in orchestrator", () => {
  const leases = { policies: new Map([["covered", []]]) };
  assert.equal(captureApproval({}, "demo", leases), "auto");
  assert.equal(captureApproval({}, "covered", leases), "ask");
  assert.equal(captureNeedsApproval({}, "covered", { name: "Sam" }, leases), true);
  const state = { orgPolicy: { capture: { demo: "ask" } } };
  assert.equal(captureNeedsApproval(state, "demo", { name: "Sam" }, leases), true);
  assert.equal(captureNeedsApproval(state, "other", { name: "Sam" }, leases), false);
});

test("roster approval requires one matching recorder in the project roster", () => {
  const state = { orgPolicy: { capture: { demo: "roster" } }, capturePeople: [
    { id: "sam", name: "Sam", projects: ["demo"] },
    { id: "pat", name: "Pat", projects: ["other"] },
    { id: "lee", name: "Lee", projects: [] },
  ] };
  assert.equal(captureNeedsApproval(state, "demo", { name: "SAM" }), false);
  assert.equal(captureNeedsApproval(state, "demo", { name: "Lee" }), false);
  for (const name of ["Pat", "Unknown", ""]) assert.equal(captureNeedsApproval(state, "demo", { name }), true);
  state.capturePeople.push({ id: "sam2", name: "Sam", projects: ["demo"] });
  assert.equal(captureNeedsApproval(state, "demo", { name: "Sam" }), true);
});

test("auto releases only the project's waiting tickets, records approval and survives retry", async () => {
  const hub = await startTestHub();
  const request = async (path, payload) => {
    const res = await fetch(hub.base + path, payload === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    return body;
  };
  const file = async (project, id, name = "Sam") => (await request("/task", {
    project, title: "Capture approval", source: "capture", note: `capture:approval/${id}`,
    by: "capture:demo", recorded_by: { name },
  })).task;
  try {
    await request("/register", { session: "orch:demo", project: "demo", kind: "orch" });
    assert.equal((await file("fresh", 9)).needsApproval, undefined);
    await request("/policy", { capture: { demo: "ask", other: "ask" } });
    const waiting = await file("demo", 1);
    const waiting2 = await file("demo", 5);
    const other = await file("other", 2);
    const status = async id => (await request(`/capture/status?project=demo&cards=${id}`)).cards[0];
    assert.equal((await status(waiting.id)).needs_approval, true);
    assert.equal((await status(waiting.id)).approved_by, null);
    await request("/policy", { capture: { demo: "auto" }, by: "owner" });
    const messages = async () => (await request("/inbox?session=orch%3Ademo&since=0&peek=1")).messages
      .filter(message => message.text.startsWith("Capture tickets approved"));
    const wakes = await messages();
    assert.equal(wakes.length, 1);
    assert.ok(wakes[0].text.includes(`#${waiting.id}, #${waiting2.id}`));
    const released = await status(waiting.id);
    assert.equal(released.needs_approval, false);
    assert.equal(released.approved_by, "policy:auto by owner");
    assert.ok(Number.isFinite(Date.parse(released.approved_at)));
    assert.equal((await request(`/card?id=${other.id}`)).task.needsApproval, true);
    await request("/policy", { capture: { demo: "auto" }, by: "someone-else" });
    assert.equal((await messages()).length, 1);
    assert.equal((await status(waiting.id)).approved_by, released.approved_by);
    assert.equal((await status(waiting.id)).approved_at, released.approved_at);
    const events = (await request("/events?type=capture.approved&project=demo")).events;
    assert.equal(events.filter(event => event.taskId === waiting.id).length, 1);
    await request("/people", { people: [{ id: "sam", name: "Sam", roles: [], about: "", projects: ["demo"] }] });
    await request("/policy", { capture: { demo: "roster" } });
    assert.equal((await file("demo", 3)).needsApproval, undefined);
    const outside = await file("demo", 4, "Pat");
    assert.equal(outside.needsApproval, true);
    await request("/capture/approve", { id: outside.id, by: "owner" });
    assert.equal((await messages()).length, 2);
    assert.ok((await messages())[1].text.includes(`#${outside.id}`));
    await request("/capture/approve", { id: outside.id, by: "owner" });
    assert.equal((await messages()).length, 2);
  } finally { await hub.stop(); }
});


test("approval hand-off names every released card and selects a live project orchestrator", () => {
  const sent = [];
  const ctx = { now: () => 1000, ONLINE_MS: 100, state: { peers: {
    "old:demo": { project: "demo", kind: "orch", lastSeen: 100 },
    "live:demo": { project: "demo", kind: "orch", lastSeen: 999 },
    "live:other": { project: "other", kind: "orch", lastSeen: 999 },
  } }, hubSend: (...args) => sent.push(args) };
  wakeApprovedCapture(ctx, "demo", [1, 2]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], "live:demo");
  assert.match(sent[0][1], /#1, #2/);
  assert.equal(sent[0][2], "demo");
  wakeApprovedCapture(ctx, "demo", []);
  wakeApprovedCapture(ctx, "missing", [3]);
  assert.equal(sent.length, 1);
});

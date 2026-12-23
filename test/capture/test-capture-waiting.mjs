import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { captureWaiting, rememberCaptureWaiting } from "../../hub/capture-waiting.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { eventually } from "../lib/waits.mjs";

const root = new URL("../../.agent-bus-out/", import.meta.url).pathname;
mkdirSync(root, { recursive: true });

test("waiting states track changes, not notes or reads, and link operator requests", () => {
  let now = 1000;
  const card = { id: 1, project: "demo", source: "capture", status: "todo", ts: 100, needsApproval: true };
  const ctx = { now: () => now, ONLINE_MS: 500, markDirty() {},
    state: { tasks: [card], messages: [], peers: {}, projectMeta: {} } };
  const read = () => captureWaiting(ctx, card);
  rememberCaptureWaiting(ctx);
  assert.equal(read().waiting_on, "approval");
  const since = read().waiting_since;
  now += 50; card.updated = now;
  rememberCaptureWaiting(ctx);
  assert.equal(read().waiting_since, since);
  delete card.needsApproval;
  rememberCaptureWaiting(ctx);
  assert.equal(read().waiting_on, "nobody");
  assert.notEqual(read().waiting_since, since);
  ctx.state.peers.orch = { project: "demo", kind: "orch", lastSeen: now };
  assert.equal(read().waiting_on, "orchestrator");
  card.assignee = "seat:demo"; card.status = "doing";
  assert.equal(read().waiting_on, "seat");
  card.status = "testing";
  assert.equal(read().waiting_on, "orchestrator");
  ctx.state.tasks.push({ id: 2, kind: "request", requestCard: 1, status: "todo", ts: 1000 });
  assert.equal(read().waiting_on, "operator");
  assert.equal(read().waiting_request, 2);
  ctx.state.tasks[1].status = "done";
  card.captureThread = [{ id: 4, kind: "question", from: "agent", to: "recorder", at: new Date(now).toISOString() }];
  assert.equal(read().waiting_on, "operator");
  card.status = "done";
  assert.equal(read().waiting_on, null);
  assert.equal(read().waiting_since, null);
  assert.equal(read().waiting_request, null);
});

for (const owners of [0, 1, 2]) {
  test(`${owners} roster owners: an unstartable project asks once, across retries, restart and a flap`, async () => {
    const dir = mkdtempSync(root + "capture-waiting-");
    const env = { RELAY_CAPTURE_SETTLE_MS: "0", RELAY_CAPTURE_TICK_MS: "50" };
    let hub = await startTestHub({ dir, env });
    const api = async (path, payload) => {
      const response = await fetch(hub.base + path, payload === undefined ? {} : {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return body;
    };
    const notices = async () => (await api("/events?type=capture.session_needed&project=demo")).events;
    const cardStatus = async id => (await api(`/capture/status?project=demo&cards=${id}`)).cards[0];
    try {
      await api("/people", { people: Array.from({ length: owners }, (_, i) => ({ id: `owner${i}`, name: `Owner ${i}`,
        roles: ["owner"], projects: i ? ["demo"] : [], about: "" })).concat([
        { id: "elsewhere", name: "Other owner", roles: ["owner"], projects: ["other"], about: "" },
        { id: "member", name: "Member", roles: ["engineering"], projects: ["demo"], about: "" },
      ]) });
      await api("/policy", { capture: { demo: "ask" } });
      await api("/task", { project: "demo", title: "Source label alone", source: "capture" });
      assert.equal((await notices()).length, 0, "a source label alone is not a verified Capture ticket");
      const first = (await api("/task", { project: "demo", title: "Waiting", source: "capture", note: "capture:waiting/1" })).task;
      assert.equal((await notices()).length, 0);
      assert.equal((await cardStatus(first.id)).waiting_on, "approval");
      await api("/capture/approve", { id: first.id, by: "operator" });
      assert.equal((await notices()).length, 1);
      const event = (await notices())[0];
      assert.match(event.text, new RegExp(`^Could not start demo for Capture #${first.id}: no machine is known for this project\\.`));
      if (owners === 1) {
        assert.ok(event.request);
        const request = (await api(`/requests?card=${event.request}`)).requests[0];
        assert.equal(request.to.id, "owner0");
        assert.equal(request.card, first.id);
        assert.equal((await cardStatus(first.id)).waiting_request, event.request);
      } else {
        assert.equal(event.request, null);
        assert.match(event.text, owners === 0 ? /no owner on the roster for demo/ : /2 owners on the roster for demo/);
        assert.ok(event.proposal);
        const proposals = (await api("/proposals?project=demo")).proposals;
        assert.equal(proposals.find(row => row.id === event.proposal).status, "pending");
      }
      await api("/capture/approve", { id: first.id, by: "operator" });
      await api("/policy", { capture: { demo: "auto" } });
      const second = (await api("/task", { project: "demo", title: "Auto", source: "capture", note: "capture:waiting/2" })).task;
      assert.equal((await notices()).length, 1);
      if (owners === 1) assert.equal((await cardStatus(second.id)).waiting_request, event.request);
      const before = await cardStatus(first.id);
      await api("/task/update", { id: first.id, note: "Just a note", by: "operator" });
      assert.equal((await cardStatus(first.id)).waiting_since, before.waiting_since);
      await eventually(() => {
        const snapshot = JSON.parse(readFileSync(dir + "/bus.json", "utf8"));
        return snapshot.tasks.some(task => task.id === second.id) && snapshot.projectMeta.demo.captureSession?.active;
      }, "the saved capture session");
      assert.ok(JSON.parse(readFileSync(dir + "/bus.json", "utf8")).projectMeta.demo.captureSession.active);
      await hub.stop();
      hub = await startTestHub({ dir, env });
      await api("/policy", { capture: { demo: "auto" } });
      assert.equal((await notices()).length, 1);
      if (owners === 1) {
        const request = (await api(`/requests?card=${event.request}`)).requests[0];
        await api("/requests/answer", { card: request.id, project: "demo", from: "operator", by: "Owner 0",
          re: request.open_question, text: "I will start the project shortly.", key: randomUUID() });
        assert.equal((await cardStatus(first.id)).waiting_request, null);
        assert.equal((await notices()).length, 1, "answering never repeats the absence notice");
      }
      await api("/register", { session: "Office-Mac:demo", project: "demo", kind: "orch" });
      assert.equal((await cardStatus(first.id)).waiting_on, "orchestrator");
      if (owners === 1) assert.equal((await api(`/requests?card=${event.request}`)).requests[0].status, "done");
      await api("/unregister", { session: "Office-Mac:demo", project: "demo" });
      await api("/policy", { capture: { demo: "auto" } });
      // Nothing should happen, so there is no result to wait for: this gives the hub time to be wrong.
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal((await notices()).length, 1, "the project's Mac is known now, so the hub waits for it");
    } finally { await hub.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
}

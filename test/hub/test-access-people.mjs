import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { generate } from "../../lib/identity.mjs";
import { hubWith } from "../lib/access-hub.mjs";

// What only a person may do, tried by agents through the routes beside the obvious one.
test("a hub with an owner takes no further person without an invite", async t => {
  const hub = await hubWith(t, {});
  const enroll = (key, fields) => hub.send(key, "POST", "/enroll", fields);
  const stranger = generate();
  for (const fields of [{ name: "tofu-person", kind: "human" }, { name: "reader", kind: "human", scopes: [{ project: "home", role: "read" }] }]) {
    const refused = await enroll(stranger, fields);
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /invite/);
  }
  assert.equal((await enroll(hub.owner, { name: "sam", kind: "human" })).status, 200, "the app and the CLI enroll the owner's key again");
  assert.deepEqual((await enroll(generate(), { name: "glm:home", kind: "agent" })).body.scopes, [{ project: "home", role: "write" }]);
  const { token } = (await hub.send(hub.owner, "POST", "/invite", { scopes: [{ project: "*", role: "owner" }], kind: "human" })).body;
  assert.equal((await enroll(stranger, { name: "second-mac", kind: "human", token })).status, 200);
});

test("a hunk is approved by a person, whatever an agent key owns", async t => {
  const hub = await hubWith(t, { orch: ["mac:home", "agent", "owner home"], approver: ["ops:home", "agent", "approver home"], phone: ["ios-iphone", "human", "approver *"] });
  const decide = key => hub.send(hub[key], "POST", "/review/decision", { project: "home", seat: "glm", id: "x", tip: "a".repeat(40), decision: "approve" });
  for (const key of ["orch", "approver"]) assert.match((await decide(key)).body.error, /only a person/);
  assert.equal((await decide("phone")).status, 409, "a person gets as far as the hunk");
});

test("an agent's message does not answer for a person", async t => {
  const hub = await hubWith(t, { orch: ["mac:home", "agent", "write home"], seat: ["glm:home", "agent", "write home"], kim: ["kim", "human", "write home"] });
  assert.equal((await hub.send(hub.orch, "POST", "/register", { session: "mac:home", project: "home", kind: "orch" })).status, 200);
  const ticket = (await hub.send(hub.kim, "POST", "/task", { project: "home", title: "ticket", source: "capture", note: "capture:s/1\ntext" })).body.task.id;
  const work = (await hub.send(hub.owner, "POST", "/task", { project: "home", title: "work" })).body.task.id;
  const ask = async (to, card) => (await hub.send(hub.orch, "POST", "/send", { from: "mac:home", to, project: "home", kind: "ask", text: `❓ ask on #${card}: Which color?` })).body.id;
  const questions = [[ticket, await ask("recorder", ticket)], [work, await ask("owner", work)]];
  const status = async card => (await hub.send(hub.owner, "GET", "/card?id=" + card)).body.task.status;
  const openTicket = async () => (await hub.send(hub.owner, "GET", "/capture/status?project=home&cards=" + ticket)).body.cards[0].open_question;
  const openRequests = async () => (await hub.send(hub.owner, "GET", "/person-requests?project=home&type=question")).body.requests.length;
  const waiting = await openRequests();
  assert.ok(waiting > 0);
  for (const [card, re] of questions) for (const [key, from] of [["seat", "glm:home"], ["orch", "mac:home"], ["kim", "kim"]]) {
    // a person's words answer, a person's receipt or status does not
    for (const kind of key === "kim" ? ["status", "receipt"] : [undefined, "delivery", "status", "receipt"]) {
      // an orchestrator's own words may add to its question, or take it back when sent to itself
      const said = await hub.send(hub[key], "POST", "/send", { from, to: key === "orch" ? "glm:home" : "mac:home", project: "home", kind, re, text: "Blue, " + randomUUID() });
      assert.equal(said.status, 200, JSON.stringify(said.body));
      assert.equal(await status(card), "blocked", `${key} ${kind} on #${card}`);
      assert.equal(await openTicket(), questions[0][1], `${key} ${kind} on #${card}`);
      assert.equal(await openRequests(), waiting, `${key} ${kind} on #${card}`);
    }
  }
  const reply = await hub.send(hub.kim, "POST", "/capture/reply", { project: "home", card: ticket, from: "kim", by: "Kim", re: questions[0][1], key: randomUUID(), text: "Green" });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(await openTicket(), null);
  assert.equal((await hub.send(hub.owner, "POST", "/send", { from: "sam", to: "mac:home", project: "home", kind: "delivery", re: questions[1][1], text: "Red" })).status, 200);
  assert.deepEqual([await status(ticket), await status(work), await openRequests()], ["doing", "doing", waiting - (waiting > 1 ? 2 : 1)]);
});

test("a ticket an agent put in the intake keeps its approval", async t => {
  const hub = await hubWith(t, { fleet: ["ops:home", "agent", "owner *"] });
  assert.equal((await hub.send(hub.owner, "POST", "/people", [{ id: "p1", name: "Sam", roles: [], about: "", projects: [] }])).status, 200);
  assert.equal((await hub.send(hub.owner, "POST", "/policy", { capture: { home: "roster" } })).status, 200);
  assert.equal((await hub.send(hub.owner, "POST", "/project", { project: "home", brief: "b" })).status, 200);
  const intake = async (key, ticket) => (await hub.send(hub[key], "POST", "/intake", { ticket: ticket + "/1", title: "t", text: "b", session: { id: ticket, title: "" }, recorded_by: { name: "Sam" } })).body.intake;
  const agents = await intake("fleet", "s1"), persons = await intake("owner", "s2");
  assert.deepEqual([agents.recorded_by.name, persons.recorded_by.name], ["Sam", "Sam"], "the bundle's name is shown");
  for (const key of ["fleet", "owner"]) {
    const row = await intake("fleet", "by-" + key);
    const filed = await hub.send(hub[key], "POST", "/intake/file", { project: "home", ids: [row.intake_id] });
    assert.equal(filed.body.tickets[0].needs_approval, true, key + " files it");
  }
  const { tickets } = (await hub.send(hub.owner, "POST", "/intake/file", { project: "home", ids: [agents.intake_id, persons.intake_id] })).body;
  assert.deepEqual(tickets.map(row => row.needs_approval), [true, false]);
});

import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { generate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const hub = await startTestHub({ env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
const identity = (name, kind = "human") => ({ ...generate(), name, kind });
const desktop = identity("operator@mac");
const phone = identity("operator-phone");
const scoped = identity("project-owner");
const specialist = identity("specialist");
const sender = identity("seat:demo", "agent");
let checks = 0;
const check = (name, fn) => { fn(); console.log(`ok ${++checks} - ${name}`); };
async function request(who, path, payload, status = 200) {
  const method = payload === undefined ? "GET" : "POST";
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const response = await fetch(hub.base + path, { method, body,
    headers: { "content-type": "application/json", ...signRequest(who, { method, path, body }) } });
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}
const inbox = async who => (await request(who, `/inbox?session=${encodeURIComponent(who.name)}&peek=1`)).messages;
const person = (id, roles, extra = {}) => ({ id, name: id, roles, about: "", projects: [], ...extra });
try {
  for (const [who, project, role] of [[desktop, "*", "owner"], [phone, "*", "owner"],
    [scoped, "demo", "owner"], [specialist, "demo", "write"], [sender, "demo", "write"]]) {
    const scopes = [{ project, role }];
    const token = who === desktop || who.kind !== "human" ? undefined : (await request(desktop, "/invite", { scopes, kind: "human" })).token;
    await request(who, "/enroll", { name: who.name, kind: who.kind, scopes, token });
  }
  await request(desktop, "/register", { session: desktop.name, kind: "", project: "demo" });
  const roster = [person("operator", ["owner"]),
    person("expert", ["engineering"], { identities: [specialist.name, phone.name] }),
    person("explicit-owner", ["owner"], { identities: [specialist.name] }),
    person("disabled-owner", ["owner"], { identities: [] }), person("unmapped", ["engineering"])];
  const saved = await request(desktop, "/people", { people: roster });
  check("roster import retains explicit identities and absent defaults", () => assert.deepEqual(saved.people, roster));
  for (const identities of ["specialist", [42], [" "], Array(21).fill("specialist")]) {
    await request(desktop, "/people", { people: [person("invalid", [], { identities })] }, 400);
  }
  await request(desktop, "/people", { people: [person("limit", [], { identities: Array(20).fill("specialist") })] });
  await request(desktop, "/people", { people: roster });
  check("identity lists validate strings and the 20-name limit", () => assert.equal(saved.people.length, 5));
  const { task } = await request(desktop, "/task", { project: "demo", title: "Choose deployment", by: desktop.name });
  const asks = {};
  for (const to of ["owner", ...roster.map(row => `person:${row.id}`)]) {
    asks[to] = (await request(sender, "/send", { from: sender.name, to, project: "demo", kind: "ask",
      text: `❓ ask on #${task.id}: Choose for ${to}?` })).id;
  }
  const ids = messages => messages.map(row => row.id);
  const desktopMail = await inbox(desktop);
  check("blank-kind desktop owner receives owner and default owner-person asks", () => {
    assert.deepEqual(ids(desktopMail), [asks.owner, asks["person:operator"]]);
    assert.ok(desktopMail.every(row => row.inboxQuestion.state === "open"));
  });
  const phoneMail = await inbox(phone);
  check("phone owner receives both defaults plus its explicit roster mapping", () =>
    assert.deepEqual(ids(phoneMail), [asks.owner, asks["person:operator"], asks["person:expert"]]));
  assert.deepEqual(ids(await inbox(scoped)), [asks.owner, asks["person:operator"]]);
  const specialistMail = await inbox(specialist);
  check("non-owner receives only explicitly mapped asks; explicit owner list overrides fallback", () =>
    assert.deepEqual(ids(specialistMail), [asks["person:expert"], asks["person:explicit-owner"]]));
  const { task: other } = await request(desktop, "/task", { project: "private", title: "Private choice", by: desktop.name });
  for (const to of ["owner", "person:operator", "person:expert"]) {
    await request(desktop, "/send", { from: desktop.name, to, project: "private", kind: "ask",
      text: `❓ ask on #${other.id}: Private choice?` });
  }
  const scopedMail = await inbox(scoped);
  const specialistAfter = await inbox(specialist);
  const desktopAfter = await inbox(desktop);
  check("mapped and owner recipients retain inbox project scope and self-exclusion", () => {
    assert.deepEqual(ids(specialistAfter), ids(specialistMail));
    assert.deepEqual(ids(scopedMail), [asks.owner, asks["person:operator"]]);
    assert.deepEqual(ids(desktopAfter), ids(desktopMail));
  });
  await request(desktop, "/register", { session: desktop.name, kind: "", project: "demo" });
  await request(sender, "/send", { from: sender.name, to: "owner", project: "demo", kind: "alert", text: "not a question" });
  await request(sender, "/send", { from: sender.name, to: desktop.name, project: "demo", text: "direct message" });
  const withDirect = await inbox(desktop);
  check("existing direct messages remain delivered and owner notices are not expanded", () => {
    assert.equal(withDirect.length, desktopMail.length + 1);
    assert.equal(withDirect.at(-1).text, "direct message");
  });
  const poll = await request(phone, `/poll?session=${phone.name}&wait=0`);
  check("poll shares owner/person recipient delivery", () => assert.ok(poll.messages.some(row => row.id === asks.owner)));
  await request(phone, "/send", { from: phone.name, to: sender.name, project: "demo", kind: "delivery",
    re: asks.owner, text: "Use staging" });
  const answered = await inbox(desktop);
  const senderMail = await inbox(sender);
  check("phone answer reaches the asker and resolves the desktop question", () => {
    assert.equal(answered.find(row => row.id === asks.owner).inboxQuestion.state, "resolved");
    assert.ok(senderMail.some(row => row.re === asks.owner && row.text === "Use staging"));
  });
  console.log(`${checks} operator Inbox checks passed`);
} finally { await hub.stop(); }

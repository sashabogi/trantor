import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { accessTo, decide } from "../../hub/access-table.mjs";
import { claimName, handOver } from "../../hub/key-names.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { eventually } from "../lib/waits.mjs";

// Each test is an attack that worked on the hub before its fix, next to the real use that must keep working.
async function hubWith(t, people, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "access-holes-"));
  const hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", ...env } });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  const send = async (identity, method, path, payload) => {
    const body = payload && JSON.stringify(payload);
    const response = await fetch(hub.base + path, { method, body,
      headers: { "content-type": "application/json", ...signRequest(identity, { method, path, body }) } });
    return { status: response.status, body: await response.json() };
  };
  const stream = (identity, path, signal) => fetch(hub.base + path, { signal, headers: signRequest(identity, { method: "GET", path }) });
  const keys = {};
  for (const [key, [name, kind, ...scopes]] of Object.entries({ owner: ["sam", "human", "owner *"], ...people })) {
    keys[key] = generate();
    const wanted = scopes.map(scope => ({ role: scope.split(" ")[0], project: scope.split(" ")[1] }));
    const token = key === "owner" ? undefined : (await send(keys.owner, "POST", "/invite", { scopes: wanted, kind, name })).body.token;
    const enrolled = await send(keys[key], "POST", "/enroll", { name, kind, scopes: wanted, token });
    assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
  }
  return { ...keys, send, stream };
}

test("only a person who owns both projects merges them", async t => {
  const hub = await hubWith(t, { seat: ["glm:home", "agent", "write home"], agentOwner: ["mac:home", "agent", "owner *"],
    homeOwner: ["kim", "human", "owner home"], both: ["lee", "human", "owner home", "owner foreign"] });
  const card = await hub.send(hub.owner, "POST", "/task", { project: "foreign", title: "not yours" });
  assert.equal(card.status, 200);
  for (const key of ["seat", "agentOwner", "homeOwner"]) {
    assert.equal((await hub.send(hub[key], "POST", "/project/merge", { from: "foreign", to: "home" })).status, 403, key + " takes a project");
    assert.equal((await hub.send(hub[key], "POST", "/project/merge", { from: "home", to: "foreign" })).status, 403, key + " pushes into a project");
  }
  assert.deepEqual((await hub.send(hub.seat, "GET", "/tasks?project=home")).body.tasks, []);
  assert.equal((await hub.send(hub.both, "POST", "/project/merge", { from: "foreign", to: "home" })).body.moved.cards, 1);
});

test("the stored reply of a write is for the key that made it", async t => {
  const hub = await hubWith(t, { seat: ["glm:home", "agent", "write home"], other: ["glm:foreign", "agent", "write foreign"] });
  const written = await hub.send(hub.other, "POST", "/task", { project: "foreign", title: "not yours", _op: "op-1" });
  assert.equal(written.status, 200);
  for (const path of ["/_op?id=op-1", "/_op?id=op-1&project=home"]) {
    assert.deepEqual((await hub.send(hub.seat, "GET", path)).body, { status: "unknown" });
  }
  // the same id on a write of its own is that write, not a way to the other one's reply
  const own = await hub.send(hub.seat, "POST", "/task", { project: "home", title: "mine", _op: "op-1" });
  assert.equal(own.body.task.project, "home");
  assert.equal((await hub.send(hub.owner, "GET", "/tasks")).body.tasks.length, 2, "one id from two keys is two writes");
  assert.deepEqual((await hub.send(hub.other, "GET", "/_op?id=op-1")).body, { status: "committed", code: 200, body: written.body },
    "a client that lost the reply asks without naming a project");
  assert.deepEqual((await hub.send(hub.other, "POST", "/task", { project: "foreign", title: "not yours", _op: "op-1" })).body, written.body);
});

test("a key changes its own row among the peers and no other", async t => {
  const hub = await hubWith(t, { seat: ["glm:home", "agent", "write home"], orch: ["mac:home", "agent", "write home"],
    other: ["glm:foreign", "agent", "write foreign"], phone: ["phone", "human", "approver *"] });
  for (const [key, session, project] of [["orch", "mac:home", "home"], ["other", "glm:foreign", "foreign"]]) {
    assert.equal((await hub.send(hub[key], "POST", "/register", { session, project, status: "working" })).status, 200);
  }
  const rows = async () => Object.fromEntries((await hub.send(hub.owner, "GET", "/peers")).body.peers
    .filter(p => ["glm:foreign", "mac:home"].includes(p.session)).map(p => [p.session, [p.project, p.status, p.identity?.name, p.lastSeen]]));
  const before = await rows();
  assert.deepEqual(before["glm:foreign"].slice(0, 3), ["foreign", "working", "glm:foreign"]);
  const attacks = [["/status", { status: "taken" }], ["/register", { status: "taken", kind: "orch", model: "x" }], ["/focus", { title: "taken" }],
    ["/todos", { todos: [{ content: "taken", status: "pending" }] }]];
  for (const [path, fields] of attacks) for (const session of ["glm:foreign", "mac:home"]) {
    assert.equal((await hub.send(hub.seat, "POST", path, { session, project: "home", ...fields })).status, 403, path + " as " + session);
  }
  assert.deepEqual(await rows(), before);
  // Real use where the name in the body is not the signer: a sub-agent card of a seat names the orchestrator,
  // the phone settles a check under a person's name. The work is recorded and nobody's row moves.
  const card = await hub.send(hub.seat, "POST", "/task", { project: "home", title: "Explore: map it", status: "doing", agentType: "Explore",
    assignee: "Explore:home", by: "mac:home", source: "cc-subagent", costKind: "subagent-notional", phase: "sub-agents" });
  assert.equal(card.body.task.by, "glm:home", "the card says whose key it was");
  const gate = await hub.send(hub.seat, "POST", "/verify-gate", { project: "home", claim: "it works", by: "glm:foreign" });
  assert.equal(gate.status, 200);
  assert.equal((await hub.send(hub.phone, "POST", "/verify-gate", { project: "home", resolve: true, id: gate.body.gate.id, status: "verified", by: "Sam" })).status, 200);
  const stream = new AbortController();
  await hub.stream(hub.seat, "/stream?session=glm%3Aforeign&status=taken", stream.signal);
  stream.abort();
  assert.deepEqual(await rows(), before);
  // and each still keeps its own row
  assert.equal((await hub.send(hub.other, "POST", "/status", { session: "glm:foreign", project: "foreign", status: "done" })).status, 200);
  assert.equal((await hub.send(hub.other, "POST", "/focus", { session: "glm:foreign", project: "foreign", title: "my own work" })).status, 200);
  assert.equal((await rows())["glm:foreign"][1], "done");
});

test("a warning is explained by those who may write in its project", async t => {
  const hub = await hubWith(t, { seat: ["glm:home", "agent", "write home"], one: ["glm:foreign", "agent", "write foreign"],
    two: ["mac:foreign", "agent", "write foreign"] }, { RELAY_OVERSEER_TICK_MS: "300" });
  for (const [key, session] of [["one", "glm:foreign"], ["two", "mac:foreign"]]) {
    assert.equal((await hub.send(hub[key], "POST", "/register", { session, project: "foreign" })).status, 200);
  }
  const warning = () => hub.send(hub.owner, "GET", "/events?type=overseer.&limit=10")
    .then(answer => answer.body.events.find(event => event.type === "overseer.warn" && event.project === "foreign"));
  const { id } = await eventually(warning, "the warning about two sessions in one project");
  for (const project of ["home", "foreign", undefined]) {
    assert.equal((await hub.send(hub.seat, "POST", "/overseer/narrate", { eventId: id, project, text: "all fine" })).status, 403);
  }
  assert.equal((await warning()).narration, undefined);
  assert.equal((await hub.send(hub.one, "POST", "/overseer/narrate", { eventId: id, text: "two of us here" })).status, 200);
  assert.equal((await warning()).narration, "two of us here");
  assert.equal((await hub.send(hub.owner, "POST", "/overseer/narrate", { eventId: id, text: "talk first" })).status, 200);
});

test("the table itself asks for the owner to change a project's git policy and checks", () => {
  for (const setting of ["git-policy", "checks"]) {
    const ask = (role, method) => decide({ mode: "enforce", method, entry: accessTo(method, "/projects/home/" + setting), project: "home",
      signer: { identity: { kind: "agent" }, duty: role === "duty", home: "home", grants: [{ project: "home", role: role === "duty" ? "read" : role }] } }).ok;
    assert.deepEqual(["read", "write", "approver", "duty", "owner"].map(role => ask(role, "PUT")), [false, false, false, false, true], setting);
    assert.equal(ask("read", "GET"), true);
  }
});

test("a name a live key holds is not given to another key", async t => {
  const hub = await hubWith(t, { duty: ["claude:trantor-duty", "agent", "write *"], one: ["glm:foreign", "agent", "write foreign"],
    phone: ["ios-iphone", "human", "approver home"] });
  assert.equal((await hub.send(hub.owner, "POST", "/overseer/duty", { session: "claude:trantor-duty" })).status, 200);
  assert.equal((await hub.send(hub.owner, "POST", "/task", { project: "foreign", title: "not yours" })).status, 200);
  assert.equal((await hub.send(hub.owner, "POST", "/send", { from: "sam", to: "glm:foreign", project: "foreign", text: "for you only" })).status, 200);
  const invite = async fields => (await hub.send(hub.owner, "POST", "/invite", { scopes: [{ project: "home", role: "write" }], ...fields })).body.token;
  const enroll = async (key, name, token, kind = "agent") => hub.send(key, "POST", "/enroll", { name, kind, token });

  const thief = generate(), token = await invite();
  for (const name of ["claude:trantor-duty", "glm:foreign", "sam", "hub:duty", "hub", "all"]) {
    assert.equal((await enroll(thief, name, token)).status, 409, name + " with an invite");
    assert.equal((await enroll(thief, name)).status, 409, name + " without one");
  }
  assert.equal((await hub.send(thief, "GET", "/tasks?project=foreign")).status, 401);
  assert.equal((await enroll(thief, "glm:home", token)).status, 200, "a refused name does not use the invite up");
  assert.equal((await hub.send(thief, "GET", "/inbox?session=glm%3Aforeign&since=0")).status, 403);
  assert.equal((await enroll(generate(), "glm:foreign", await invite({ name: "kimi:home", replace: true }))).status, 409, "an invite that names someone is for that one");

  // the same key again: a restart, a handoff, a second session of the same seat
  assert.equal((await enroll(hub.one, "glm:foreign")).body.identity.name, "glm:foreign");
  // the owner hands the name to the seat on another machine; the key it leaves stops working
  assert.equal((await enroll(generate(), "glm:foreign", await invite({ name: "glm:foreign" }))).status, 409, "naming is not yet replacing");
  const moved = generate();
  assert.equal((await enroll(moved, "glm:foreign", await invite({ name: "glm:foreign", replace: true, scopes: [{ project: "foreign", role: "write" }] }))).status, 200);
  assert.equal((await hub.send(moved, "GET", "/inbox?session=glm%3Aforeign&since=0")).body.messages.at(-1).text, "for you only");
  assert.equal((await hub.send(hub.one, "GET", "/inbox?session=glm%3Aforeign&since=0")).status, 401);
  assert.equal((await enroll(hub.one, "glm:foreign")).status, 409, "and does not take it back by itself");

  // every iPhone suggests the same name, also after it was installed again
  const again = await enroll(generate(), "ios-iphone", await invite({ kind: "human", scopes: [{ project: "home", role: "approver" }] }), "human");
  assert.equal(again.body.identity.name, "ios-iphone-2");
  assert.equal((await hub.send(hub.phone, "GET", "/tasks?project=home")).status, 200, "the other phone stays");
});

test("a revoked name is free, the duty name only with the owner's word", () => {
  const holder = { name: "glm:home", kind: "agent" };
  const state = { dutySession: "claude:trantor-duty", identities: { old: holder } };
  const claim = (wanted, invite) => claimName(state, { wanted, pubkey: "new", invite, person: false });
  assert.match(claim("glm:home").error, /belongs to another key/);
  handOver([holder], { pubkey: "x", at: 1 });
  assert.deepEqual(claim("glm:home"), { name: "glm:home", replaced: [] });
  assert.match(claim("claude:trantor-duty").error, /belongs to another key/);
  assert.match(claim("claude:trantor-duty", {}).error, /belongs to another key/);
  assert.equal(claim("claude:trantor-duty", { name: "claude:trantor-duty" }).name, "claude:trantor-duty");
});

test("rotating a key that two machines hold under one name ends only that key", () => {
  const here = { name: "human", kind: "human" }, there = { name: "human", kind: "human" };
  const claim = createdBy => claimName({ identities: { here, there, owner: { name: "sam", kind: "human" } } },
    { wanted: "human", pubkey: "new", person: true, invite: { name: "human", replace: true, createdBy } });
  assert.deepEqual(claim("here").replaced.map(key => key === here), [true]);
  assert.equal(claim("owner").replaced.length, 2, "the owner gives the name to one key");
});

test("approving takes a person's key, whatever an agent key owns", async t => {
  const hub = await hubWith(t, { orch: ["mac:home", "agent", "owner home"], fleet: ["ops:home", "agent", "owner *"],
    seat: ["glm:home", "agent", "write home"], phone: ["ios-iphone", "human", "approver *"] });
  const file = async () => (await hub.send(hub.seat, "POST", "/propose", { session: "glm:home", project: "home",
    scope: "push to main " + Math.random(), condition: "always", exclusions: "none" })).body.proposal.id;
  const id = await file();
  for (const key of ["orch", "fleet"]) {
    for (const [path, body] of [["/proposal/decide", { id, status: "approved" }], ["/hold/decide", { id: 1, project: "home", status: "go" }],
      ["/capture/reply", { card: 1, project: "home", by: "sam", text: "yes" }], ["/capture/ask", { card: 1, project: "home", by: "sam", text: "well" }],
      ["/policy", { capture: { home: "auto" }, autonomy: { home: 1 } }], ["/people", []], ["/capture/approve", { id: 1 }], ["/task/try-answer", { id: 1, ok: true }], ["/requests/answer", { card: 1, project: "home" }], ["/requests/redirect", { card: 1, project: "home" }]]) {
      const answer = await hub.send(hub[key], "POST", path, body);
      assert.equal(answer.status, 403, key + " " + path);
      assert.match(answer.body.error, /person|forbidden/, path);
    }
  }
  assert.equal((await hub.send(hub.phone, "POST", "/proposal/decide", { id, status: "approved" })).body.proposal.decidedBy, "ios-iphone");
  assert.equal((await hub.send(hub.owner, "POST", "/proposal/decide", { id: await file(), status: "denied" })).body.proposal.decidedBy, "sam");
  assert.equal((await hub.send(hub.seat, "POST", "/proposal/withdraw", { id: await file() })).status, 200, "taking your own back is not approving");
});

test("an agent's key makes no person's key and takes no name", async t => {
  const hub = await hubWith(t, { fleet: ["ops:home", "agent", "owner *"], other: ["glm:foreign", "agent", "write foreign"],
    duty: ["claude:trantor-duty", "agent", "write *"] });
  assert.equal((await hub.send(hub.owner, "POST", "/overseer/duty", { session: "claude:trantor-duty" })).status, 200);
  const attempt = async (key, invite, name, kind) => {
    const { body } = await hub.send(hub[key], "POST", "/invite", { scopes: [{ project: "home", role: "write" }], ...invite });
    return body.token ? (await hub.send(generate(), "POST", "/enroll", { name, kind, token: body.token })).status : body.error;
  };
  assert.equal(await attempt("fleet", {}, "phone", "human"), 403);
  assert.equal(await attempt("fleet", { kind: "human" }, "phone", "human"), "only a person can invite a person");
  for (const name of ["glm:foreign", "sam", "claude:trantor-duty"]) assert.equal(await attempt("fleet", { name, replace: true }, name, "agent"), 409, name);
  assert.equal((await hub.send(hub.other, "GET", "/inbox?session=glm%3Aforeign&since=0")).status, 200, "nobody lost a key");
  assert.equal(await attempt("fleet", {}, "kimi:home", "agent"), 200, "an agent that may invite still lets a seat in");
  assert.equal(await attempt("fleet", { name: "ops:home", replace: true }, "ops:home", "agent"), 200, "and passes its own name on");
  assert.equal(await attempt("owner", {}, "phone", "human"), 200);
});

test("an agent does not say who recorded a ticket", async t => {
  const hub = await hubWith(t, { seat: ["glm:home", "agent", "write home"], phone: ["kim", "human", "write home"] });
  assert.equal((await hub.send(hub.owner, "POST", "/people", [{ id: "p1", name: "Sam", roles: [], about: "", projects: [] }])).status, 200);
  assert.equal((await hub.send(hub.owner, "POST", "/policy", { capture: { home: "roster" } })).status, 200);
  const file = async (key, ticket) => (await hub.send(hub[key], "POST", "/task", { project: "home", title: "ticket", source: "capture",
    recorded_by: { name: "Sam" }, note: "capture:" + ticket + "\ntext" })).body.task;
  const agents = await file("seat", "s/1"), persons = await file("phone", "s/2");
  assert.deepEqual([agents.recorded_by.name, agents.needsApproval], ["glm:home", true]);
  assert.deepEqual([persons.recorded_by.name, persons.needsApproval], ["Sam", undefined]);
});

test("a session that enrolls itself gets write at most", async t => {
  const hub = await hubWith(t, {});
  const enroll = async fields => (await hub.send(generate(), "POST", "/enroll", fields)).body.scopes;
  const mine = [{ project: "home", role: "write" }];
  assert.deepEqual(await enroll({ name: "a:home", kind: "agent", scopes: [{ project: "home", role: "owner" }] }), mine);
  assert.deepEqual(await enroll({ name: "b:home", kind: "agent", role: "approver" }), mine);
  assert.deepEqual(await enroll({ name: "genesis:home", kind: "tool" }), mine);
  assert.deepEqual(await enroll({ name: "c:home", kind: "agent" }), mine);
  assert.deepEqual(await enroll({ name: "d:home", kind: "agent", role: "read" }), [{ project: "home", role: "read" }]);
  assert.deepEqual(await enroll({ name: "kim", kind: "human" }), [{ project: "*", role: "owner" }]);
});

test("who did it comes from the key, not from the body", async t => {
  const hub = await hubWith(t, { seat: ["glm:home", "agent", "write home"], phone: ["ios-iphone", "human", "approver *"] });
  const send = async (path, body, key = "seat") => {
    const answer = await hub.send(hub[key], "POST", path, { project: "home", by: "sam", ...body });
    assert.equal(answer.status, 200, path + " " + JSON.stringify(answer.body));
    return answer.body;
  };
  const opened = await send("/verify-gate", { claim: "it works" });
  assert.equal(opened.gate.by, "glm:home");
  assert.equal((await send("/verify-gate", { resolve: true, id: opened.gate.id, status: "verified" })).gate.resolvedBy, "glm:home");
  const { task } = await send("/task", { title: "work", note: "said by me" });
  await send("/task/update", { id: task.id, status: "doing", note: "started" });
  await send("/project", { brief: "what it is" });
  await send("/phase", { phase: "build", goal: "ship" });
  await send("/lesson", { text: "read the log first", scope: "global", role: "both" });
  await send("/handoff", { session: "mac:home", id: "h1", trigger: "manual" });
  const card = (await hub.send(hub.owner, "GET", "/card?id=" + task.id)).body;
  const { events } = (await hub.send(hub.owner, "GET", "/events?project=home&limit=100")).body;
  assert.ok(events.some(event => event.type === "handoff.written") && events.some(event => event.type === "verify.gate.resolved"));
  assert.deepEqual([card.task, ...card.task.log, ...card.task.history, ...events].filter(entry => entry.by !== "glm:home")
    .map(entry => [entry.type, entry.by]).filter(([, by]) => by === "sam" || by === "mac:home"), []);
  // a write that names nobody is signed all the same, and puts nobody among the sessions
  const nameless = (await hub.send(hub.owner, "POST", "/task", { project: "home", title: "no name" })).body.task;
  assert.deepEqual([nameless.by, nameless.history[0].by], ["sam", "sam"]);
  assert.equal((await hub.send(hub.owner, "POST", "/verify-gate", { project: "home", claim: "no name" })).body.gate.by, "sam");
  assert.equal((await hub.send(hub.owner, "POST", "/task/update", { id: nameless.id, status: "doing" })).body.task.history.at(-1).by, "sam");
  assert.equal((await hub.send(hub.owner, "GET", "/peers")).body.peers.some(peer => peer.session === "sam"), false);
  assert.equal((await hub.send(hub.seat, "POST", "/read", { project: "home", file: "a.mjs", session: "desktop-app" })).status, 403);
  assert.equal((await hub.send(hub.owner, "POST", "/read", { project: "home", file: "a.mjs", session: "desktop-app" })).status, 200);
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { askBroker, enrollRequest, signedPart } from "../../lib/enroll-broker/client.mjs";
import { createIssuer } from "../../lib/enroll-broker/issue.mjs";
import { signRequest } from "../../lib/identity.mjs";
import { drillEnv } from "../drill-env.mjs";
import { enrollWorld, seatKey } from "../lib/enroll-world.mjs";

const code = answer => { assert.equal(answer.ok, false, JSON.stringify(answer)); assert.equal(answer.token, undefined); return answer.code; };

test("a seat without an owner key gets in, with write on its one project", async t => {
  const w = await enrollWorld(t);
  const seat = seatKey("codex:demo");
  assert.deepEqual(await w.enroll(seat), { ok: true, reason: "enrolled" });
  const held = await w.held(seat);
  assert.deepEqual([held.identity.kind, held.identity.name, held.scopes], ["agent", "codex:demo", [{ project: "demo", role: "write" }]]);
  assert.equal((await w.enroll(seat)).reason, "already-enrolled");
  assert.equal((await w.call(seat, "GET", "/tasks?project=other")).status, 403);
  assert.equal((await w.call(seat, "POST", "/invite", { scopes: [{ project: "demo", role: "write" }] })).status, 403);
  assert.equal((await w.call(seat, "POST", "/policy", {})).status, 403);
  assert.equal((await w.enroll(seatKey("kimi-swap-0a1b2c3d:demo"))).ok, true, "a replacement during a swap has a name of its own");
});

test("the invite lasts five minutes, works once and only under its name", async t => {
  const w = await enrollWorld(t);
  const seat = seatKey("codex:demo"), thief = seatKey("codex:demo"), stranger = seatKey("kimi:demo");
  const invite = await askBroker(w.socket, enrollRequest(seat, "demo"));
  const left = invite.expiresAt - Date.now();
  assert.ok(left > 280_000 && left <= 300_000, String(left));
  const spend = (key, name, kind = "agent") => w.call(key, "POST", "/enroll", { name, kind, token: invite.token });
  assert.equal((await spend(stranger, "kimi:demo")).status, 409, "another name");
  assert.equal((await spend(stranger, "codex:demo", "human")).status, 403, "a person");
  assert.equal((await spend(seat, "codex:demo")).status, 200);
  assert.equal((await spend(thief, "codex:demo")).status, 403, "a second time");
});

test("a token spent by another key of the account gives that key no claim on the name", async t => {
  const w = await enrollWorld(t);
  const seat = seatKey("codex:demo"), other = seatKey("codex:demo");
  const { token } = await askBroker(w.socket, enrollRequest(seat, "demo"));
  assert.equal((await w.call(other, "POST", "/enroll", { name: "codex:demo", kind: "agent", token })).status, 200, "the hub binds the name, not the key");
  assert.deepEqual((await w.held(other)).scopes, [{ project: "demo", role: "write" }], "and no more than the seat would have had");
  assert.equal(code(await askBroker(w.socket, enrollRequest(seat, "demo"))), "name-taken");
});

test("nothing but a plain seat of a listed project is let in", async t => {
  const w = await enrollWorld(t, { broker: { seats: ["reviewer"] } });
  const seat = seatKey("codex:demo"), good = enrollRequest(seat, "demo");
  const ask = request => askBroker(w.socket, request);
  for (const extra of [{ role: "owner" }, { role: "approver" }, { scopes: [{ project: "*", role: "owner" }] }, { replace: true }, { ttlSec: 9e9 }]) {
    assert.equal(code(await ask({ ...good, ...extra })), "bad-request", JSON.stringify(extra));
  }
  for (const kind of ["human", "orch", "genesis", "tool"]) assert.equal(code(await ask(enrollRequest({ ...seat, kind }, "demo"))), "kind", kind);
  assert.equal(code(await ask(enrollRequest(seatKey("codex:secret"), "secret"))), "project");
  assert.equal(code(await ask(enrollRequest(seatKey("codex:*"), "*"))), "project");
  for (const name of ["codex:other", "codex", "sam", ":demo", "demo", "buildbox:demo", "claude-orch:demo", "codex-orch:demo", "hub:demo", "person:demo",
    "codex:x:demo", "codex-99999:demo", "Codex:demo", "codex\n:demo", "codex:demo ", "duty:demo", "human:demo"]) {
    assert.equal(code(await ask(enrollRequest(seatKey(name), "demo"))), "name", JSON.stringify(name));
  }
  assert.equal((await ask(enrollRequest(seatKey("reviewer:demo"), "demo"))).ok, true, "a name the owner listed");
});

test("the names of an orchestrator and of the duty seat stay out of reach", async t => {
  const w = await enrollWorld(t, { hubEnv: { RELAY_DUTY_SESSION: "glm:demo" } });
  const lead = seatKey("claude-2:demo");
  await w.takeAsOwner(lead);
  await w.call(lead, "POST", "/register", { session: lead.name, project: "demo", kind: "orch" });
  assert.equal(code(await askBroker(w.socket, enrollRequest(seatKey("claude-2:demo"), "demo"))), "orchestrator");
  assert.equal(code(await askBroker(w.socket, enrollRequest(seatKey("glm:demo"), "demo"))), "duty");
  assert.equal((await w.call(lead, "GET", "/tasks?project=demo")).status, 200, "the orchestrator keeps its key");
});

test("the caller has to hold the key it names, and an old request is worth nothing", async t => {
  const w = await enrollWorld(t);
  const seat = seatKey("codex:demo"), thief = seatKey("codex:demo"), good = enrollRequest(seat, "demo");
  assert.equal(code(await askBroker(w.socket, { ...enrollRequest(thief, "demo"), pubkey: seat.pubkey })), "proof");
  const { proof: _, ...named } = good;
  assert.equal(code(await askBroker(w.socket, { ...named, proof: signRequest(thief, signedPart(named)) })), "proof", "a good signature, but of another key");
  assert.equal(code(await askBroker(w.socket, { ...good, name: "kimi:demo" })), "proof");
  const forHub = signRequest(seat, { method: "POST", path: "/enroll", body: JSON.stringify({ name: seat.name }) });
  assert.equal(code(await askBroker(w.socket, { ...good, proof: forHub })), "proof", "a request to the hub is no request to the service");
  assert.equal((await askBroker(w.socket, good)).ok, true);
  assert.equal(code(await askBroker(w.socket, good)), "proof", "replayed");
});

test("a seat that lost its key gets its name back, also after the service restarted", async t => {
  const w = await enrollWorld(t);
  const first = seatKey("codex:demo"), second = seatKey("codex:demo"), third = seatKey("codex:demo");
  assert.equal((await w.enroll(first)).ok, true);
  assert.deepEqual(await w.enroll(second), { ok: true, reason: "enrolled" });
  assert.equal((await w.call(first, "GET", "/tasks?project=demo")).status, 401, "the old key ended");
  await w.restartBroker();
  assert.deepEqual(await w.enroll(third), { ok: true, reason: "enrolled" });
});

test("requests nobody spends don't push the key that holds the name off the list", async t => {
  const w = await enrollWorld(t, { broker: { limits: [{ ms: 60_000, name: 100, all: 100 }] } });
  assert.equal((await w.enroll(seatKey("codex:demo"))).ok, true);
  for (let i = 0; i < 9; i++) assert.equal((await askBroker(w.socket, enrollRequest(seatKey("codex:demo"), "demo"))).ok, true, "request " + i);
  assert.deepEqual(await w.enroll(seatKey("codex:demo")), { ok: true, reason: "enrolled" });
});

test("a full list drops names nobody uses before one that is in use", async t => {
  const w = await enrollWorld(t, { broker: { names: 3, limits: [{ ms: 60_000, name: 100, all: 100 }] } });
  assert.equal((await w.enroll(seatKey("codex:demo"))).ok, true);
  for (let i = 2; i < 8; i++) assert.equal((await askBroker(w.socket, enrollRequest(seatKey(`kimi-${i}:demo`), "demo"))).ok, true);
  assert.equal((await w.enroll(seatKey("glm-swap-0a1b2c3d:demo"))).ok, true);
  const listed = Object.keys(JSON.parse(readFileSync(join(w.settings.state, "issued.json"), "utf8")).names);
  assert.deepEqual(listed, ["codex:demo", "kimi-6:demo", "kimi-7:demo"], "a swap's name is never used again, so it takes no place");
  assert.deepEqual(await w.enroll(seatKey("codex:demo")), { ok: true, reason: "enrolled" });
});

test("a seat of another machine keeps its name, whether it was there first or came later", async t => {
  const w = await enrollWorld(t);
  const there = seatKey("codex:demo"), here = seatKey("codex:demo");
  await w.takeAsOwner(there);
  assert.deepEqual(await w.enroll(here), { ok: false, reason: "enroll-409" }, "never registered, so only the hub knows and refuses the invite");
  await w.call(there, "POST", "/register", { session: there.name, project: "demo", kind: "agent" });
  assert.deepEqual(await w.enroll(here), { ok: false, reason: "service-name-taken" });
  assert.equal((await w.call(there, "GET", "/tasks?project=demo")).status, 200);

  const mine = seatKey("kimi:demo"), moved = seatKey("kimi:demo");
  assert.equal((await w.enroll(mine)).ok, true);
  await w.takeAsOwner(moved);
  assert.equal((await w.enroll(mine)).reason, "service-name-taken", "the owner moved it away");
  assert.equal((await w.enroll(seatKey("kimi:demo"))).reason, "service-name-taken");
  assert.equal((await w.call(moved, "GET", "/tasks?project=demo")).status, 200);
});

test("an account that asks too often has to wait", async t => {
  const w = await enrollWorld(t, { broker: { limits: [{ ms: 60_000, name: 2, all: 3 }] } });
  const ask = name => askBroker(w.socket, enrollRequest(seatKey(name), "demo"));
  assert.equal((await ask("codex:demo")).ok, true);
  assert.equal((await ask("codex:demo")).ok, true);
  assert.equal(code(await ask("codex:demo")), "rate");
  assert.equal((await ask("kimi:demo")).ok, true);
  assert.equal(code(await ask("glm:demo")), "rate");
});

test("a request over the limit leaves nothing behind, and an unsigned one uses up nobody's share", async t => {
  const w = await enrollWorld(t);
  let at = Date.now();
  const issuer = createIssuer({ ...w.settings, limits: [{ ms: 1000, name: 1, all: 5 }] }, { now: () => at });
  const refused = (request, want) => assert.rejects(issuer.enroll(request), error => error.code === want, want);
  const first = enrollRequest(seatKey("codex:demo"), "demo"), waiting = enrollRequest(seatKey("codex:demo"), "demo");
  for (let i = 0; i < 3; i++) await refused({ ...first, proof: waiting.proof }, "proof");
  assert.ok((await issuer.enroll(first)).token);
  await refused(first, "proof");
  for (let i = 0; i < 3; i++) await refused(waiting, "rate");
  at += 1001;
  assert.ok((await issuer.enroll(waiting)).token, "it was never taken note of, so it is no replay");
});

test("neither the owner's key nor a token shows up in an answer or in the log", async t => {
  const w = await enrollWorld(t);
  const answer = await askBroker(w.socket, enrollRequest(seatKey("codex:demo"), "demo"));
  assert.deepEqual(Object.keys(answer).sort(), ["expiresAt", "ok", "token"]);
  await askBroker(w.socket, enrollRequest(seatKey("codex\nissued sam"), "demo"));
  const written = JSON.stringify(w.log);
  assert.match(written, /issued codex:demo/);
  for (const secret of [w.owner.privkey, answer.token]) assert.equal(written.includes(secret), false);
  assert.equal(JSON.stringify(answer).includes(w.owner.privkey), false);
  assert.equal(w.log.some(line => /issued sam/.test(line)), false, "a caller can't write lines of its own");
});

test("without the service, the hub or the owner's key a seat is just not enrolled", async t => {
  const w = await enrollWorld(t);
  const seat = seatKey("codex:demo");
  rmSync(join(w.settings.keys, "sam.json"));
  assert.deepEqual(await w.enroll(seat), { ok: false, reason: "service-owner-key" });
  await w.stopBroker();
  assert.deepEqual(await w.enroll(seat), { ok: false, reason: "service-unreachable" });
  await w.hub.stop();
  assert.deepEqual(await w.enroll(seat), { ok: false, reason: "hub-unreachable" });
});

test("when the hub is away the service says so and stays up", async t => {
  const w = await enrollWorld(t);
  await w.hub.stop();
  assert.equal(code(await askBroker(w.socket, enrollRequest(seatKey("codex:demo"), "demo"))), "hub-unreachable");
  assert.equal(code(await askBroker(w.socket, enrollRequest(seatKey("kimi:demo"), "demo"))), "hub-unreachable");
});

test("an orchestrator started in the seats' account stays out and nobody is told to fetch an owner key", async t => {
  const w = await enrollWorld(t);
  const project = join(w.dir, "demo");
  mkdirSync(project);
  const env = drillEnv({ HOME: w.dir, AGENT_BUS_DIR: w.seatBus, CLAUDE_PROJECT_DIR: project, RELAY_SESSION: "buildbox:demo", RELAY_PROJECT: "demo", RELAY_URL: w.hub.base,
    TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_NO_UPDATE_NOTIFY: "1", TRANTOR_NO_BALANCE_CHECK: "1" });
  const out = await new Promise(resolve => {
    let text = "";
    const hook = spawn(process.execPath, [fileURLToPath(new URL("../../hooks/sessionstart.mjs", import.meta.url))], { env, stdio: ["pipe", "pipe", "ignore"] });
    hook.stdout.setEncoding("utf8").on("data", part => { text += part; });
    hook.on("close", () => resolve(text));
    hook.stdin.end('{"source":"startup"}');
  });
  assert.match(out, /service-name/);
  assert.match(out, /enroll-service status/);
  assert.doesNotMatch(out, /owner key/);
});

test("with the socket set an owner key in the same account is left alone", async t => {
  const w = await enrollWorld(t);
  process.env.AGENT_BUS_DIR = w.ownerBus;
  process.env.RELAY_OWNER_IDENTITY = "sam";
  t.after(() => { delete process.env.RELAY_OWNER_IDENTITY; });
  writeFileSync(join(w.ownerBus, "config.json"), JSON.stringify({ enrollSocket: w.socket }));
  await w.stopBroker();
  assert.deepEqual(await w.enroll(seatKey("codex:demo")), { ok: false, reason: "service-unreachable" });
  writeFileSync(join(w.ownerBus, "config.json"), "{}");
  assert.deepEqual(await w.enroll(seatKey("codex:demo")), { ok: true, reason: "enrolled" }, "without it nothing changed");
});

#!/usr/bin/env node
// #17933: what waits on a person is stored once and ends once. Two hubs' worth of drills over the real routes.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { scrubIdentityEnv } from "../drill-env.mjs";
import { loadOrCreate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { eventually } from "../lib/waits.mjs";

scrubIdentityEnv();
const dir = mkdtempSync(join(tmpdir(), "stored-requests-"));
const busDir = join(dir, ".agent-bus");
mkdirSync(busDir, { recursive: true });
Object.assign(process.env, { HOME: dir, AGENT_BUS_DIR: busDir });
const project = "rq", ORCH = "mac:rq", SEAT = "codex:rq";
let hub, owner, orch, seat, phone, writer;

async function call(identity, method, path, payload) {
  const body = payload && JSON.stringify(payload);
  const res = await fetch(hub.base + path, { method, body,
    headers: { "content-type": "application/json", ...signRequest(identity, { method, path, body }) } });
  return { status: res.status, json: await res.json() };
}
const post = (who, path, payload) => call(who, "POST", path, payload);
async function ok(who, path, payload) {
  const res = await post(who, path, payload);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json;
}
const list = async (query = "", who = orch) => (await call(who, "GET", `/person-requests?project=${project}${query}`)).json.requests;
const stored = async id => (await list(`&id=${id}`))[0];
const settle = (who, payload) => post(who, "/person-requests/answer", payload);
const card = async id => (await call(orch, "GET", `/card?project=${project}&id=${id}`)).json.task;
const inbox = async (who, session) => (await call(who, "GET", `/inbox?session=${encodeURIComponent(session)}&since=0&peek=1`)).json.messages;
const asked = async id => (await inbox(owner, "operator")).find(m => m.id === id).inboxQuestion;

async function enroll(name, { kind = "agent", role = "write", scope = project, register = null } = {}) {
  const identity = loadOrCreate(name, kind);
  const { token } = await ok(owner, "/invite", { scopes: [{ project: scope, role }], ttlSec: 600, kind });
  await ok(identity, "/enroll", { token, name, kind });
  if (register) await ok(identity, "/register", { session: name, project, ...register });
  return identity;
}
const boot = () => startTestHub({ dir, env: { AGENT_BUS_DIR: busDir, RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_OVERSEER_TICK_MS: "600000" } });

before(async () => {
  hub = await boot();
  owner = loadOrCreate("operator", "human");
  await ok(owner, "/enroll", { name: "operator", kind: "human" });
  await ok(owner, "/register", { session: "operator", project, kind: "human" });
  orch = await enroll(ORCH, { register: { kind: "orch" } });
  seat = await enroll(SEAT, { register: { kind: "agent", persona: "codex", agent: "codex", adapterVersion: "1", role: "seat" } });
  phone = await enroll("phone", { kind: "human", role: "approver", scope: "*" });
  writer = await enroll("writer", { kind: "human" });
});
after(async () => { await hub?.stop(); rmSync(dir, { recursive: true, force: true }); });

const make = async (extra = {}) => (await ok(orch, "/task", { project, title: "work", by: ORCH, assignee: SEAT, status: "doing", ...extra })).task;
async function ask(id, words, extra = {}) {
  const sent = await ok(seat, "/send", { from: SEAT, to: "owner", project, kind: "ask", text: `❓ ask on #${id}: ${words}`, ...extra });
  return { message: sent.id, request: (await list("&type=question")).find(row => row.ref === sent.id) };
}

test("a question stays open through card moves, a newer question and a closed card, and ends with the answer", async () => {
  const t = await make();
  const first = await ask(t.id, "Red or blue?", { options: ["Red", "Blue"] });
  assert.deepEqual({ ...first.request, id: 0, askedAt: 0 }, { id: 0, type: "question", ref: first.message, project, card: t.id, asker: SEAT, to: "owner",
    input: { text: `❓ ask on #${t.id}: Red or blue?` }, options: ["Red", "Blue"], state: "open", outcome: null, by: "", at: null, askedAt: 0 });
  for (const status of ["doing", "todo", "doing"]) await ok(orch, "/task/update", { id: t.id, status, by: ORCH });
  const second = await ask(t.id, "And how large?");
  await ok(orch, "/task/update", { id: t.id, status: "done", by: ORCH, note: "Drill: looked at it" });
  assert.equal((await asked(first.message)).state, "open");
  assert.equal((await asked(second.message)).state, "open");
  await ok(phone, "/send", { from: "phone", to: SEAT, project, kind: "delivery", re: first.message, text: "Blue" });
  const row = await stored(first.request.id);
  assert.deepEqual([row.state, row.outcome.text, row.by], ["answered", "Blue", "phone"]);
  assert.deepEqual(await asked(first.message), { state: "resolved", reason: "Answered" });
  assert.equal((await asked(second.message)).state, "open", "the other question still waits");
});

test("a second answer is refused with who answered, the same one again is a repeat, a receipt is no answer", async () => {
  const t = await make();
  const { message, request } = await ask(t.id, "Ship it?");
  const reply = (who, from, text, extra = {}) => post(who, "/send", { from, to: SEAT, project, kind: "delivery", re: message, text, ...extra });
  await reply(phone, "phone", "seen", { kind: "receipt" });
  assert.equal((await stored(request.id)).state, "open");
  const [one, two] = await Promise.all([reply(phone, "phone", "Yes"), reply(owner, "operator", "No")]);
  assert.deepEqual([one.status, two.status].sort(), [200, 409]);
  const winner = one.status === 200 ? "phone" : "operator";
  assert.match((one.status === 409 ? one : two).json.error, new RegExp(`already answered by ${winner}`));
  const again = winner === "phone" ? await reply(phone, "phone", "Yes") : await reply(owner, "operator", "No");
  assert.equal(again.json.deduped, true);
  assert.equal((await inbox(seat, SEAT)).filter(m => m.re === message && m.kind === "delivery").length, 1);
  assert.equal((await reply(phone, "phone", "One more thing", { re: undefined })).status, 200);
  assert.equal((await card(t.id)).status, "doing", "the answer puts the card back to work");
});

test("the answer route answers, declines and withdraws a question once", async () => {
  const t = await make();
  const yes = (await ask(t.id, "One?")).request, no = (await ask(t.id, "Two?")).request, off = (await ask(t.id, "Three?")).request;
  assert.equal((await settle(phone, { id: yes.id, state: "maybe" })).status, 400);
  assert.equal((await settle(phone, { id: yes.id, state: "answered", text: " " })).status, 400);
  assert.equal((await settle(seat, { id: yes.id, state: "answered", text: "mine" })).status, 409);
  assert.equal((await settle(phone, { id: yes.id, state: "answered", text: "Go" })).json.request.outcome.text, "Go");
  assert.equal((await settle(owner, { id: yes.id, state: "answered", text: "Stop" })).status, 409);
  assert.equal((await settle(phone, { id: no.id, state: "declined", text: "not now" })).json.request.state, "declined");
  assert.ok((await inbox(seat, SEAT)).some(m => m.re === no.ref && m.text === "Declined. not now"));
  assert.equal((await settle(phone, { id: off.id, state: "withdrawn" })).status, 403);
  assert.equal((await settle(seat, { id: off.id, state: "withdrawn", text: "found it" })).json.request.state, "withdrawn");
  assert.deepEqual(await asked(off.ref), { state: "resolved", reason: "found it" });
  assert.equal((await settle(phone, { id: off.id, state: "answered", text: "late" })).status, 409);
  assert.equal((await settle(phone, { id: 999999, state: "answered", text: "x" })).status, 404);
});

test("a try is one request: replaced and left tries are withdrawn, and only an approver person answers", async () => {
  const tryIt = { what: "Open the board", lookFor: "One line" };
  const t = await make({ status: "testing", tryIt });
  const [first] = await list(`&type=try&card=${t.id}`);
  assert.deepEqual([first.ref, first.input, first.asker], [t.tryIt.id, tryIt, ORCH]);
  await ok(orch, "/task/update", { id: t.id, by: ORCH, tryIt: { ...tryIt, build: "22" } });
  assert.equal((await stored(first.id)).state, "withdrawn");
  const [next] = await list(`&type=try&card=${t.id}`);
  for (const who of [seat, orch, writer]) assert.equal((await settle(who, { id: next.id, state: "answered" })).status, 403);
  assert.equal((await settle(phone, { id: next.id, state: "declined" })).status, 400, "not right needs words");
  assert.equal((await settle(phone, { id: next.id, state: "declined", text: "cut off" })).status, 200);
  assert.deepEqual([(await card(t.id)).tryAnswer.ok, "tryIt" in await card(t.id)], [false, false]);
  assert.equal((await post(phone, "/task/try-answer", { id: t.id, ok: true, tryId: next.ref })).status, 409);
  await ok(orch, "/task/update", { id: t.id, by: ORCH, tryIt });
  const [last] = await list(`&type=try&card=${t.id}`);
  await ok(orch, "/task/update", { id: t.id, by: ORCH, status: "doing" });
  assert.equal((await stored(last.id)).state, "withdrawn");
});

const bound = scope => ({ session: SEAT, project, scope, condition: "after review", exclusions: "no deletion", key: "deploy.staging" });
const grants = async () => (await call(seat, "GET", `/grants?project=${project}`)).json.grants;

test("an approval can end at a date, and without one it holds", async () => {
  const forever = (await ok(seat, "/propose", bound("read the logs"))).proposal;
  const short = (await ok(seat, "/propose", bound("deploy staging"))).proposal;
  const row = (await list("&type=proposal")).find(r => r.ref === short.id);
  assert.equal((await settle(writer, { id: row.id, state: "answered" })).status, 403);
  assert.equal((await settle(seat, { id: row.id, state: "answered" })).status, 403);
  for (const until of [Date.now() - 1, "soon", ""]) assert.equal((await settle(phone, { id: row.id, state: "answered", until })).status, 400);
  assert.equal((await post(phone, "/proposal/decide", { id: short.id, status: "denied", until: Date.now() + 60_000 })).status, 400);
  await ok(phone, "/proposal/decide", { id: forever.id, status: "approved" });
  const until = Date.now() + 1500;
  assert.equal((await settle(phone, { id: row.id, state: "answered", until: new Date(until).toISOString() })).json.request.outcome.until, until);
  assert.equal((await settle(phone, { id: row.id, state: "declined" })).status, 409);
  const active = await grants();
  assert.equal(active.find(g => g.id === short.id)?.until ?? until, until);
  assert.equal("until" in active.find(g => g.id === forever.id), false);
  await eventually(async () => !(await grants()).some(g => g.id === short.id), "the grant with an end date to end");
  assert.ok((await grants()).some(g => g.id === forever.id));
});

test("a withdrawn or denied proposal ends its request", async () => {
  const mine = (await ok(seat, "/propose", bound("one"))).proposal, other = (await ok(seat, "/propose", bound("two"))).proposal;
  const rows = await list("&type=proposal");
  await ok(seat, "/proposal/withdraw", { id: mine.id });
  await ok(phone, "/proposal/decide", { id: other.id, status: "denied", note: "no" });
  assert.equal((await stored(rows.find(r => r.ref === mine.id).id)).state, "withdrawn");
  assert.equal((await stored(rows.find(r => r.ref === other.id).id)).state, "declined");
});

test("a waiting ticket and a file hold are requests, decided by an approver", async () => {
  await ok(owner, "/policy", { capture: { [project]: "ask" }, autonomy: { [project]: 3 } });
  const ticket = async n => (await ok(orch, "/task", { project, title: "Ticket", source: "capture", note: `capture:rq/${n}`, by: ORCH, recorded_by: { name: "Sam" } })).task;
  const kept = await ticket(1), gone = await ticket(2);
  const [a, b] = await list("&type=approval");
  assert.deepEqual([a.card, b.card], [kept.id, gone.id]);
  assert.equal((await settle(seat, { id: a.id, state: "answered" })).status, 403);
  assert.equal((await settle(phone, { id: a.id, state: "declined" })).status, 400);
  assert.equal((await settle(phone, { id: a.id, state: "answered" })).json.request.by, "phone");
  assert.equal((await card(kept.id)).approvedBy, "phone");
  await ok(orch, "/task/update", { id: gone.id, delete: true, by: ORCH });
  assert.equal((await stored(b.id)).state, "withdrawn");

  await ok(orch, "/claim", { project, session: ORCH, file: "a.mjs" });
  const { hold } = await ok(seat, "/claim", { project, session: SEAT, file: "a.mjs" });
  const [row] = await list("&type=hold");
  assert.deepEqual([row.ref, row.input.file, row.asker], [hold.id, "a.mjs", SEAT]);
  assert.equal((await settle(writer, { id: row.id, state: "answered" })).status, 403);
  assert.equal((await settle(phone, { id: row.id, state: "declined" })).json.request.state, "declined");
  assert.equal((await post(phone, "/hold/decide", { id: hold.id, status: "go" })).status, 409);
});

test("a question to a person is answered by the owner, and its request card closes with it", async () => {
  await ok(owner, "/people", { people: [{ id: "sam", name: "Sam", roles: [], about: "", projects: [project] }] });
  const t = await make();
  const send = words => ok(seat, "/send", { from: SEAT, to: "person:sam", project, kind: "ask", text: `❓ ask on #${t.id}: ${words}` });
  const one = await send("Which font?"), two = await send("Which size?");
  const rows = await list("&type=question");
  const row = rows.find(r => r.ref === one.id), other = rows.find(r => r.ref === two.id);
  assert.deepEqual([row.to, row.card, row.input.request], ["person:sam", t.id, one.request]);
  assert.equal((await settle(phone, { id: row.id, state: "answered", text: "Serif" })).status, 403);
  assert.equal((await settle(owner, { id: row.id, state: "answered", text: "Serif" })).json.request.state, "answered");
  assert.equal((await card(one.request)).status, "done");
  assert.equal((await settle(seat, { id: other.id, state: "withdrawn" })).status, 200);
  assert.equal((await card(two.request)).status, "done");
});

test("a question moves with its seat, and the answer to the new seat ends it", async () => {
  const next = "glm:rq", t = await make();
  await enroll(next, { register: { kind: "agent", persona: "glm", agent: "glm", adapterVersion: "1", role: "seat" } });
  const { message, request } = await ask(t.id, "Keep the cache?");
  await ok(owner, "/contracts/transfer", { from: SEAT, to: next, project, readySession: next, heldAsk: message });
  assert.equal((await stored(request.id)).asker, next);
  await ok(phone, "/send", { from: "phone", to: next, project, kind: "delivery", re: message, text: "Keep it" });
  assert.equal((await stored(request.id)).state, "answered");
});

test("only readers of the project see its requests, and they survive a restart", async () => {
  const outsider = await enroll("codex:elsewhere", { scope: "elsewhere" });
  assert.equal((await call(outsider, "GET", `/person-requests?project=${project}`)).status, 403);
  assert.deepEqual((await call(outsider, "GET", "/person-requests?state=all")).json.requests, []);
  const before = await list("&state=all");
  assert.ok(before.length > 10);
  await eventually(() => JSON.parse(readFileSync(join(dir, "bus.json"), "utf8")).requests?.length === before.length
    && JSON.stringify(JSON.parse(readFileSync(join(dir, "bus.json"), "utf8")).requests) === JSON.stringify(before), "the hub to save its requests");
  await hub.stop(); hub = await boot();
  assert.deepEqual(await list("&state=all"), before);
});

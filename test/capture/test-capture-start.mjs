import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { generate, signRequest } from "../../lib/identity.mjs";
import { freezeClock } from "../lib/freeze-clock.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

// #17663: a real hub on a clock the test can move. Bodies match what the hooks, the capture CLI and
// the desktop relay post; the hooks send no machine unless a machineLabel is configured.
const root = new URL("../../.agent-bus-out/", import.meta.url).pathname;
mkdirSync(root, { recursive: true });
const MINUTE = 60_000;
const HOST = "Office-Mac";
const LABEL = "office-mac";
const CLOCK = `import { readFileSync } from "node:fs";
const real = Date.now;
Date.now = () => { try { return real() + Number(readFileSync(process.env.TEST_CLOCK, "utf8")); } catch { return real(); } };`;

async function until(read, message) {
  for (let i = 0; i < 100; i++) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`timed out: ${message}`);
}
// Several reconcile ticks, for asserting that nothing happens.
const ticks = () => new Promise(resolve => setTimeout(resolve, 400));

async function fixture(t, { config, session = true } = {}) {
  const dir = mkdtempSync(root + "capture-start-");
  mkdirSync(join(dir, ".agent-bus"), { recursive: true });
  if (config) writeFileSync(join(dir, ".agent-bus", "config.json"), JSON.stringify(config));
  writeFileSync(join(dir, "clock.mjs"), CLOCK);
  let offset = 0;
  // Renamed into place: the hub must never read a half-written clock and jump back in time.
  const setClock = () => { writeFileSync(join(dir, "next"), String(offset)); renameSync(join(dir, "next"), join(dir, "offset")); };
  setClock();
  const boot = () => startTestHub({ dir, env: { RELAY_AUTH: "warn", RELAY_ENROLL: "tofu", TEST_CLOCK: join(dir, "offset"), AGENT_BUS_DIR: join(dir, ".agent-bus"),
    NODE_OPTIONS: `--import=${pathToFileURL(join(dir, "clock.mjs")).href}`,
    RELAY_CAPTURE_TICK_MS: "50", RELAY_PROMPT_SWEEP_MS: "50" } });
  let hub = await boot();
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  const call = async (path, payload) => {
    const response = await fetch(hub.base + path, payload === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    return { status: response.status, body: await response.json() };
  };
  const api = async (path, payload) => {
    const { status, body } = await call(path, payload);
    assert.equal(status, 200, `${path} ${JSON.stringify(body)}`);
    return body;
  };
  const owner = generate();
  const signed = async (path, payload) => {
    const body = JSON.stringify(payload);
    const thaw = freezeClock(Date.now() + offset);
    const headers = signRequest(owner, { method: "POST", path, body });
    thaw();
    const response = await fetch(hub.base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
    assert.equal(response.status, 200, `${path} ${await response.text()}`);
  };
  const beat = project => api("/register", { session: `${HOST}:${project}`, project, gitRoot: `/Users/alice/development/${project}`,
    llm: "claude", model: "claude-opus-5-6", hookVersion: "2.1.144", kind: "orch" });
  // Minutes pass one at a time so heartbeats arrive as they do from a Mac that is awake.
  const pass = async (minutes, awake = []) => {
    for (let i = 0; i < minutes; i++) {
      offset += MINUTE; setClock();
      for (const project of awake) await beat(project);
    }
    await ticks();
  };
  const jump = async minutes => { offset += minutes * MINUTE; setClock(); await ticks(); };
  const ticket = async n => (await api("/task", { project: "demo", by: "sam", title: `Ticket ${n}`, source: "capture",
    recorded_by: { name: "Sam", email: "sam@example.com" }, machine: HOST, drill: "Reproduce the steps.",
    note: `capture:session-1/${n}\nThe button does nothing.\n\nBundle: /tmp/bundle\nDrill: Reproduce the steps.` })).task.id;
  const events = async type => (await api(`/events?type=${type}&project=demo&limit=2000`)).events;
  const starts = async () => (await api("/session/prompts?project=demo")).prompts.filter(p => p.action === "start");
  // Time keeps passing on a real Mac. A busy machine can miss the ticks inside a pass and see the
  // absence late, so the settle time must still be able to run out while this waits.
  let polls = 0;
  const queued = () => until(async () => {
    if (++polls % 10 === 0) { offset += MINUTE; setClock(); await beat("other"); }
    return (await starts()).find(p => p.status === "queued");
  }, "a queued start");
  const claim = row => api("/session/prompt/claim", { id: row.id, host: "sam", machine: LABEL });
  const ack = (row, outcome, error = null) => api("/session/prompt/ack", { outcome, output: error ?? "herdr:w1/p1", error, id: row.id, host: "sam" });
  const requests = async () => (await api("/requests")).requests.filter(row => row.project === "demo");
  const wakes = async () => (await api(`/inbox?session=${HOST}:demo&since=0`)).messages.filter(m => m.text.startsWith("Capture tickets approved"));
  const restart = async () => {
    const saved = () => JSON.parse(readFileSync(join(dir, "bus.json"), "utf8"));
    await until(() => { try { return saved().projectMeta.demo.captureSession; } catch { return null; } }, "state on disk");
    await new Promise(resolve => setTimeout(resolve, 1500));
    await hub.stop(); hub = await boot();
  };
  await signed("/enroll", { name: "sam", kind: "human", scopes: [{ project: "*", role: "owner" }] });
  await api("/people", { people: [{ id: "sam", name: "Sam", roles: ["owner"], projects: [], about: "" }] });
  await api("/policy", { capture: { demo: "auto" } });
  if (session) await beat("demo");
  return { api, call, signed, beat, pass, jump, ticket, events, starts, queued, claim, ack, requests, wakes, restart };
}

test("a missing session is started, announced once, and handed its tickets", async t => {
  const hub = await fixture(t);
  const first = await hub.ticket(1);
  const second = await hub.ticket(2);
  await hub.pass(5, ["other"]);
  await hub.jump(0.1);
  assert.deepEqual(await hub.starts(), [], "the session gets a settle time first");
  await hub.pass(2, ["other"]);
  const row = await hub.queued();
  assert.deepEqual({ machine: row.machine, by: row.by, existing: row.existing, permissions: row.permissions, kind: row.kind, text: row.text },
    { machine: LABEL, by: "hub:capture", existing: true, permissions: "ask", kind: "crew", text: "open demo" });
  assert.equal(row.ownPermissions, true, "the project's saved permission level applies");
  await hub.claim(row);
  await hub.ack(row, "done");
  assert.equal((await hub.events("capture.session_started")).length, 0, "an open window is not yet a session");
  await hub.beat("demo");
  const [notice] = await until(async () => { const rows = await hub.events("capture.session_started"); return rows.length && rows; }, "a notice");
  assert.equal(notice.text, `Started demo for Capture #${first}, #${second}.`);
  assert.match((await hub.wakes()).at(-1).text, new RegExp(`#${first}, #${second}\\.`));
  assert.equal((await hub.events("capture.session_needed")).length, 0);
  assert.deepEqual(await hub.requests(), []);

  // The same tickets losing the session again soon after are left alone, and nothing is said.
  await hub.pass(8, ["other"]);
  await hub.beat("demo");
  await hub.pass(8, ["other"]);
  assert.equal((await hub.starts()).length, 1);
  assert.equal((await hub.events("capture.session_started")).length, 1);
  assert.equal((await hub.events("capture.session_needed")).length, 0);
  // Later it is started again, and that is announced as well.
  await hub.pass(25, ["other"]);
  // Nobody claims it here, so a retry of the same start may already be on the list.
  assert.ok((await hub.starts()).length >= 2);
});

test("a sleeping Mac gets no start, and its own session coming back needs none", async t => {
  const hub = await fixture(t);
  await hub.ticket(1);
  await hub.jump(6);
  await hub.jump(120);
  assert.deepEqual(await hub.starts(), []);
  await hub.beat("other");
  await ticks();
  assert.deepEqual(await hub.starts(), [], "the Mac just woke");
  await hub.pass(1, ["other"]);
  await hub.beat("demo");
  await hub.pass(3, ["other", "demo"]);
  assert.deepEqual(await hub.starts(), []);
  assert.equal((await hub.events("capture.session_started")).length + (await hub.events("capture.session_needed")).length, 0);

  // This time the session does not come back with the Mac.
  await hub.jump(120);
  await hub.pass(3, ["other"]);
  assert.equal((await hub.queued()).machine, LABEL);
});

test("an unclaimed start expires quietly and is retried, never two at once", async t => {
  const hub = await fixture(t);
  await hub.ticket(1);
  await hub.pass(7, ["other"]);
  const first = await hub.queued();
  await hub.ticket(2);
  await hub.pass(1, ["other"]);
  assert.equal((await hub.starts()).length, 1, "one queued start per project");
  await hub.pass(2, ["other"]);
  assert.equal((await hub.starts()).find(p => p.id === first.id).status, "expired");
  assert.equal((await hub.starts()).length, 1, "the retry waits");
  await hub.pass(5, ["other"]);
  const second = await hub.queued();
  assert.equal((await hub.starts()).length, 2);
  await hub.claim(second);
  await hub.pass(2, ["other"]);
  assert.equal((await hub.starts()).length, 2, "no start beside a claimed one");
  assert.equal((await hub.events("capture.session_needed")).length, 0);
  assert.deepEqual(await hub.requests(), []);
  await hub.beat("demo");
  await ticks();
  assert.equal((await hub.events("capture.session_started")).length, 1, "a session that reports before the ack counts");
});

test("a failure is told once and keeps one request, reopened for the same tickets", async t => {
  const hub = await fixture(t);
  const id = await hub.ticket(1);
  await hub.pass(7, ["other"]);
  const reason = "Project demo is not registered on this Mac";
  let row = await hub.queued();
  await hub.claim(row);
  await hub.ack(row, "failed", reason);
  const text = `Could not start demo for Capture #${id}: ${reason}.`;
  const [notice] = await until(async () => { const rows = await hub.events("capture.session_needed"); return rows.length && rows; }, "a notice");
  assert.equal(notice.text, text);
  let [request, ...rest] = await hub.requests();
  assert.deepEqual([request.id, request.title, request.status, request.card, rest.length], [notice.request, text, "todo", id, 0]);
  assert.equal((await hub.api(`/capture/status?project=demo&cards=${id}`)).cards[0].waiting_request, request.id);

  // A silent retry an hour later fails the same way.
  await hub.jump(61);
  await hub.pass(4, ["other"]);
  row = await hub.queued();
  await hub.claim(row);
  await hub.ack(row, "failed", reason);
  await ticks();
  assert.equal((await hub.events("capture.session_needed")).length, 1);

  await hub.beat("demo");
  await ticks();
  assert.equal((await hub.requests())[0].status, "done", "a session closes the request");
  await hub.pass(8, ["other"]);
  row = await hub.queued();
  await hub.claim(row);
  await hub.ack(row, "failed", reason);
  await until(async () => (await hub.events("capture.session_needed")).length === 2, "the next episode's notice");
  [request, ...rest] = await hub.requests();
  assert.deepEqual([request.id, request.status, rest.length], [notice.request, "todo", 0], "reopened, not refiled");
  assert.ok(request.open_question);

  await hub.api("/task/update", { id, status: "done", by: "operator" });
  await ticks();
  assert.equal((await hub.requests())[0].status, "done", "finished tickets close the request");
});

test("a window that opens without a session is reported as a failure", async t => {
  const hub = await fixture(t);
  await hub.ticket(1);
  await hub.pass(7, ["other"]);
  const row = await hub.queued();
  await hub.claim(row);
  await hub.ack(row, "done");
  await hub.pass(9, ["other"]);
  assert.equal((await hub.events("capture.session_needed")).length, 0);
  await hub.pass(2, ["other"]);
  assert.match((await hub.events("capture.session_needed"))[0].text, /no session reported in\.$/);
});

test("the episode survives a hub restart", async t => {
  const hub = await fixture(t);
  await hub.ticket(1);
  await hub.pass(7, ["other"]);
  const row = await hub.queued();
  await hub.claim(row);
  await hub.restart();
  await hub.beat("other");
  await ticks();
  assert.equal((await hub.starts()).length, 1);
  await hub.ack(row, "failed", "spawn failed");
  await ticks();
  await hub.restart();
  await hub.pass(2, ["other"]);
  assert.equal((await hub.starts()).length, 1);
  assert.equal((await hub.events("capture.session_needed")).length, 1);
  assert.equal((await hub.requests()).length, 1);
});

test("a deleted project keeps no start and no request", async t => {
  const hub = await fixture(t);
  await hub.ticket(1);
  await hub.pass(7, ["other"]);
  const row = await hub.queued();
  await hub.api("/project/delete", { project: "demo" });
  await ticks();
  assert.equal((await hub.starts()).find(p => p.id === row.id).status, "cancelled");
  assert.equal((await hub.call("/session/prompt/claim", { id: row.id, host: "sam", machine: LABEL })).status, 409);
  await hub.pass(5, ["other"]);
  assert.equal((await hub.starts()).length, 1);
  assert.deepEqual(await hub.requests(), []);
});

test("a cancelled start is not queued again until a new ticket arrives", async t => {
  const hub = await fixture(t);
  await hub.ticket(1);
  await hub.pass(7, ["other"]);
  await hub.api("/session/prompt/cancel", { id: (await hub.queued()).id });
  await hub.pass(70, ["other"]);
  assert.equal((await hub.starts()).length, 1);
  assert.deepEqual(await hub.requests(), []);
  await hub.ticket(2);
  await hub.queued();
});

test("a project frozen in the hub's config is left alone", async t => {
  const hub = await fixture(t, { config: { frozenProjects: ["demo"] } });
  await hub.ticket(1);
  await hub.pass(10, ["other"]);
  assert.deepEqual(await hub.starts(), []);
  assert.deepEqual(await hub.requests(), []);
});

test("a project with no session of its own starts where its checkout is", async t => {
  const hub = await fixture(t, { session: false });
  const roster = projects => hub.signed("/crew/roster", { machine: LABEL, seats: [], projects });
  const id = await hub.ticket(1);
  await roster(["other"]);
  await hub.pass(3, ["other"]);
  assert.deepEqual(await hub.starts(), [], "that Mac does not have the project");
  assert.equal((await hub.events("capture.session_needed"))[0].text,
    `Could not start demo for Capture #${id}: no machine is known for this project.`);
  assert.equal((await hub.requests()).length, 1);
  await roster(["demo", "other"]);
  const row = await hub.queued();
  assert.equal(row.machine, LABEL);
  await hub.claim(row);
  await hub.ack(row, "done");
  await hub.beat("demo");
  await ticks();
  assert.equal((await hub.requests())[0].status, "done");
  assert.equal((await hub.events("capture.session_started")).length, 1);
});

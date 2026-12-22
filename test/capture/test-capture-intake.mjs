import { drillEnv } from "../drill-env.mjs";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { startTestHub } from "../lib/test-hub.mjs";
import { validateCapture } from "../../lib/capture/bundle.mjs";
import { handoffIntake } from "../../lib/capture/handoff.mjs";
import { INTAKE_PROMPT, INTAKE_TTL, addIntakeTicket, emptyIntake, markFiled, normalizeIntake } from "../../lib/capture/intake-state.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "capture-intake-"));
const dev = join(dir, "projects");
const checkout = join(dev, "demo");
mkdirSync(checkout, { recursive: true });
execFileSync("git", ["init", "-q", checkout]);
const fixtures = join(dir, "fixtures");
mkdirSync(fixtures);
execFileSync("tar", ["-xzf", join(root, "test/fixtures/capture/1eee291.tar.gz"), "-C", fixtures]);
const original = join(fixtures, "fixtures/one-hour");
const read = path => JSON.parse(readFileSync(path, "utf8"));
const env = drillEnv({ HOME: dir, TRANTOR_DEV_ROOT: dev, RELAY_HOST_ID: "capture-test", RELAY_SESSION: "capture-test:demo", TRANTOR_NO_UPDATE_CHECK: "1" });
let hub;
let checks = 0;
function check(name, fn) { fn(); checks++; console.log(`ok ${checks} - ${name}`); }
// `project` undefined leaves session.json as an older Capture wrote it.
function bundle(name, { extra = false, project, recorded_by } = {}) {
  const path = join(dir, name);
  cpSync(original, path, { recursive: true });
  const session = read(join(path, "session.json")); session.id = name;
  if (recorded_by) session.recorded_by = recorded_by;
  if (project !== undefined) session.project = project;
  writeFileSync(join(path, "session.json"), JSON.stringify(session));
  const ticket = readFileSync(join(path, "tickets/1.md"), "utf8").replace("one-hour/1", `${name}/1`);
  writeFileSync(join(path, "tickets/1.md"), ticket);
  if (extra) writeFileSync(join(path, "tickets/2.md"), ticket.replace(`${name}/1`, `${name}/2`));
  return path;
}
async function call(path, payload, base = hub.base) {
  const response = await fetch(`${base}${path}`, payload === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  return { status: response.status, body: await response.json() };
}
async function api(path, payload) {
  const { status, body } = await call(path, payload);
  assert.equal(status, 200, JSON.stringify(body));
  return body;
}
async function cli(args, url = hub.base, overrides = {}) {
  const proc = spawn(process.execPath, [join(root, "bin/cli.mjs"), ...args, "--json"], { cwd: root, env: { ...env, RELAY_URL: url, ...overrides }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  proc.stdout.on("data", chunk => { stdout += chunk; });
  proc.stderr.on("data", chunk => { stderr += chunk; });
  const [code] = await once(proc, "exit");
  assert.ok(stdout.trim(), stderr);
  return { code, output: JSON.parse(stdout), stderr };
}
const pendingEvents = async () => (await api("/events?type=intake.pending")).events;

try {
  const session = read(join(original, "session.json"));
  check("session.json accepts an optional project, null for unassigned", () => {
    for (const project of [null, "demo"]) assert.doesNotThrow(() => validateCapture({ ...session, project }, "session"));
    assert.doesNotThrow(() => validateCapture(session, "session"));
    for (const project of [5, "", ["demo"]]) assert.throws(() => validateCapture({ ...session, project }, "session"));
  });
  check("receipt schema binds a bundle to the intake with project null", () => {
    const receipt = { schema: 1, project: null, tickets: { "s/1": { revision: "r", card: null, intake: 3, state: "done" } }, message: { state: "done", id: 7 } };
    assert.doesNotThrow(() => validateCapture(receipt, "handoff"));
    assert.doesNotThrow(() => validateCapture({ ...receipt, project: "demo", tickets: { "s/1": { revision: "r", card: 4, state: "done" } } }, "handoff"));
    assert.throws(() => validateCapture({ ...receipt, tickets: { "s/1": { revision: "r", card: null, intake: "3", state: "done" } } }, "handoff"));
  });
  check("intake state dedupes on ticket id, drops the body once filed, and expires filed rows", () => {
    const input = { ticket: "s/1", title: "t", text: "body", session: { id: "s", title: "S" }, by: "a", machine: "m", bundle: "/b", revision: "r" };
    const first = addIntakeTicket(emptyIntake(), input, 100);
    const again = addIntakeTicket(first.intake, { ...input, title: "other" }, 200);
    assert.equal(again.deduped, true); assert.equal(again.row.id, 1); assert.equal(again.intake.tickets.length, 1);
    const filed = markFiled(first.intake, new Map([[1, 50]]), "demo", 300);
    assert.deepEqual({ state: filed.tickets[0].state, project: filed.tickets[0].project, card: filed.tickets[0].card, text: filed.tickets[0].text }, { state: "filed", project: "demo", card: 50, text: undefined });
    assert.equal(addIntakeTicket(filed, input, 300 + INTAKE_TTL - 1).row.card, 50);
    assert.equal(addIntakeTicket(filed, input, 300 + INTAKE_TTL).row.id, 2);
    assert.equal(normalizeIntake({ tickets: [{ id: 9 }] }).seq, 9);
    assert.deepEqual(normalizeIntake("junk"), emptyIntake());
  });

  hub = await startTestHub({ dir: join(dir, "hub"), env: { RELAY_PERSIST_RETRY_BASE_MS: "10" } });
  await api("/register", { session: "orch:demo", project: "demo", kind: "orch" });
  const version = await cli(["capture-handoff", "--version"]);
  check("CLI version advertises unassigned hand-off", () => assert.equal(version.output.unassigned, true));

  const sam = { name: "Sam", email: "sam@example.org" };
  check("recorder needs a name, permits name alone, and rejects unknown fields", () => {
    assert.doesNotThrow(() => validateCapture({ ...session, recorded_by: { name: "Sam" } }, "session"));
    for (const recorded_by of [{}, { name: "" }, { ...sam, extra: true }, { ...sam, email: 4 }]) {
      assert.throws(() => validateCapture({ ...session, recorded_by }, "session"));
    }
  });
  const source = bundle("loose", { extra: true, project: null, recorded_by: sam });
  const first = await cli(["capture-handoff", "--unassigned", source]);
  check("unassigned hand-off names where each ticket went", () => {
    assert.equal(first.code, 0, JSON.stringify(first));
    assert.deepEqual({ project: first.output.project, intake: first.output.intake, cards: first.output.cards, errors: first.output.errors }, { project: null, intake: true, cards: [], errors: [] });
    assert.deepEqual(first.output.tickets, [{ id: "loose/1", intake_id: 1, state: "intake" }, { id: "loose/2", intake_id: 2, state: "intake" }]);
    assert.equal(first.output.message.state, "done");
  });
  check("unassigned hand-off files no card and copies nothing", () => assert.equal(existsSync(join(checkout, ".capture")), false));
  const waitingStatus = await cli(["capture-handoff", "--status", source]);
  check("--status of an intake-bound receipt answers intake with the hub's intake ids", () => {
    assert.equal(waitingStatus.code, 0, JSON.stringify(waitingStatus));
    assert.deepEqual(waitingStatus.output, { project: null, tickets: first.output.tickets.map(ticket => ({ id: ticket.id, intake_id: ticket.intake_id, status: "intake", waiting_on: "operator", waiting_request: null, waiting_since: waitingStatus.output.tickets.find(row => row.id === ticket.id).waiting_since, needs_approval: false, approved_by: null, approved_at: null, checked: null, live: null, drill: null, done_at: null, thread: [], open_question: null })) });
  });
  assert.equal((await api("/tasks?project=demo")).tasks.length, 0);
  check("intake receipt matches the pinned schema and keys tickets by ticket id", () => {
    const receipt = validateCapture(read(join(source, "handoff.json")), "handoff");
    assert.equal(receipt.project, null);
    assert.deepEqual(Object.keys(receipt.tickets), ["loose/1", "loose/2"]);
    assert.equal(receipt.tickets["loose/2"].intake, 2);
  });
  const listed = await api("/intake");
  check("hub lists waiting intake tickets without their bodies", () => {
    assert.equal(listed.tickets.length, 2);
    const { ts, ...row } = listed.tickets[0];
    assert.ok(ts > 0);
    assert.deepEqual(row, { intake_id: 1, id: "loose/1", recorded_by: sam, title: listed.tickets[0].title, session: { id: "loose", title: session.title }, by: "capture-test:demo", machine: "capture-test", bundle: source, state: "intake" });
    assert.ok(row.title.length > 0);
  });
  const events = await pendingEvents();
  check("one hub event carries the start-a-project prompt", () => {
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].recorders, ["Sam"]);
    assert.equal(events[0].machine, "capture-test");
    assert.ok(!JSON.stringify(events[0]).includes(sam.email));
    assert.equal(events[0].id, first.output.message.id);
    assert.deepEqual({ project: events[0].project, count: events[0].count, prompt: events[0].prompt, session: events[0].session.id }, { project: "", count: 2, prompt: INTAKE_PROMPT, session: "loose" });
    assert.deepEqual(events[0].tickets.map(ticket => [ticket.intake_id, ticket.id]), [[1, "loose/1"], [2, "loose/2"]]);
  });
  const repeated = await cli(["capture-handoff", "--unassigned", source]);
  check("retry keeps intake ids and raises no second prompt", () => { assert.equal(repeated.code, 0); assert.deepEqual(repeated.output, first.output); });
  assert.equal((await pendingEvents()).length, 1);
  assert.equal((await api("/intake")).tickets.length, 2);

  const retarget = await cli(["capture-handoff", "demo", bundle("loose-copy", { project: null })]);
  check("a session marked unassigned refuses a project hand-off", () => { assert.equal(retarget.code, 1); assert.match(retarget.output.errors[0], /--unassigned/); });
  const named = await cli(["capture-handoff", "--unassigned", bundle("named", { project: "demo" })]);
  check("a session naming a project refuses --unassigned", () => { assert.equal(named.code, 1); assert.match(named.output.errors[0], /names project demo/); });
  const wrong = await cli(["capture-handoff", "other", bundle("named-other", { project: "demo" })]);
  check("a session naming a project refuses another project", () => { assert.equal(wrong.code, 1); });
  assert.equal((await api("/intake")).tickets.length, 2);
  const legacy = bundle("legacy");
  const legacyIntake = await cli(["capture-handoff", "--unassigned", legacy]);
  check("a bundle without the project field can still go to the intake", () => { assert.equal(legacyIntake.code, 0, JSON.stringify(legacyIntake)); assert.equal(legacyIntake.output.tickets[0].intake_id, 3); });
  const legacyRow = (await api("/intake")).tickets.find(ticket => ticket.intake_id === 3);
  check("legacy intake uses the original signer", () => assert.deepEqual(legacyRow.recorded_by, { name: "capture-test:demo" }));
  const bound = await cli(["capture-handoff", "demo", legacy]);
  check("an intake-bound bundle refuses a later project hand-off", () => { assert.notEqual(bound.code, 0); assert.match(bound.output.errors[0], /bound to the hub intake; file it with: trantor intake file demo/); });
  const projectBound = bundle("project-bound");
  assert.equal((await cli(["capture-handoff", "demo", projectBound])).code, 0);
  const reverse = await cli(["capture-handoff", "--unassigned", projectBound]);
  check("a project-bound bundle refuses the intake", () => { assert.equal(reverse.code, 1); assert.match(reverse.output.errors[0], /bound to project demo/); });

  const flaky = bundle("flaky", { extra: true, project: null });
  let posts = 0;
  const partial = await handoffIntake({ source: flaky, sender: "capture-test:demo", machine: "capture-test", request: async (path, payload) => {
    if (path === "/intake" && ++posts === 2) throw new Error("hub disconnected");
    return api(path, payload);
  } });
  check("a hub outage reports the posted ticket and the pending one", () => {
    assert.equal(partial.code, 2);
    assert.deepEqual(partial.tickets.map(ticket => ticket.state), ["intake", "pending"]);
    assert.equal(partial.tickets[1].intake_id, null);
    assert.equal(partial.message.state, "pending");
  });
  const recovered = await cli(["capture-handoff", "--unassigned", flaky]);
  check("the retry posts only what is missing", () => { assert.equal(recovered.code, 0); assert.deepEqual(recovered.output.tickets.map(ticket => ticket.intake_id), [partial.tickets[0].intake_id, partial.tickets[0].intake_id + 1]); });
  assert.equal((await pendingEvents()).filter(event => event.session.id === "flaky").length, 1);

  const refused = await call("/intake", { by: "x", ticket: "elsewhere/1", title: "t", text: "b", session: { id: "loose", title: "" } });
  check("hub refuses a ticket that is not of its session", () => assert.equal(refused.status, 400));
  const empty = await call("/intake/announce", { by: "x", session: { id: "nothing-here", title: "" } });
  check("hub refuses a prompt for a session with nothing waiting", () => assert.equal(empty.status, 409));

  const before = (await api("/intake?all=1")).tickets;
  const savedDir = hub.dir;
  await new Promise(resolveWait => setTimeout(resolveWait, 100));
  await hub.stop();
  hub = await startTestHub({ dir: savedDir });
  check("intake survives a hub restart", () => assert.equal(before.length, 5));
  assert.deepEqual((await api("/intake?all=1")).tickets, before);
  const afterRestart = await cli(["capture-handoff", "--unassigned", source]);
  check("retry after restart keeps intake ids and the prompt id", () => assert.deepEqual(afterRestart.output, first.output));

  const waitingList = await cli(["intake", "list"]);
  check("intake list shows what is waiting", () => { assert.equal(waitingList.code, 0); assert.deepEqual(waitingList.output.tickets.map(row => row.intake_id), [1, 2, 3, 4, 5]); });
  const unknown = await cli(["intake", "file", "nope"]);
  check("filing into a project the hub does not know is refused", () => { assert.equal(unknown.code, 1); assert.match(unknown.output.errors[0], /unknown project nope/); });
  assert.equal((await api("/intake")).tickets.length, 5);

  assert.equal((await call("/policy", { capture: { demo: "ask", fresh: "ask" } })).status, 200);
  const filedOne = await cli(["intake", "file", "demo", "--only", "3"]);
  check("intake file puts the chosen ticket on the project board", () => {
    assert.equal(filedOne.code, 0, JSON.stringify(filedOne));
    assert.deepEqual({ project: filedOne.output.project, started: filedOne.output.started, errors: filedOne.output.errors }, { project: "demo", started: false, errors: [] });
    assert.equal(filedOne.output.tickets.length, 1);
    const { card, ...ticket } = filedOne.output.tickets[0];
    assert.ok(Number.isInteger(card));
    assert.deepEqual({ intake_id: ticket.intake_id, id: ticket.id, state: ticket.state }, { intake_id: 3, id: "legacy/1", state: "filed" });
    assert.equal(filedOne.output.message.state, "done");
  });
  const legacyCard = (await api(`/card?id=${filedOne.output.tickets[0].card}`)).task;
  assert.deepEqual(legacyCard.recorded_by, { name: "capture-test:demo" });
  const legacyCopy = join(checkout, ".capture/legacy");
  check("the filed card is a full Capture card and the bundle moved into the checkout", () => {
    assert.equal(legacyCard.project, "demo"); assert.equal(legacyCard.source, "capture");
    assert.ok(legacyCard.log[0].text.startsWith("capture:legacy/1\n"));
    assert.ok(legacyCard.log[0].text.includes(`Bundle: ${legacyCopy}`)); assert.ok(legacyCard.drill.includes(legacyCopy));
    assert.ok(existsSync(join(legacyCopy, "session.json"))); assert.equal(existsSync(join(legacyCopy, "handoff.json")), false);
  });
  const told = (await api("/inbox?session=orch%3Ademo&since=0&peek=1")).messages.filter(message => message.text.includes("from the hub intake"));
  check("the project orchestrator hears about filed tickets once", () => { assert.equal(told.length, 1); assert.ok(told[0].text.includes(`#${legacyCard.id}`)); });
  const filedEvents = (await api("/events?type=intake.filed")).events;
  check("the decision closes the prompt with one event", () => {
    assert.equal(filedEvents.length, 1);
    assert.deepEqual({ project: filedEvents[0].project, started: filedEvents[0].started, tickets: filedEvents[0].tickets }, { project: "demo", started: false, tickets: [{ intake_id: 3, card: legacyCard.id }] });
  });
  const everything = await cli(["intake", "list", "--all"]);
  check("a filed row keeps where it went", () => {
    const row = everything.output.tickets.find(ticket => ticket.intake_id === 3);
    assert.deepEqual({ state: row.state, project: row.project, card: row.card }, { state: "filed", project: "demo", card: legacyCard.id });
    assert.equal((everything.output.tickets.filter(ticket => ticket.state === "intake")).length, 4);
  });
  const legacyReceipt = readFileSync(join(legacy, "handoff.json"), "utf8");
  const filedStatus = await cli(["capture-handoff", "--status", legacy]);
  check("--status answers todo, with the project and card, before the receipt has learned it", () => {
    assert.equal(read(join(legacy, "handoff.json")).tickets["legacy/1"].card, null);
    assert.deepEqual(filedStatus.output, { project: "demo", tickets: [{ id: "legacy/1", intake_id: 3, status: "todo", project: "demo", card: legacyCard.id, assignee: null, seen: false, updated_at: new Date(legacyCard.updated).toISOString(), waiting_on: "approval", waiting_request: null, waiting_since: filedStatus.output.tickets[0].waiting_since, needs_approval: true, approved_by: null, approved_at: null, checked: null, live: null, drill: legacyCard.drill, done_at: null, thread: [], open_question: null, note: "", note_plain: "", marks: [] }] });
    assert.equal(readFileSync(join(legacy, "handoff.json"), "utf8"), legacyReceipt);
  });
  const whereNow = await cli(["capture-handoff", "--unassigned", legacy]);
  check("a hand-off retry reports the project and card of a filed ticket", () => { assert.equal(whereNow.code, 0, JSON.stringify(whereNow)); assert.deepEqual(whereNow.output.tickets, [{ id: "legacy/1", intake_id: 3, state: "filed", project: "demo", card: legacyCard.id }]); });
  const again = await cli(["intake", "file", "demo", "--only", "3"]);
  check("a ticket is filed once", () => { assert.equal(again.code, 1); assert.match(again.output.errors[0], /Not waiting in the intake: 3/); });
  const direct = await call("/intake/file", { project: "demo", ids: [3, 4] });
  check("the hub files nothing when one named ticket is not waiting", () => { assert.equal(direct.status, 409); });
  assert.equal((await api("/intake")).tickets.length, 4);

  const missing = await cli(["intake", "start", "ghost", "--permissions", "ask", "--only", "99"]);
  check("starting a project from nothing creates nothing", () => { assert.equal(missing.code, 1); assert.equal(existsSync(join(dev, "ghost")), false); });
  const noAnswer = await cli(["intake", "start", "ghost", "--only", "1"]);
  check("a refused genesis files nothing", () => { assert.equal(noAnswer.code, 1); assert.match(noAnswer.output.errors[0], /--permissions/); assert.equal(existsSync(join(dev, "ghost")), false); });
  assert.equal((await api("/intake")).tickets.length, 4);
  const started = await cli(["intake", "start", "fresh", "--permissions", "ask", "--only", "1,2"]);
  const fresh = join(dev, "fresh");
  check("intake start runs the project genesis and files the tickets there", () => {
    assert.equal(started.code, 0, JSON.stringify(started));
    assert.deepEqual({ project: started.output.project, started: started.output.started, dir: started.output.dir, errors: started.output.errors }, { project: "fresh", started: true, dir: fresh, errors: [] });
    assert.ok(Number.isInteger(started.output.genesis_card));
    assert.deepEqual(started.output.tickets.map(ticket => [ticket.intake_id, ticket.id, ticket.state]), [[1, "loose/1", "filed"], [2, "loose/2", "filed"]]);
  });
  check("the started project is a real trantor new project", () => {
    assert.ok(readFileSync(join(fresh, "CLAUDE.md"), "utf8").includes("## Trantor conventions"));
    assert.ok(existsSync(join(fresh, ".git"))); assert.ok(existsSync(join(fresh, ".trantor/project.json")));
    assert.ok(existsSync(join(fresh, ".capture/loose/tickets/2.md")));
  });
  const freshTasks = (await api("/tasks?project=fresh")).tasks;
  check("its board holds the genesis card and one card per ticket", () => {
    assert.deepEqual(freshTasks.map(task => task.id).sort(), [started.output.genesis_card, ...started.output.tickets.map(ticket => ticket.card)].sort());
    assert.equal(freshTasks.filter(task => task.source === "capture").length, 2);
  });
  check("filed cards retain the recorder and relay machine after restart", () => {
    for (const task of freshTasks.filter(task => task.source === "capture")) {
      assert.deepEqual(task.recorded_by, sam);
      assert.equal(task.machine, "capture-test");
    }
  });
  const freshEvent = (await api("/events?type=intake.filed")).events.find(event => event.project === "fresh");
  check("filing preserves the recorder for the push without leaking email", () => {
    assert.deepEqual(freshEvent.recorders, ["Sam"]);
    assert.equal(freshEvent.machine, "capture-test");
    assert.ok(!JSON.stringify(freshEvent).includes(sam.email));
  });
  const rest = await cli(["intake", "file", "demo"]);
  check("filing without --only takes everything still waiting", () => { assert.equal(rest.code, 0, JSON.stringify(rest)); assert.deepEqual(rest.output.tickets.map(ticket => ticket.intake_id), [4, 5]); });
  check("the intake is empty once every ticket has a project", () => assert.equal(rest.output.errors.length, 0));
  assert.deepEqual((await cli(["intake", "list"])).output.tickets, []);
  const bad = await cli(["intake", "launch", "x"]);
  check("an unknown intake command prints usage", () => { assert.equal(bad.code, 1); assert.match(bad.output.errors[0], /^Usage: trantor intake/); });

  check("Capture tickets wait for approval in projects that ask", () => {
    assert.equal(started.output.approval, "ask"); assert.equal(rest.output.approval, "ask");
    assert.ok([...started.output.tickets, ...rest.output.tickets, ...filedOne.output.tickets].every(ticket => ticket.needs_approval === true));
    assert.equal(legacyCard.needsApproval, true); assert.equal(legacyCard.assignee, "");
  });
  const defaults = await api("/policy");
  check("the hub policy reports auto as the Capture default", () => assert.deepEqual(defaults.capture, { "*": "auto", demo: "ask", fresh: "ask" }));
  const created = (await api("/events?type=created&project=demo")).events.find(event => event.taskId === legacyCard.id);
  check("the card event tells the app the ticket needs approval", () => assert.equal(created.needsApproval, true));
  const assign = await call("/task/update", { id: legacyCard.id, assignee: "seat:demo", reassign: true, by: "orch:demo" });
  const move = await call("/task/update", { id: legacyCard.id, status: "doing", by: "seat:demo" });
  check("nothing assigns or moves a ticket that waits for approval", () => {
    assert.equal(assign.status, 409); assert.equal(move.status, 409);
    assert.equal(assign.body.error, `card #${legacyCard.id} is a Capture ticket awaiting approval: trantor capture approve ${legacyCard.id}`);
  });
  const noted = await call("/task/update", { id: legacyCard.id, note: "seen", by: "orch:demo" });
  check("a waiting ticket still takes notes", () => { assert.equal(noted.status, 200); assert.equal(noted.body.task.needsApproval, true); assert.equal(noted.body.task.status, "todo"); });
  const approved = await cli(["capture", "approve", String(legacyCard.id)]);
  check("capture approve releases the ticket", () => { assert.equal(approved.code, 0, JSON.stringify(approved)); assert.deepEqual(approved.output, { ok: true, card: legacyCard.id, project: "demo", approved: true, by: "capture-test:demo" }); });
  const released = await call("/task/update", { id: legacyCard.id, assignee: "seat:demo", reassign: true, by: "orch:demo" });
  check("an approved ticket is an ordinary card", () => { assert.equal(released.status, 200); assert.equal(released.body.task.assignee, "seat:demo"); assert.equal(released.body.task.needsApproval, undefined); assert.equal(released.body.task.approvedBy, "capture-test:demo"); });
  await api("/task/update", { id: legacyCard.id, status: "doing", by: "seat:demo", note: "Investigating." });
  const active = (await api(`/card?id=${legacyCard.id}`)).task;
  const progress = await cli(["capture-handoff", "--status", legacy]);
  check("a filed receipt follows the approved card into doing", () => {
    assert.deepEqual(progress.output, { project: "demo", tickets: [{
      id: "legacy/1", intake_id: 3, project: "demo", card: legacyCard.id, status: "doing",
      assignee: "seat:demo", seen: true, updated_at: new Date(active.updated).toISOString(), waiting_on: "seat", waiting_request: null, waiting_since: progress.output.tickets[0].waiting_since, needs_approval: false, approved_by: "capture-test:demo", approved_at: new Date(active.approvedAt).toISOString(), checked: null, live: null, drill: legacyCard.drill, done_at: null, thread: [], open_question: null, note: "Investigating.", note_plain: "Investigating.", marks: [],
    }] });
  });
  const ask = await api("/send", { from: "orch:demo", to: "recorder", project: "demo", kind: "ask", text: `❓ ask on #${legacyCard.id}: Blue or red?` });
  const blocked = await cli(["capture-handoff", "--status", legacy]);
  const replyFile = join(dir, "answer.txt");
  writeFileSync(replyFile, "Blue.");
  const replyArgs = ["capture-handoff", "--reply", legacy, "legacy/1", "--text-file", replyFile, "--by", "Sam", "--key", randomUUID()];
  const reply = await cli(replyArgs);
  check("intake locates the project for a recorder reply and returns the updated ticket", () => {
    assert.equal(blocked.output.tickets[0].status, "blocked");
    assert.equal(blocked.output.tickets[0].open_question, ask.id);
    assert.equal(reply.code, 0, JSON.stringify(reply));
    assert.equal(reply.output.status, "doing");
    assert.equal(reply.output.project, "demo");
    assert.equal(reply.output.intake_id, 3);
    assert.equal(reply.output.thread[1].re, ask.id);
    assert.equal(reply.output.open_question, null);
  });
  const twice = await cli(["capture", "approve", `#${legacyCard.id}`]);
  check("approving twice is harmless and says so", () => { assert.equal(twice.code, 0); assert.equal(twice.output.already, true); });
  check("approval raises one event", () => assert.equal(twice.output.by, "capture-test:demo"));
  assert.equal((await api("/events?type=capture.approved")).events.filter(event => event.taskId === legacyCard.id).length, 1);
  const plain = await cli(["capture", "approve", String(started.output.genesis_card)]);
  check("a card that is not a waiting ticket cannot be approved", () => { assert.equal(plain.code, 1); assert.deepEqual(plain.output, { ok: false, error: `card #${started.output.genesis_card} is not waiting for approval` }); });
  const usage = await cli(["capture", "approve"]);
  check("capture approve without a card prints usage", () => { assert.equal(usage.code, 1); assert.match(usage.output.error, /^Usage: trantor capture approve/); });

  const invalid = await call("/policy", { capture: { demo: "maybe" } });
  check("the hub refuses an unknown Capture mode", () => assert.equal(invalid.status, 400));
  const busDir = join(dir, "policy-bus");
  mkdirSync(busDir); writeFileSync(join(busDir, "config.json"), JSON.stringify({ url: hub.base }));
  const policySet = spawn(process.execPath, [join(root, "bin/cli.mjs"), "policy", "capture", "demo", "auto"], { cwd: root, env: { ...env, AGENT_BUS_DIR: busDir }, stdio: ["ignore", "pipe", "pipe"] });
  let policyOut = ""; policySet.stdout.on("data", chunk => { policyOut += chunk; });
  await once(policySet, "exit");
  check("trantor policy capture sets a project to auto", () => assert.equal(policyOut.trim(), `✓ demo → capture auto on ${hub.base}`));
  const policyShow = spawn(process.execPath, [join(root, "bin/cli.mjs"), "policy", "show", "--json"], { cwd: root, env: { ...env, AGENT_BUS_DIR: busDir }, stdio: ["ignore", "pipe", "pipe"] });
  let showOut = ""; policyShow.stdout.on("data", chunk => { showOut += chunk; });
  await once(policyShow, "exit");
  check("trantor policy show --json reports each hub's Capture modes", () => {
    const [row] = JSON.parse(showOut).hubs;
    assert.equal(row.hub, hub.base);
    assert.deepEqual(row.capture, { "*": "auto", demo: "auto", fresh: "ask" });
    assert.deepEqual(row.captureLocked, []);
  });
  assert.deepEqual((await api("/policy")).capture, { "*": "auto", demo: "auto", fresh: "ask" });
  const autoHandoff = await cli(["capture-handoff", "demo", bundle("auto-direct", { project: "demo", recorded_by: sam })]);
  const autoCard = (await api(`/card?id=${autoHandoff.output.cards[0].card}`)).task;
  check("direct handoff keeps the signer separate from the recorder", () => {
    assert.deepEqual(autoCard.recorded_by, sam);
    assert.equal(autoCard.by, "capture-test:demo");
    assert.equal(autoCard.machine, "capture-test");
  });
  check("an AUTO project files a plain card and says so", () => { assert.equal(autoHandoff.code, 0, JSON.stringify(autoHandoff)); assert.equal(autoHandoff.output.approval, "auto"); assert.equal(autoCard.needsApproval, undefined); });
  assert.equal((await call("/task/update", { id: autoCard.id, status: "doing", by: "seat:demo" })).status, 200);
  assert.equal((await cli(["capture-handoff", "--unassigned", bundle("late", { project: null })])).code, 0);
  const lateFiled = await cli(["intake", "file", "demo"]);
  check("intake tickets filed into an AUTO project skip approval", () => { assert.equal(lateFiled.output.approval, "auto"); assert.equal(lateFiled.output.tickets[0].needs_approval, false); });
  assert.equal((await call("/project", { project: "plain", brief: "plain" })).status, 200);
  execFileSync("git", ["init", "-q", join(dev, "plain")]);
  const plainHandoff = await cli(["capture-handoff", "plain", bundle("plain-direct", { project: "plain" })]);
  check("a project nobody changed reports the hub's default", () => assert.equal(plainHandoff.output.approval, "auto", JSON.stringify(plainHandoff)));
  const askHandoff = await cli(["capture-handoff", "fresh", bundle("ask-direct", { project: "fresh" })]);
  check("a direct hand-off into an ASK project waits for approval", () => { assert.equal(askHandoff.code, 2); assert.equal(askHandoff.output.approval, "ask"); assert.match(askHandoff.output.errors[0], /No orchestrator registered/); });
  assert.equal((await api(`/card?id=${askHandoff.output.cards[0].card}`)).task.needsApproval, true);
  const heldAsk = await api("/send", { from: "orch:demo", to: "recorder", project: "demo", kind: "ask", text: `❓ ask on #${legacyCard.id}: Which shade?` });
  const savedPolicy = hub.dir;
  // Wait for the outstanding ask in the hub snapshot before trimming bus history.
  for (let i = 0; i < 100 && !readFileSync(join(savedPolicy, "bus.json"), "utf8").includes("Which shade?"); i++) await new Promise(resolveWait => setTimeout(resolveWait, 50));
  await hub.stop();
  const snapshot = read(join(savedPolicy, "bus.json"));
  snapshot.messages = [];
  writeFileSync(join(savedPolicy, "bus.json"), JSON.stringify(snapshot));
  hub = await startTestHub({ dir: savedPolicy });
  const retry = await cli(replyArgs);
  check("recorder attribution, thread and reply key survive restart after bus trimming", () => {
    assert.equal(retry.code, 0);
    assert.equal(retry.output.open_question, heldAsk.id);
    assert.deepEqual(retry.output.thread.slice(0, 2), reply.output.thread);
  });
  writeFileSync(replyFile, "Navy.");
  const afterTrim = await cli([...replyArgs.slice(0, -1), randomUUID()]);
  check("a recorder can still release a held ask after the bus has trimmed it", () => {
    assert.equal(afterTrim.code, 0);
    assert.equal(afterTrim.output.status, "doing");
    assert.equal(afterTrim.output.open_question, null);
    assert.equal(afterTrim.output.thread.at(-1).re, heldAsk.id);
  });
  check("policy and waiting tickets survive a hub restart", () => assert.ok(hub.base));
  assert.deepEqual((await api("/policy")).capture, { "*": "auto", demo: "auto", fresh: "ask" });
  assert.equal((await api(`/card?id=${askHandoff.output.cards[0].card}`)).task.needsApproval, true);

  const authHub = await startTestHub({ dir: join(dir, "auth-hub"), env: { RELAY_AUTH: "enforce" } });
  try {
    const identityScript = `import { loadOrCreate, signRequest } from ${JSON.stringify(new URL("../../lib/identity.mjs", import.meta.url).href)};
      const sign = async (id, path, payload) => { const body = JSON.stringify(payload);
        return fetch(process.env.CAPTURE_AUTH_HUB + path, { method: "POST", headers: { "content-type": "application/json", ...signRequest(id, { method: "POST", path, body }) }, body }); };
      const owner = loadOrCreate("capture-owner", "human");
      const enrolled = await sign(owner, "/enroll", { name: owner.name, kind: "human" });
      if (!enrolled.ok) throw new Error(await enrolled.text());
      const invite = await (await sign(owner, "/invite", { name: "seat:demo", kind: "agent", scopes: [{ project: "demo", role: "write" }] })).json();
      const seat = loadOrCreate("seat:demo", "agent");
      const joined = await sign(seat, "/enroll", { name: seat.name, kind: "agent", invite: invite.token || invite.invite });
      if (!joined.ok) throw new Error(await joined.text());
      await sign(owner, "/policy", { capture: { demo: "ask" } });
      const refused = await sign(seat, "/intake", { ticket: "s/1", title: "t", text: "b", session: { id: "s", title: "" } });
      const filed = await (await sign(seat, "/task", { project: "demo", title: "ticket", source: "capture", assignee: "seat:demo", note: "capture:s/9\\nbody" })).json();
      const seatApprove = await sign(seat, "/capture/approve", { id: filed.task.id });
      const seatAssign = await sign(seat, "/task/update", { id: filed.task.id, assignee: "seat:demo", reassign: true });
      const ownerApprove = await (await sign(owner, "/capture/approve", { id: filed.task.id })).json();
      await sign(seat, "/register", { session: seat.name, project: "demo", kind: "orch" });
      const ask = await (await sign(seat, "/send", { project: "demo", from: seat.name, to: "recorder", kind: "ask", text: "❓ ask on #" + filed.task.id + ": Which color?" })).json();
      const seatPolicy = await sign(seat, "/policy", { capture: { demo: "auto" } });
      console.log(JSON.stringify({ ask, seat: refused.status, recorder: filed.task.recorded_by, waits: filed.task.needsApproval, preassigned: filed.task.assignee, seatApprove: seatApprove.status, seatAssign: seatAssign.status, ownerApprove, seatPolicy: seatPolicy.status }));`;
    const enroll = spawn(process.execPath, ["--input-type=module", "-e", identityScript], { cwd: root, env: { ...env, CAPTURE_AUTH_HUB: authHub.base }, stdio: ["ignore", "pipe", "pipe"] });
    let enrollOut = "", enrollmentError = "";
    enroll.stdout.on("data", chunk => { enrollOut += chunk; }); enroll.stderr.on("data", chunk => { enrollmentError += chunk; });
    assert.equal((await once(enroll, "exit"))[0], 0, enrollmentError);
    const signed = JSON.parse(enrollOut);
    check("a signed card without a recorder falls back to its signer", () => assert.deepEqual(signed.recorder, { name: "seat:demo" }));
    check("a project-scoped seat cannot write the hub intake", () => assert.equal(signed.seat, 403));
    check("a seat can neither approve, pre-assign nor re-policy a waiting ticket", () => assert.deepEqual({ waits: signed.waits, preassigned: signed.preassigned, seatApprove: signed.seatApprove, seatAssign: signed.seatAssign, seatPolicy: signed.seatPolicy }, { waits: true, preassigned: "", seatApprove: 403, seatAssign: 409, seatPolicy: 403 }));
    check("the owner approves on an enforcing hub under their own name", () => assert.deepEqual({ ok: signed.ownerApprove.ok, approved: signed.ownerApprove.approved, by: signed.ownerApprove.by, project: signed.ownerApprove.project }, { ok: true, approved: true, by: "capture-owner", project: "demo" }));
    const signedSource = join(dir, "signed");
    mkdirSync(signedSource);
    writeFileSync(join(signedSource, "handoff.json"), JSON.stringify({ project: "demo", tickets: { "s/9": { card: signed.ownerApprove.card } } }));
    const signedReply = await cli(["capture-handoff", "--reply", signedSource, "s/9", "--text-file", replyFile, "--by", "Sam", "--key", randomUUID()],
      authHub.base, { RELAY_SESSION: "", TRANTOR_IDENTITY: "capture-owner" });
    check("a human signer can relay the recorder's answer on an enforcing hub", () => {
      assert.equal(signedReply.code, 0, JSON.stringify(signedReply));
      assert.equal(signedReply.output.thread[1].by, "Sam");
      assert.equal(signedReply.output.thread[1].re, signed.ask.id);
      assert.equal(signedReply.output.status, "doing");
    });
    const authResult = await cli(["capture-handoff", "--unassigned", bundle("authenticated", { project: null })], authHub.base, { RELAY_SESSION: "", TRANTOR_IDENTITY: "capture-owner" });
    check("the Capture app signs an unassigned hand-off as the owner on an enforcing hub", () => { assert.equal(authResult.code, 0, JSON.stringify(authResult)); assert.equal(authResult.output.tickets[0].state, "intake"); });
    const unsigned = await call("/intake", undefined, authHub.base);
    check("the intake list needs a signature", () => assert.equal(unsigned.status, 401));
  } finally { await authHub.stop(); }

  console.log(`capture-intake: ${checks} checks passed`);
} finally {
  if (hub) await hub.stop();
  rmSync(dir, { recursive: true, force: true });
}

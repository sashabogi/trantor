// #18236: `trantor up` on the default machine, and the start here when that machine surely started nothing.
// ssh, tmux, herdr and the agent CLIs are stubs that record their calls; the hub is a small server in this file.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { refreshStaleBeat } from "../../lib/machine-placement.mjs";
import { namesElsewhere, upElsewhere } from "../../bin/crew/remote-up.mjs";
import { seatLivingHere, surelyUnstarted, upArgs, upThereOrHere } from "../../bin/crew/placed-up.mjs";
import { claudeAsRootProblem } from "../../lib/agent-cli-compatibility.mjs";
import { drillEnv } from "../drill-env.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

function twoMachines(answer) {
  const asked = [], startedHere = [], said = [];
  return { asked, startedHere, said, run: specs => upThereOrHere({
    machine: "buildbox", specs, say: line => said.push(line),
    there: async group => { asked.push(group); return answer(group); },
    here: async group => { startedHere.push(...group); return { ok: true, seats: group.map(seat => ({ seat: `${seat}-2`, machine: "laptop" })) }; },
  }) };
}
const refuse = reason => ({ ok: false, nothingStarted: true, reason });

test("only the two explicit fields prove that nothing started", () => {
  const specs = ["codex", "kimi", "kimi"];
  assert.deepEqual(surelyUnstarted({ ok: true }, specs), []);
  assert.deepEqual(surelyUnstarted(refuse("x"), specs), specs);
  assert.deepEqual(surelyUnstarted({ ok: false, notStarted: ["kimi"] }, specs), ["kimi"]);
  for (const unclear of [{ reason: "no seat was started" }, { nothingStarted: "yes" }, { notStarted: [] }, { notStarted: ["glm"] }]) {
    assert.equal(surelyUnstarted({ ok: false, ...unclear }, specs), null, JSON.stringify(unclear));
  }
});

test("seats that start there stay there and nothing starts here", async () => {
  const m = twoMachines(group => ({ ok: true, seat: group.join(",") }));
  assert.deepEqual(await m.run(["codex", "kimi"]), { ok: true, machine: "buildbox", seat: "codex,kimi",
    seats: [{ seat: "codex", machine: "buildbox" }, { seat: "kimi", machine: "buildbox" }] });
  assert.deepEqual([m.asked.length, m.startedHere, m.said], [1, [], []]);
});

test("one agent that cannot start there starts here, the others start there", async () => {
  const m = twoMachines(group => group.includes("kimi") ? refuse("kimi is\n signed out") : { ok: true, seat: group.join(",") });
  const result = await m.run(["codex", "kimi", "glm"]);
  assert.deepEqual(m.asked, [["codex", "kimi", "glm"], ["codex"], ["kimi"], ["glm"]]);
  assert.deepEqual(m.startedHere, ["kimi"]);
  assert.deepEqual(result.seats, [{ seat: "codex", machine: "buildbox" }, { seat: "glm", machine: "buildbox" }, { seat: "kimi-2", machine: "laptop" }]);
  assert.equal(result.fallbackReason, "kimi (kimi is signed out)");
  assert.deepEqual(m.said, ["[crew] meant for buildbox, starting here instead: kimi (kimi is signed out)"]);
});

test("a partial start names what is missing and only that starts here", async () => {
  const m = twoMachines(() => ({ ok: false, seat: "codex", notStarted: ["glm"], reason: "no model" }));
  const result = await m.run(["codex", "glm"]);
  assert.equal(m.asked.length, 1);
  assert.deepEqual(m.startedHere, ["glm"]);
  assert.equal(result.seat, "codex,glm-2");
});

test("an unreachable machine is asked once for all seats", async () => {
  const m = twoMachines(() => { throw Object.assign(new Error("No fresh machine heartbeat."), { nothingStarted: true }); });
  assert.equal((await m.run(["codex", "kimi"])).ok, true);
  assert.equal(m.asked.length, 1);
  assert.deepEqual(m.startedHere, ["codex", "kimi"]);
  assert.equal(m.said.length, 1);
});

test("an unclear start keeps its error and starts nothing here, not even the seats refused before it", async () => {
  for (const unclear of [() => ({ ok: false, seat: "codex", reason: "could not verify" }), () => { throw new Error("SSH exited 255"); }]) {
    const m = twoMachines(group => group.includes("kimi") ? refuse("signed out") : unclear());
    const result = await m.run(["kimi", "codex"]);
    assert.equal(result.ok, false);
    assert.match(result.reason, /^(could not verify|SSH exited 255) Not started anywhere: kimi \(signed out\)\.$/);
    assert.deepEqual(m.startedHere, []);
    const alone = twoMachines(unclear);
    assert.match((await alone.run(["codex"])).reason, /^(could not verify|SSH exited 255)$/);
    assert.deepEqual(alone.startedHere, []);
  }
});

test("a start that fails here too reports both reasons and the seats that do run", async () => {
  const result = await upThereOrHere({ machine: "buildbox", specs: ["codex", "kimi"], say: () => {},
    there: async group => group.includes("kimi") ? refuse("signed out there") : { ok: true, seat: "codex" },
    here: async () => { throw new Error("signed out here"); } });
  assert.equal(result.ok, false);
  assert.deepEqual(result.seats, [{ seat: "codex", machine: "buildbox" }]);
  assert.match(result.reason, /signed out here.*buildbox.*signed out there/);
});

test("the options survive the trip to the other machine", () => {
  assert.deepEqual(upArgs({ task: "review", difficulty: "hard", persona: "codex-7", awaitContract: true, specs: ["codex"] }),
    ["--task", "review", "--difficulty", "hard", "--as", "codex-7", "--await-contract", "codex"]);
});

const ctx = { project: "demo", hub: "https://hub.example", env: { RELAY_SESSION: "test:demo" } };
const target = { label: "buildbox", ssh: "buildbox", available: true };

test("every refusal before the start command is marked, and nothing after it", async () => {
  const sent = [];
  const deps = { fallback: true, sync: () => {}, placements: async () => [target], get: async () => ({ ok: true, json: { peers: [] } }) };
  const run = answer => (_, args) => { sent.push(args.at(-1)); return answer(args.at(-1)); };
  const up = (over, context = ctx) => upElsewhere(context, "buildbox", ["codex"], { ...deps, ...over });
  const marked = error => error.nothingStarted === true;
  await assert.rejects(up({ placements: async () => [{ ...target, available: false, reason: "No fresh machine heartbeat." }] }), marked);
  await assert.rejects(up({ placements: async () => [] }), marked);
  await assert.rejects(up({ placements: async () => { throw new Error("hub down"); } }), marked);
  await assert.rejects(up({}, { ...ctx, hub: "http://127.0.0.1:4477" }), marked);
  await assert.rejects(up({ run: run(() => { throw new Error("Connection refused"); }) }), marked);
  await assert.rejects(up({ run: run(() => "welcome\nTRANTOR_CLI_MISSING") }), error => marked(error) && /not installed there/.test(error.message));
  assert.ok(sent.every(command => !command.includes("TRANTOR_UP_HERE")), "no start command went out");
  const dies = command => { if (command.includes("TRANTOR_UP_HERE")) throw new Error("SSH exited 255"); return "/usr/bin/trantor"; };
  await assert.rejects(up({ run: run(dies) }), error => error.message === "SSH exited 255" && !marked(error));
  assert.match(sent.at(-1), /TRANTOR_UP_REFUSE_SIGNED_OUT=1/);
});

test("a start with --machine sends one command and no new variable", async () => {
  const sent = [];
  const result = await upElsewhere(ctx, "buildbox", ["codex"], { sync: () => {}, placements: async () => [target],
    run: (_, args) => { sent.push(args.at(-1)); return JSON.stringify(refuse("No checkout")); } });
  assert.equal(result.reason, "No checkout");
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], /REFUSE_SIGNED_OUT/);
});

test("names on other machines are taken; names of this machine are not", async () => {
  const config = { machineLabel: "laptop", machines: { buildbox: {} } };
  const peers = [["codex", "buildbox"], ["codex-2", "laptop"], ["kimi", undefined], ["glm", "attic"]]
    .map(([name, machine]) => ({ session: `${name}:demo`, machine, online: false }));
  const get = async () => ({ ok: true, json: { peers: [...peers, { session: "dsh:other", machine: "buildbox" }] } });
  assert.deepEqual(await namesElsewhere(ctx, { config, get }), ["codex", "glm"]);
  assert.deepEqual(await namesElsewhere(ctx, { config: {}, get: () => assert.fail("no other machine to ask about") }), []);
  await assert.rejects(namesElsewhere(ctx, { config, get: async () => ({ ok: false }) }), /no seat started here/);
});

const peers = [];
const keeperCalls = [];
const keeperReports = [];
let healthCalls = 0;   // every /health question the stub hub answers
let placePlan = null;   // (requestBody) => a /machines/place answer; null means an old hub
let keeperView = null;  // a GET /machines/keeper answer, when a test needs the keeper's view
let keeperMode = null;  // drives the /health answer; "off" (or nothing armed) = the pre-keeper hub
const healthRows = ["buildbox"];   // machines the stub hub reports fresh health for
const hub = createServer((req, res) => {
  let raw = "";
  req.on("data", chunk => { raw += chunk; });
  req.on("end", () => {
    if (req.url === "/health") {
      healthCalls += 1;
      // What a keeper-enabled hub states (#19280 redesign): the client reads the mode here, once
      // per command. The keeper is on whenever the test armed a place plan or a failing/stale
      // keeper; "advise"/"off" say so themselves.
      const stated = keeperMode === "advise" ? "advise" : keeperMode === "off" ? "off"
        : keeperMode === "fail" || keeperMode === "stale" || placePlan ? "on" : "off";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, keeperMode: stated }));
      return;
    }
    if (req.url === "/machines/place" && (!placePlan || keeperMode === "off" || keeperMode === "fail" || keeperMode === "stale")) {
      // No plan and no mode: an old hub, which has no such route.
      res.statusCode = keeperMode === "fail" ? 500 : keeperMode === "stale" ? 401 : 404;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: keeperMode === "stale" ? "stale" : keeperMode === "fail" ? "the hub's store is not answering" : "not found" }));
      return;
    }
    if (req.url === "/machines/keeper" && keeperView) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(keeperView));
      return;
    }
    const rows = peers.map(row => ({ online: true, lastSeen: Date.now() + 60000, ...row }));
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch {}
    if (req.url === "/machines/place") keeperCalls.push(body);
    if (req.url === "/machines/place/report") keeperReports.push(body);
    const answer = req.url === "/machines/place" && placePlan ? placePlan(body)
      : req.url.startsWith("/peers") ? { peers: rows }
      : req.url.startsWith("/machines/health") ? { machines: healthRows.map(machine => ({ machine, ts: Date.now() })) }
      : { ok: true };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(answer));
  });
});
before(() => new Promise(done => hub.listen(0, "127.0.0.1", done)));
after(() => { hub.closeAllConnections(); hub.close(); });

function fixture({ config = { seatMachine: "buildbox" }, up = {}, upHosts = {}, probe = "echo /usr/bin/trantor" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "trantor-placed-up-"));
  const bin = join(dir, "bin"), bus = join(dir, ".agent-bus"), log = join(dir, "launch.log");
  mkdirSync(bin); mkdirSync(bus);
  writeFileSync(join(bus, "config.json"), JSON.stringify({ machineLabel: "laptop", machines: { buildbox: { ssh: "buildbox" } }, ...config }));
  writeFileSync(join(dir, "answer.json"), JSON.stringify(up));
  for (const [route, answer] of Object.entries(upHosts)) writeFileSync(join(dir, `up-${route}.json`), JSON.stringify(answer));
  const cli = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // Only node comes along from its folder, which may hold real agent CLIs too.
  symlinkSync(process.execPath, join(bin, "node"));
  cli("codex", "echo 'codex-cli 0.177.3'");
  // A remote start's answer can depend on the route it went to (a refusal on one machine, a
  // success on another); the route is the ssh argument right before the `exec` wrapper.
  cli("ssh", `pick="${dir}/answer.json"
for route in buildbox attic loft; do
  case "$*" in *" $route exec "*) [ -f "${dir}/up-$route.json" ] && pick="${dir}/up-$route.json";; esac
done
case "$*" in
  *TRANTOR_UP_HERE*) echo "ssh up" >> "${log}"; case "$*" in *TRANTOR_UP_REFUSE_SIGNED_OUT=1*) echo "ssh refuse-signed-out" >> "${log}";; esac; cat "$pick"; echo;;
  *"command -v trantor"*) ${probe};;
esac`);
  cli("tmux", `echo "tmux $*" >> "${log}"\ncase "$1" in has-session) exit 1;; display-message) echo %1;; esac`);
  cli("herdr", "exit 1");
  cli("osascript", "exit 0");
  // The one spelling of this machine that is not refused as a loopback hub.
  const address = `http://0.0.0.0:${hub.address().port}`;
  const env = drillEnv({ HOME: dir, PWD: dir, PATH: `${bin}:/usr/bin:/bin`, AGENT_BUS_DIR: bus, RELAY_PROJECT: "demo", RELAY_SESSION: "test:demo",
    CREW_HUB: address, RELAY_URL: address, CREW_MUX: "tmux", CREW_NO_PROC_KILL: "1", TRANTOR_NO_KEYCHAIN: "1", TRANTOR_SECRETS_BACKEND: "none",
    GIT_CEILING_DIRECTORIES: realpathSync(dirname(dir)) });
  return {
    dir, env,
    run: (args, extra = {}) => new Promise(done => {
      const child = spawn(process.execPath, [join(root, "bin/crew.mjs"), "up", ...args, "--json"], { cwd: dir, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"], timeout: 90000 });
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => { stdout += chunk; });
      child.stderr.on("data", chunk => { stderr += chunk; });
      child.on("close", code => done({ code, stderr, row: JSON.parse(stdout) }));
    }),
    launches: () => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(line => /^ssh up|crew-runner/.test(line)) : [],
    log: () => existsSync(log) ? readFileSync(log, "utf8") : "",
    close: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }),
  };
}
async function withFixture(options, body) {
  const f = fixture(options);
  try { await body(f); } finally { f.close(); }
}
const meantLines = stderr => stderr.split("\n").filter(line => line.includes("meant for buildbox"));

test("up without --machine starts on the default machine and names it", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "buildbox" });
  await withFixture({ up: { ok: true, action: "up", seat: "codex", moved: [] } }, async f => {
    const { code, row, stderr } = await f.run(["codex"]);
    assert.equal(code, 0, stderr);
    assert.deepEqual(row.seats, [{ seat: "codex", machine: "buildbox" }]);
    assert.equal("fallbackReason" in row, false);
    assert.deepEqual(f.launches(), ["ssh up"]);
  });
});

test("a refusal there starts the seat here under a name that is free on both machines", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "buildbox" }, { session: "codex-2:demo", machine: "laptop" });
  await withFixture({ up: refuse("No checkout for demo on this machine.") }, async f => {
    const { code, row, stderr } = await f.run(["codex"]);
    assert.equal(code, 0, stderr);
    assert.deepEqual(row.seats, [{ seat: "codex-2", machine: "laptop" }]);
    assert.match(row.fallbackReason, /No checkout for demo/);
    assert.equal(meantLines(stderr).length, 1, stderr);
    assert.ok(f.launches().some(line => line.includes("CREW_PERSONA=codex-2")));
  });
});

test("a machine that does not answer starts nothing there and the seat starts here", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "laptop" });
  await withFixture({ probe: "echo 'connect: Connection refused' >&2; exit 255" }, async f => {
    const { code, row, stderr } = await f.run(["codex"]);
    assert.equal(code, 0, stderr);
    assert.match(row.fallbackReason, /Connection refused/);
    assert.ok(!f.launches().includes("ssh up"));
  });
});

test("an unclear answer starts nothing here", async () => {
  await withFixture({ up: { ok: false, action: "up", seat: "codex", reason: "CREW INCOMPLETE" } }, async f => {
    const { code, row } = await f.run(["codex"]);
    assert.equal(code, 1);
    assert.equal(row.reason, "CREW INCOMPLETE");
    assert.deepEqual(f.launches(), ["ssh up"]);
  });
});

test("--machine never falls back, and --machine here never leaves", async () => {
  await withFixture({ up: refuse("No checkout") }, async f => {
    const there = await f.run(["codex", "--machine", "buildbox"]);
    assert.equal(there.code, 1);
    assert.equal(there.row.reason, "No checkout");
    assert.deepEqual(f.launches(), ["ssh up"]);
    peers.splice(0, peers.length, { session: "codex:demo", machine: "laptop" });
    const here = await f.run(["codex", "--machine", "here"]);
    assert.equal(here.code, 0, here.stderr);
    assert.deepEqual(here.row.seats, [{ seat: "codex", machine: "laptop" }]);
    assert.equal(f.launches().filter(line => line === "ssh up").length, 1);
  });
});

test("the other half says that nothing started only while that is certain", async () => {
  await withFixture({ config: {} }, async f => {
    const ssh = { TRANTOR_UP_HERE: "1", TRANTOR_EXPECT_MACHINE: "laptop" };
    const wrong = await f.run(["codex"], { ...ssh, TRANTOR_EXPECT_MACHINE: "attic" });
    assert.deepEqual([wrong.row.nothingStarted, wrong.code], [true, 1]);
    const noCheckout = await f.run(["codex"], ssh);
    assert.match(noCheckout.row.reason, /No checkout for demo/);
    assert.equal(noCheckout.row.nothingStarted, true);
    const noCli = await f.run(["kimi"]);
    assert.match(noCli.row.reason, /`kimi` command is not installed/);
    assert.equal(noCli.row.nothingStarted, true);
    const signedOut = await f.run(["codex"], { TRANTOR_UP_REFUSE_SIGNED_OUT: "1" });
    assert.match(signedOut.row.reason, /codex is signed out on this machine/);
    assert.equal(signedOut.row.nothingStarted, true);
    const broken = await f.run(["codex"], { CREW_MUX: "herdr" });
    assert.equal(broken.code, 1);
    assert.equal("nothingStarted" in broken.row, false, "a launch was attempted, so a seat may run");
  });
});

test("a claude seat is refused before the start where the user is root", async () => {
  assert.equal(claudeAsRootProblem(["codex", "claude"], 0), "Claude Code does not run unattended as root.");
  assert.equal(claudeAsRootProblem(["claude"], 501), "");
  assert.equal(claudeAsRootProblem(["codex"], 0), "");
  await withFixture({ config: {} }, async f => {
    writeFileSync(join(f.dir, "bin", "claude"), "#!/bin/sh\necho '2.1.300 (Claude Code)'\n", { mode: 0o755 });
    const asRoot = { NODE_OPTIONS: "--import data:text/javascript,process.getuid=()=>0" };
    const { code, row } = await f.run(["claude"], asRoot);
    assert.equal(code, 1);
    assert.equal(row.reason, "Claude Code does not run unattended as root.");
    assert.equal(row.nothingStarted, true);
    assert.deepEqual(f.launches(), []);
  });
});

test("a named seat that lives here stays here; an unknown default is here with the reason", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trantor-lives-here-"));
  try {
    mkdirSync(join(dir, ".agent-bus", "personas", "demo"), { recursive: true });
    writeFileSync(join(dir, ".agent-bus", "personas", "demo", "codex-3.json"), "{}");
    const at = { home: dir, project: "demo", statePath: join(dir, "rows") };
    assert.equal(seatLivingHere(at, { specs: ["codex-3"] }), "codex-3");
    assert.equal(seatLivingHere(at, { specs: ["codex"], persona: "codex-4" }), "");
    assert.equal(seatLivingHere(at, { specs: ["codex"] }), "");
  } finally { rmSync(dir, { recursive: true, force: true }); }
  peers.splice(0, peers.length, { session: "codex:demo", machine: "laptop" });
  await withFixture({ config: { seatMachine: "nosuch" } }, async f => {
    const { code, row, stderr } = await f.run(["codex"]);
    assert.equal(code, 0, stderr);
    assert.match(row.fallbackReason, /nosuch, which is not an added machine/);
    assert.match(stderr, /starting here: seatMachine names nosuch/);
  });
});

// #19113, the orchestrator's read of a31f1eb2 on the five real machines: a start that came over
// SSH asks the hub again and can be sent on; a seat living here can get a twin elsewhere; after a
// refusal nothing is offered and every failed try eats a slot for 10 minutes. These cover the fixes.
test("a start that came over SSH never asks the hub and starts where it is", async () => {
  peers.splice(0, peers.length);
  keeperCalls.length = 0;
  placePlan = () => ({ placements: [{ machine: "attic", state: "free", reason: "", reservation: { id: "r1", expiresMs: Date.now() + 600000 } }], machines: [], none: false, reservationMs: 600000 });
  try {
    await withFixture({ config: { seatMachine: "attic" } }, async f => {
      mkdirSync(join(f.dir, "demo", ".trantor"), { recursive: true });
      writeFileSync(join(f.dir, "demo", ".trantor", "project.json"), JSON.stringify({ id: "demo" }));
      const healthBefore = healthCalls;
      const { code, row, stderr } = await f.run(["codex"], { TRANTOR_UP_HERE: "1", TRANTOR_EXPECT_MACHINE: "laptop", TRANTOR_DEV_ROOT: f.dir });
      assert.equal(code, 0, stderr);
      assert.deepEqual(row.seats, [{ seat: "codex", machine: "laptop" }]);
      assert.deepEqual(keeperCalls, [], "the hub was never asked");
      assert.equal(healthCalls, healthBefore, "a start over ssh never questions /health either (#19281 finding 2)");
      assert.ok(!f.launches().includes("ssh up"), "not sent on to a third machine");
    });
  } finally { placePlan = null; }
});

test("--as of a seat that lives here never asks the hub", async () => {
  peers.splice(0, peers.length);
  keeperCalls.length = 0;
  placePlan = () => ({ placements: [{ machine: "attic", state: "free", reason: "", reservation: { id: "r1", expiresMs: Date.now() + 600000 } }], machines: [], none: false, reservationMs: 600000 });
  try {
    await withFixture({ config: { seatMachine: "attic" } }, async f => {
      mkdirSync(join(f.dir, ".agent-bus", "personas", "demo"), { recursive: true });
      writeFileSync(join(f.dir, ".agent-bus", "personas", "demo", "codex-3.json"), JSON.stringify({ persona: "codex-3", agent: "codex" }));
      const { code, row, stderr } = await f.run(["codex", "--as", "codex-3"]);
      assert.equal(code, 0, stderr);
      assert.deepEqual(keeperCalls, [], "the hub was never asked");
      assert.deepEqual(row.seats, [{ seat: "codex-3", machine: "laptop" }], "no twin elsewhere");
      assert.ok(!f.launches().includes("ssh up"));
    });
  } finally { placePlan = null; }
});

test("a doubtful sign-in is asked twice; a second no takes the next machine and gives the reservation back", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "buildbox" });
  keeperCalls.length = 0;
  keeperReports.length = 0;
  healthRows.push("attic");
  placePlan = body => {
    const exclude = new Set(body.exclude || []);
    const machine = ["attic", "buildbox"].find(one => !exclude.has(one));
    return { placements: machine ? [{ machine, state: "free", reason: "", reservation: { id: `r-${machine}`, expiresMs: Date.now() + 600000 } }] : [],
      machines: [], none: !machine, reservationMs: 600000 };
  };
  try {
    await withFixture({
      config: { seatMachine: "buildbox", machines: { buildbox: { name: "Build box", ssh: "buildbox" }, attic: { name: "Attic box", ssh: "attic" } } },
      up: { ok: true, action: "up", seat: "codex", moved: [] },
      upHosts: { attic: { ok: false, action: "up", seat: "codex", reason: "codex is signed out on this machine", nothingStarted: true } },
    }, async f => {
      const { code, row, stderr } = await f.run(["codex"]);
      assert.equal(code, 0, stderr);
      assert.deepEqual(row.seats, [{ seat: "codex", machine: "buildbox" }]);
      assert.match(stderr, /asking again to be sure/);
      assert.equal(keeperCalls.length, 2, "the refusal asked the keeper again at once");
      assert.deepEqual(keeperCalls[1].exclude, ["attic"]);
      assert.equal(keeperCalls[0].prefer, "buildbox", "the configured seatMachine went along as the preference");
      assert.deepEqual(keeperCalls[0].hosts, { buildbox: "buildbox", attic: "attic" }, "the label -> computer map went along");
      assert.ok(keeperReports.some(report => report.id === "r-attic" && report.failed === true), "the refused reservation was given back, not held for the TTL");
      assert.ok(keeperReports.some(report => report.id === "r-buildbox" && !report.failed), "the used reservation reported in");
    });
  } finally { placePlan = null; healthRows.splice(healthRows.indexOf("attic"), 1); }
});

test("two seats take two machines: each spec starts on its own placement, never both on the first", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "buildbox" }, { session: "claude:demo", machine: "attic" });
  keeperCalls.length = 0;
  keeperReports.length = 0;
  healthRows.push("attic");
  // Emulate the keeper: each ask reserves what it places; a failed report gives the slot back.
  // Per-agent asks (D of #19274) ask once per agent, so the reservation counting is what keeps
  // the second agent off the first agent's machine.
  const reserved = new Set();
  placePlan = body => {
    for (const report of keeperReports) if (report.failed) reserved.delete(String(report.id || "").replace(/^r-/, ""));
    const free = ["buildbox", "attic"].filter(m => !reserved.has(m));
    const placements = free.slice(0, body.count).map(machine => ({ machine, state: "free", reason: "", reservation: { id: `r-${machine}`, expiresMs: Date.now() + 600000 } }));
    for (const one of placements) reserved.add(one.machine);
    return { placements, machines: [], none: placements.length < body.count, reservationMs: 600000 };
  };
  try {
    await withFixture({
      config: { seatMachine: "buildbox", machines: { buildbox: { name: "Build box", ssh: "buildbox" }, attic: { name: "Attic box", ssh: "attic" } } },
      upHosts: { buildbox: { ok: true, action: "up", seat: "codex", moved: [] }, attic: { ok: true, action: "up", seat: "claude", moved: [] } },
    }, async f => {
      const { code, row, stderr } = await f.run(["codex", "claude"]);
      assert.equal(code, 0, stderr);
      assert.deepEqual(row.seats, [{ seat: "codex", machine: "buildbox" }, { seat: "claude", machine: "attic" }]);
      assert.equal(f.launches().filter(line => line === "ssh up").length, 2, "one start per machine, not both on the first");
      assert.ok(keeperReports.some(report => report.id === "r-buildbox" && !report.failed));
      assert.ok(keeperReports.some(report => report.id === "r-attic" && !report.failed));
    });
  } finally { placePlan = null; healthRows.splice(healthRows.indexOf("attic"), 1); }
});

test("no fresh heartbeat anywhere: the keeper knows nothing, the local rules decide, said in one line", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "laptop" });
  keeperCalls.length = 0;
  placePlan = () => ({ placements: [], machines: [
    { machine: "laptop", state: "away", reason: "no heartbeat for 3700s", loadPct: null, memPct: null, swapPct: null, diskFreePct: null, cores: 8, platform: null, slots: 0, taken: 0, left: 0 },
  ], none: true, reservationMs: 600000 });
  try {
    await withFixture({ config: {} }, async f => {
      const { code, row, stderr } = await f.run(["codex"]);
      assert.equal(code, 0, stderr);
      assert.deepEqual(row.seats, [{ seat: "codex", machine: "laptop" }], "the seat starts here, as before the keeper");
      assert.match(stderr, /no fresh heartbeat/i);
      assert.ok(f.launches().some(line => line.includes("crew-runner")), "a local start ran");
      assert.ok(!f.launches().includes("ssh up"));
    });
  } finally { placePlan = null; }
});

test("a hub-chosen machine without the trantor CLI is refused before the start and the next machine takes the seat", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "buildbox" });
  keeperCalls.length = 0;
  keeperReports.length = 0;
  healthRows.push("attic");
  placePlan = body => {
    const exclude = new Set(body.exclude || []);
    const machine = ["attic", "buildbox"].find(one => !exclude.has(one));
    return { placements: machine ? [{ machine, state: "free", reason: "", reservation: { id: `r-${machine}`, expiresMs: Date.now() + 600000 } }] : [],
      machines: [], none: !machine, reservationMs: 600000 };
  };
  try {
    await withFixture({
      config: { seatMachine: "buildbox", machines: { buildbox: { name: "Build box", ssh: "buildbox" }, attic: { name: "Attic box", ssh: "attic" } } },
      probe: "case \"$*\" in *attic*) echo TRANTOR_CLI_MISSING;; *) echo /usr/bin/trantor;; esac",
      upHosts: { buildbox: { ok: true, action: "up", seat: "codex", moved: [] } },
    }, async f => {
      const { code, row, stderr } = await f.run(["codex"]);
      assert.equal(code, 0, stderr);
      assert.deepEqual(row.seats, [{ seat: "codex", machine: "buildbox" }], "the CLI-less machine is skipped, not an unclear stop");
      assert.equal(keeperCalls.length, 2, "the refusal asked the keeper again at once");
      assert.equal(f.launches().filter(line => line === "ssh up").length, 1, "no start command went to the machine without the CLI");
      assert.ok(keeperReports.some(report => report.id === "r-attic" && report.failed === true && /not installed/.test(report.reason || "")));
      assert.ok(f.log().split("\n").filter(line => line === "ssh refuse-signed-out").length >= 1, "the start carried the signed-out refusal order");
    });
  } finally { placePlan = null; healthRows.splice(healthRows.indexOf("attic"), 1); }
});

test("the hub picks this machine and the start fails here: the reservation is given back at once, not held", async () => {
  peers.splice(0, peers.length);
  keeperCalls.length = 0;
  keeperReports.length = 0;
  placePlan = () => ({ placements: [{ machine: "laptop", state: "free", reason: "", reservation: { id: "r-laptop", expiresMs: Date.now() + 600000 } }],
    machines: [], none: false, reservationMs: 600000 });
  try {
    await withFixture({ config: {} }, async f => {
      // kimi has no CLI in this world, so the local start refuses before anything spawns.
      const { code, row, stderr } = await f.run(["kimi"]);
      assert.equal(code, 1);
      assert.match(row.reason, /not installed/);
      assert.ok(keeperReports.some(report => report.id === "r-laptop" && report.failed === true && /not installed/.test(report.reason || "")),
        "a failed local start gives the reservation back at once, not for the TTL");
      assert.ok(!f.launches().includes("ssh up"));
    });
  } finally { placePlan = null; }
});

test("an unclear answer from a hub-chosen machine stops everything: no next machine, never here", async () => {  peers.splice(0, peers.length, { session: "codex:demo", machine: "attic" });
  keeperCalls.length = 0;
  keeperReports.length = 0;
  healthRows.push("attic");
  placePlan = () => ({ placements: [
    { machine: "attic", state: "free", reason: "", reservation: { id: "r-attic", expiresMs: Date.now() + 600000 } },
    { machine: "buildbox", state: "free", reason: "", reservation: { id: "r-buildbox", expiresMs: Date.now() + 600000 } },
  ], machines: [], none: false, reservationMs: 600000 });
  try {
    await withFixture({
      config: { seatMachine: "buildbox", machines: { buildbox: { name: "Build box", ssh: "buildbox" }, attic: { name: "Attic box", ssh: "attic" } } },
      upHosts: { attic: { ok: false, action: "up", seat: "codex", reason: "CREW INCOMPLETE" } },
    }, async f => {
      const { code, row, stderr } = await f.run(["codex"]);
      assert.equal(code, 1);
      assert.equal(keeperCalls.length, 1, "a seat may be running on attic: the next machine is never tried");
      assert.ok(!("nothingStarted" in row), "the start is uncertain, so nothing is claimed unstarted");
      assert.ok(!f.launches().some(line => line.includes("crew-runner")), "nothing started here either");
      assert.ok(!keeperReports.some(report => report.id === "r-attic"), "the uncertain machine's reservation stays: a seat may be running there");
      const released = keeperReports.find(report => report.id === "r-buildbox");
      assert.ok(released?.failed, "the untried machine's slot goes back at once (K)");
      assert.match(row.reason, /attic/);
    });
  } finally { placePlan = null; healthRows.splice(healthRows.indexOf("attic"), 1); }
});

// #19113, fault 10 of #19196: TRANTOR_UP_HERE=1 set by a person (no TRANTOR_EXPECT_MACHINE, so the
// start did not come over SSH) must keep the seat here, like base and the docs — the keeper is
// never asked.
test("TRANTOR_UP_HERE=1 set by a person keeps the seat here and never asks the hub", async () => {
  peers.splice(0, peers.length);
  keeperCalls.length = 0;
  keeperReports.length = 0;
  placePlan = () => ({ placements: [{ machine: "attic", state: "free", reason: "", reservation: { id: "r-attic", expiresMs: Date.now() + 600000 } }],
    machines: [], none: false, reservationMs: 600000 });
  try {
    await withFixture({ config: { seatMachine: "buildbox", machines: { buildbox: { name: "Build box", ssh: "buildbox" }, attic: { name: "Attic box", ssh: "attic" } } } }, async f => {
      const healthBefore = healthCalls;
      const { code, row, stderr } = await f.run(["codex"], { TRANTOR_UP_HERE: "1" });
      assert.equal(code, 0, stderr);
      assert.deepEqual(keeperCalls, [], "the hub was never asked");
      assert.equal(healthCalls, healthBefore, "a pinned start never questions /health either (#19281 finding 2)");
      assert.deepEqual(row.seats, [{ seat: "codex", machine: "laptop" }], "the seat stays here, as base and the docs say");
      assert.ok(!f.launches().includes("ssh up"), "no start went to the keeper's machine");
      assert.match(stderr, /TRANTOR_UP_HERE=1 is set/);
    });
  } finally { placePlan = null; }
});

// #19113, fault 14 of #19196: `up --json` must name the seats when the hub picks this machine.
test("the hub picks this machine: up --json names the seats that start here", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "attic" });
  keeperCalls.length = 0;
  keeperReports.length = 0;
  placePlan = () => ({ placements: [{ machine: "laptop", state: "free", reason: "", reservation: { id: "r-laptop", expiresMs: Date.now() + 600000 } }],
    machines: [], none: false, reservationMs: 600000 });
  try {
    await withFixture({ config: {} }, async f => {
      const { code, row, stderr } = await f.run(["codex"]);
      assert.equal(code, 0, stderr);
      assert.match(stderr, /the hub chose this machine/);
      assert.deepEqual(row.seats, [{ seat: "codex", machine: "laptop" }], "the json answer names the local seat");
      assert.ok(keeperReports.some(report => report.id === "r-laptop" && !report.failed));
      assert.ok(!f.launches().includes("ssh up"));
    });
  } finally { placePlan = null; }
});

// #19113, decision B of #19274: one keeper mode for the whole hub. Off answers like an old hub and
// the old rules decide; advise says what the keeper would have chosen in one line, old rules decide.
test("keeper off answers like an old hub: the default machine takes the seat", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "buildbox" });
  keeperCalls.length = 0;
  keeperMode = "off";
  try {
    await withFixture({ up: { ok: true, action: "up", seat: "codex", moved: [] } }, async f => {
      const { code, row, stderr } = await f.run(["codex"]);
      assert.equal(code, 0, stderr);
      assert.deepEqual(row.seats, [{ seat: "codex", machine: "buildbox" }], "old rules: the configured default machine");
      assert.ok(f.launches().includes("ssh up"));
      assert.equal(keeperCalls.length, 0, "off is read from /health: the hub is never asked");
    });
  } finally { keeperMode = null; }
});

test("keeper off: seatMachine=here keeps the seat here", async () => {
  peers.splice(0, peers.length);
  keeperMode = "off";
  try {
    await withFixture({ config: { seatMachine: "here" } }, async f => {
      const healthBefore = healthCalls;
      const { code, row, stderr } = await f.run(["codex"]);
      assert.equal(code, 0, stderr);
      assert.deepEqual(row.seats, [{ seat: "codex", machine: "laptop" }]);
      assert.ok(!f.launches().includes("ssh up"), "no remote start when the setting names this machine");
      assert.equal(healthCalls, healthBefore, "a machine named 'here' never questions /health (#19281 finding 2)");
    });
  } finally { keeperMode = null; }
});

test("keeper advise: the old rules decide and start first; one dry line says what it would have chosen", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "buildbox" });
  keeperMode = "advise";
  keeperReports.length = 0;
  keeperCalls.length = 0;
  placePlan = () => ({ advisory: true, placements: [{ machine: "attic", state: "free", reason: "calmer", reservation: { id: "r-adv", expiresMs: Date.now() + 600000 } }], machines: [], none: false });
  try {
    await withFixture({ up: { ok: true, action: "up", seat: "codex", moved: [] } }, async f => {
      const { code, row, stderr } = await f.run(["codex"]);
      assert.equal(code, 0, stderr);
      assert.deepEqual(row.seats, [{ seat: "codex", machine: "buildbox" }], "the usual rules decide and start first, not the advice");
      assert.ok(f.launches().includes("ssh up"));
      assert.match(stderr, /the keeper would have chosen codex on attic — nothing was held/);
      assert.equal(keeperCalls.length, 1, "exactly one advice ask, after the start");
      assert.equal(keeperCalls[0].dry, true, "the ask held nothing");
      assert.equal(keeperCalls[0].agent, "codex", "the ask names the agent (#19281 finding 4)");
      assert.equal(keeperReports.length, 0, "advice holds no slot: nothing to report");
    });
  } finally { keeperMode = null; placePlan = null; }
});

test("keeper advise names the agent: a machine that cannot run it is not proposed for it, one ask per agent", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "buildbox" }, { session: "claude:demo", machine: "buildbox" });
  keeperMode = "advise";
  keeperReports.length = 0;
  keeperCalls.length = 0;
  // buildbox cannot run codex (signed out); every machine runs claude. A codex ask must not name
  // buildbox, a claude ask may.
  placePlan = body => body.agent === "codex"
    ? { advisory: true, placements: [{ machine: "attic", state: "free", reason: "calmer", reservation: { id: "r-codex", expiresMs: Date.now() + 600000 } }], machines: [], none: false }
    : { advisory: true, placements: [{ machine: "buildbox", state: "free", reason: "", reservation: { id: "r-claude", expiresMs: Date.now() + 600000 } }], machines: [], none: false };
  try {
    await withFixture({ up: { ok: true, action: "up", seat: "codex", moved: [] } }, async f => {
      const { code, row, stderr } = await f.run(["claude", "codex"]);
      assert.equal(code, 0, stderr);
      assert.ok(f.launches().includes("ssh up"), "the usual rules decided and the start went to the default machine");
      assert.match(stderr, /the keeper would have chosen claude on buildbox, codex on attic — nothing was held/);
      assert.equal(keeperCalls.length, 2, "one dry ask per agent, all in the advise second");
      assert.deepEqual(keeperCalls.map(one => one.agent).sort(), ["claude", "codex"]);
      assert.ok(keeperCalls.every(one => one.dry === true), "both asks held nothing");
      assert.equal(keeperReports.length, 0, "advice holds no slot: nothing to report");
    });
  } finally { keeperMode = null; placePlan = null; }
});

// #19113, finding A of #19274: a failed answer of the hub (401/403/500/clock/lost) never means
// "start here" by itself. The real reason is said in plain words; a named default machine is used;
// with no machine named, nothing starts and the line says what to do.
test("a failed hub answer says its reason; no machine named means nothing starts here", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "buildbox" });
  keeperMode = "fail";
  try {
    await withFixture({ config: {} }, async f => {
      const { code, row, stderr } = await f.run(["codex"]);
      assert.equal(code, 1, stderr);
      assert.match(stderr, /the hub could not place the seat: .*store is not answering/);
      assert.match(stderr, /no default machine is set/);
      assert.match(stderr, /--machine|seatMachine/);
      assert.ok(!f.launches().includes("ssh up"), "nothing starts remotely either");
      assert.equal(row.ok, false);
    });
  } finally { keeperMode = null; }
});

test("a failed hub answer with a default machine: the default is used, the reason said", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "buildbox" });
  keeperMode = "fail";
  try {
    await withFixture({ up: { ok: true, action: "up", seat: "codex", moved: [] } }, async f => {
      const { code, row, stderr } = await f.run(["codex"]);
      assert.equal(code, 0, stderr);
      assert.match(stderr, /the hub could not place the seat: .*store is not answering/);
      assert.deepEqual(row.seats, [{ seat: "codex", machine: "buildbox" }], "the configured default machine decides");
      assert.ok(f.launches().includes("ssh up"));
    });
  } finally { keeperMode = null; }
});

test("a stale signature reads as the clock being off", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "buildbox" });
  keeperMode = "stale";
  try {
    await withFixture({ up: { ok: true, action: "up", seat: "codex", moved: [] } }, async f => {
      const { code, stderr } = await f.run(["codex"]);
      assert.equal(code, 0, stderr);
      assert.match(stderr, /clock/i);
    });
  } finally { keeperMode = null; }
});

// #19113, finding C of #19274: a configured default the keeper reads as "away" is probed over SSH
// (the old rules) and the seat says so; the fresh sample is posted as a beat for the keeper.
test("refreshStaleBeat: away is probed and the beat posted; fresh, unknown and unseen stay untouched", async () => {
  const config = { machineLabel: "laptop", machines: { buildbox: { ssh: "buildbox" } } };
  const health = { machine: "buildbox", cpuPct: 5, memUsed: 1, memTotal: 32e9, cores: 8, diskFree: 300e9, diskTotal: 500e9, ts: 1 };
  const away = () => ({ ok: true, json: { machines: [{ machine: "buildbox", state: "away", reason: "no heartbeat for 120s" }] } });
  let beats = 0;
  const probed = await refreshStaleBeat("demo", "buildbox", { config, get: away, post: async () => { beats += 1; return { ok: true }; }, probe: () => ({ machine: "buildbox", health }) });
  assert.deepEqual(probed, { state: "probed", now: "it answers" });
  assert.equal(beats, 1, "the fresh sample is posted as a beat");
  const fresh = await refreshStaleBeat("demo", "buildbox", { config,
    get: () => ({ ok: true, json: { machines: [{ machine: "buildbox", state: "free" }] } }),
    post: async () => assert.fail("no beat for a fresh machine"), probe: () => assert.fail("no probe for a fresh machine") });
  assert.deepEqual(fresh, { state: "fresh" });
  const dead = await refreshStaleBeat("demo", "buildbox", { config, get: away,
    post: async () => assert.fail("no beat for a dead machine"), probe: () => { throw new Error("Connection refused"); } });
  assert.equal(dead.state, "away");
  assert.match(dead.now, /Connection refused/);
  const unknown = await refreshStaleBeat("demo", "buildbox", { config,
    get: () => ({ ok: true, json: {} }), post: async () => assert.fail("no beat without a keeper view"), probe: () => assert.fail("no probe without a keeper view") });
  assert.deepEqual(unknown, { state: "unknown" });
  const alien = await refreshStaleBeat("demo", "attic", { config,
    get: away, post: async () => assert.fail("no beat for an unadded machine"), probe: () => assert.fail("no probe for an unadded machine") });
  assert.deepEqual(alien, { state: "unknown" });
});

test("a configured default with no fresh heartbeat is probed over SSH and the seat says so", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "buildbox" });
  keeperView = { machines: [{ machine: "buildbox", state: "away", reason: "no heartbeat for 120s" }] };
  // The keeper knows nothing fresh anywhere: the usual rules decide, and they use the default.
  placePlan = () => ({ placements: [], machines: keeperView.machines, none: true });
  try {
    await withFixture({ up: { ok: true, action: "up", seat: "codex", moved: [] } }, async f => {
      const { code, row, stderr } = await f.run(["codex"]);
      assert.equal(code, 0, stderr);
      assert.match(stderr, /buildbox has no fresh heartbeat — probed over SSH: no answer/);
      assert.deepEqual(row.seats, [{ seat: "codex", machine: "buildbox" }], "the old rules use the configured default, said");
    });
  } finally { keeperView = null; placePlan = null; }
});

// #19113, finding D of #19274: each seat of a start is judged for its own agent — one refused
// agent rules nothing out for the others.
test("a machine that refuses claude still takes codex: each agent is judged on its own", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "buildbox" });
  keeperCalls.length = 0;
  keeperReports.length = 0;
  placePlan = body => body.agent === "claude"
    ? { placements: [], machines: [{ machine: "buildbox", state: "refused", reason: "no claude CLI there" }], none: true }
    : { placements: [{ machine: "buildbox", state: "free", reason: "", reservation: { id: "r-codex", expiresMs: Date.now() + 600000 } }], machines: [], none: false };
  try {
    await withFixture({ upHosts: { buildbox: { ok: true, action: "up", seat: "codex", moved: [] } } }, async f => {
      const { code, row, stderr } = await f.run(["claude", "codex"]);
      assert.equal(code, 1, stderr);
      assert.deepEqual(keeperCalls.map(call => call.agent), ["claude", "codex", "claude"], "each agent its own ask; the refused agent is re-asked with its exclude");
      assert.deepEqual(keeperCalls[1].exclude, [], "claude's refusal excludes buildbox only for claude");
      assert.deepEqual(keeperCalls[2].exclude, [], "the keeper's refusal lives hub-side per agent; the client's exclude is for client-side refusals only");
      assert.equal(row.seat, "codex", "codex started on buildbox");
      assert.match(stderr, /started codex/);
      assert.match(stderr, /not started: claude/);
    });
  } finally { placePlan = null; }
});

// #19274, finding K: a start that breaks off holds no slots for the seats never tried — the
// unprocessed placements are given back at once, not held for the TTL.
test("a start that breaks off releases the seats not yet tried", async () => {
  peers.splice(0, peers.length, { session: "codex:demo", machine: "buildbox" });
  keeperCalls.length = 0;
  keeperReports.length = 0;
  placePlan = body => ({ placements: [
    { machine: "buildbox", state: "free", reason: "", reservation: { id: "r-first", expiresMs: Date.now() + 600000 } },
    { machine: "attic", state: "free", reason: "", reservation: { id: "r-rest", expiresMs: Date.now() + 600000 } },
  ].slice(0, body.count), machines: [], none: false });
  try {
    await withFixture({
      config: { seatMachine: "buildbox", machines: { buildbox: { name: "Build box", ssh: "buildbox" }, attic: { name: "Attic box", ssh: "attic" } } },
      upHosts: { buildbox: { ok: false, action: "up", seat: "codex", reason: "CREW INCOMPLETE" } },
    }, async f => {
      const { code, stderr } = await f.run(["codex", "codex"]);
      assert.equal(code, 1, stderr);
      const rest = keeperReports.find(report => report.id === "r-rest");
      assert.ok(rest, "the untried seat's reservation was reported");
      assert.equal(rest.failed, true);
      assert.match(rest.reason || "", /broke off/);
    });
  } finally { placePlan = null; }
});

// #19274, finding L: a dry run says what the keeper would do — not "starting here" while the live
// start would leave. The dry ask holds no slot.
test("a dry run says what the keeper would do", async () => {
  peers.splice(0, peers.length);
  keeperReports.length = 0;
  keeperCalls.length = 0;
  placePlan = body => ({ advisory: true, placements: [{ machine: "buildbox", state: "free", reason: "", reservation: { id: "r-dry", expiresMs: Date.now() + 600000 } }].slice(0, body.count), machines: [], none: false });
  try {
    await withFixture({}, async f => {
      const { code, row, stderr } = await f.run(["codex", "--dry-run"]);
      assert.equal(code, 0, stderr);
      assert.equal(row.dryRun, true);
      assert.deepEqual(row.seats, [{ seat: "codex", machine: "buildbox" }]);
      assert.match(stderr, /dry run: the keeper would start codex on buildbox/);
      assert.doesNotMatch(stderr, /starting here/);
      assert.equal(keeperReports.length, 0, "a dry ask holds no slot to report");
      assert.equal(keeperCalls[0].dry, true, "the ask said it was a dry run");
    });
  } finally { placePlan = null; }
});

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
const hub = createServer((req, res) => {
  const rows = peers.map(row => ({ online: true, lastSeen: Date.now() + 60000, ...row }));
  const body = req.url.startsWith("/peers") ? { peers: rows } : req.url.startsWith("/machines/health") ? { machines: [{ machine: "buildbox", ts: Date.now() }] } : { ok: true };
  req.resume();
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
});
before(() => new Promise(done => hub.listen(0, "127.0.0.1", done)));
after(() => { hub.closeAllConnections(); hub.close(); });

function fixture({ config = { seatMachine: "buildbox" }, up = {}, probe = "echo /usr/bin/trantor" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "trantor-placed-up-"));
  const bin = join(dir, "bin"), bus = join(dir, ".agent-bus"), log = join(dir, "launch.log");
  mkdirSync(bin); mkdirSync(bus);
  writeFileSync(join(bus, "config.json"), JSON.stringify({ machineLabel: "laptop", machines: { buildbox: { ssh: "buildbox" } }, ...config }));
  writeFileSync(join(dir, "answer.json"), JSON.stringify(up));
  const cli = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // Only node comes along from its folder, which may hold real agent CLIs too.
  symlinkSync(process.execPath, join(bin, "node"));
  cli("codex", "echo 'codex-cli 0.177.3'");
  cli("ssh", `case "$*" in *TRANTOR_UP_HERE*) echo "ssh up" >> "${log}"; cat "${dir}/answer.json"; echo;; *"command -v trantor"*) ${probe};; esac`);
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

#!/usr/bin/env node
// #18151: `trantor new <name> --start <kickoff file>` stands a new project up and starts its orchestrator in
// Trantor. It works from another project's shell and gives that shell no hold on anything that exists.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const ROOT = process.cwd();
const HERDR = `#!/usr/bin/env node
const fs = require("node:fs"), home = process.env.HOME, args = process.argv.slice(2), verb = args[0] + " " + args[1];
const out = result => { console.log(JSON.stringify({ result })); process.exit(0); };
const seen = ["TRANTOR_ORCH", "TRANTOR_SEAT", "CLAUDECODE", "RELAY_SESSION", "HERDR_PANE_ID"].filter(key => process.env[key]);
fs.appendFileSync(home + "/herdr.log", JSON.stringify({ args, seen }) + "\\n");
if (verb === "workspace list") out({ workspaces: [] });
if (verb === "workspace create") { if (fs.existsSync(home + "/herdr-broken")) process.exit(1); out({ workspace: { workspace_id: "W7" }, root_pane: { pane_id: "W7:p1" } }); }
if (verb === "pane run") {
  const script = /^\\. '?([^']+)'?$/.exec(args[3])?.[1];
  fs.appendFileSync(home + "/launches", JSON.stringify(script ? fs.readFileSync(script, "utf8") : args[3]) + "\\n");
}
if (verb === "pane process-info") out({ process_info: { shell_pid: 1, foreground_processes: [] } });
out({});
`;

let hub, home, bus, dev;
const tool = (name, body) => { const file = join(home, "bin", name); writeFileSync(file, body); chmodSync(file, 0o755); return file; };
const KICKOFF = "Build the thing.\nIt's in the brief: copy /tmp/inputs/spec.md first, then run \"npm test\" && report $HOME.";

before(async () => { hub = await startTestHub(); });
after(async () => { await hub?.stop(); });
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(process.env.TMPDIR, "ns-")));
  bus = join(home, ".agent-bus"); dev = join(home, "dev");
  for (const path of [bus, dev, join(home, "bin")]) mkdirSync(path, { recursive: true });
  tool("herdr", HERDR);
  tool("claude", "#!/bin/sh\necho '2.1.340 (Claude Code)'\n");
  tool("graft", "#!/bin/sh\nexit 0\n");
  tool("fake-ps", "#!/bin/sh\nexit 0\n");
  writeFileSync(join(home, "kickoff.md"), KICKOFF);
});

const operator = () => drillEnv({ HOME: home, AGENT_BUS_DIR: bus, RELAY_DATA_DIR: bus, RELAY_URL: hub.base, TRANTOR_DEV_ROOT: dev,
  PATH: `${join(home, "bin")}:${process.env.PATH}`, TRANTOR_HERDR_BIN: join(home, "bin", "herdr"), HERDR_SOCKET_PATH: join(home, "no.sock"),
  TRANTOR_PS_BIN: join(home, "bin", "fake-ps"), TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_NO_KEYCHAIN: "1", TRANTOR_SECRETS_BACKEND: "file",
  CLAUDECODE: "", CODEX_THREAD_ID: "", KIMI_SESSION_ID: "", KIMI_CODE_SESSION_ID: "" });
// What the shell of another project's orchestrator carries.
const agent = () => ({ ...operator(), TRANTOR_ORCH: "another", CLAUDECODE: "1", RELAY_SESSION: "testbox:another", HERDR_PANE_ID: "W1:p1" });

const run = (args, env) => new Promise(resolve => {
  const child = spawn(process.execPath, [join(ROOT, "bin/new.mjs"), ...args], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", data => { stdout += data; });
  child.stderr.on("data", data => { stderr += data; });
  child.once("close", code => resolve({ code, stdout, stderr }));
});
const lines = name => (existsSync(join(home, name)) ? readFileSync(join(home, name), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : []);
const start = (name, extra = [], env = agent()) => run([name, "--start", join(home, "kickoff.md"), ...extra], env);

function refused(ran, pattern, name) {
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.match(ran.stderr, pattern);
  assert.equal(existsSync(join(dev, name)), false, "no folder is left behind");
  assert.deepEqual(lines("launches"), []);
}

test("another project's shell starts a new project, asking before it acts, and gets no pane handle", async () => {
  const ran = await start("fresh-one");
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  const [command, ...more] = lines("launches");
  assert.equal(more.length, 0);
  assert.ok(command.includes(KICKOFF.replaceAll("'", `'\\''`)), command);
  assert.match(command, /'?claude'? .*--permission-mode default .*--session-id \S+ 'Kickoff/s);
  assert.doesNotMatch(command, /dangerously/);
  assert.match(command, /TRANTOR_ORCH=fresh-one/);
  assert.match(command, /RELAY_PROJECT=fresh-one/);
  assert.doesNotMatch(command, /another/);
  assert.deepEqual(lines("herdr.log").flatMap(call => call.seen), [], "herdr is called without the caller's identity");
  assert.doesNotMatch(ran.stdout + ran.stderr, /W7|herdr:/);
  assert.match(ran.stdout, /orchestrator started in Trantor/);
  assert.equal(JSON.parse(readFileSync(join(bus, "autonomy.json"), "utf8")).projects["fresh-one"].harness, "prompt");
});

test("the name may come after the flag", async () => {
  const ran = await run(["--start", join(home, "kickoff.md"), "late-name"], agent());
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  assert.ok(existsSync(join(dev, "late-name", "CLAUDE.md")));
});

test("an agent shell never gets bypass, the operator may", async () => {
  refused(await start("loose", ["--permissions", "bypass"]), /asks before it acts.*--permissions bypass/s, "loose");
  const ran = await start("loose", ["--permissions", "bypass"], operator());
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  assert.match(lines("launches")[0], /--dangerously-skip-permissions/);
});

test("an existing folder is refused, an empty one too, and --adopt with it", async () => {
  mkdirSync(join(dev, "there"));
  const ran = await start("there");
  assert.equal(ran.code, 1, ran.stdout);
  assert.match(ran.stderr, /--start is only for a new project.*already exists/s);
  assert.equal(existsSync(join(dev, "there", "CLAUDE.md")), false);
  assert.deepEqual(lines("launches"), []);
  refused(await start("adopted", ["--adopt"]), /--start .*--adopt/, "adopted");
});

test("a name Trantor already knows is refused, on this Mac and on the hub", async () => {
  writeFileSync(join(bus, "orch-sessions.txt"), "Known\tsome-session\tclaude\t\n");
  refused(await start("known"), /"known" is already a project/, "known");
  const marked = await run(["elsewhere", "--dir", dev, "--permissions", "ask"], operator());
  assert.equal(marked.code, 0, marked.stderr);
  refused(await start("elsewhere", ["--dir", join(home, "other")]), /already (a project|exists)/, "../other/elsewhere");
  const posted = await fetch(`${hub.base}/task`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ project: "on-the-hub", title: "x", by: "t" }) });
  assert.ok(posted.ok, `hub ${posted.status}`);
  refused(await start("on-the-hub"), /"on-the-hub" is already a project/, "on-the-hub");
});

test("a kickoff that is missing or empty leaves nothing behind", async () => {
  refused(await run(["nokick", "--start", join(home, "gone.md")], agent()), /kickoff file not found/, "nokick");
  writeFileSync(join(home, "empty.md"), " \n");
  refused(await run(["nokick", "--start", join(home, "empty.md")], agent()), /kickoff file is empty/, "nokick");
  refused(await run(["nokick", "--start"], agent()), /--start takes a kickoff file/, "nokick");
});

test("when the pane cannot be made it says the project exists and what to do", async () => {
  writeFileSync(join(home, "herdr-broken"), "");
  const ran = await start("half");
  assert.equal(ran.code, 1, ran.stdout);
  assert.ok(existsSync(join(dev, "half", "CLAUDE.md")));
  assert.match(ran.stderr, /half was created, but its orchestrator did not start/);
  assert.match(ran.stderr, /Open half in the Trantor app/);
  assert.doesNotMatch(ran.stderr, /W7/);
  rmSync(join(home, "herdr-broken"));
});

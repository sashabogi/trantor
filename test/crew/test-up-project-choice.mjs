import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const requests = [];
const hub = createServer((req, res) => {
  requests.push(req.url);
  const project = new URL(req.url, "http://localhost").searchParams.get("project");
  const body = req.url.startsWith("/peers")
    ? { peers: [{ session: `codex:${project}`, online: true, machine: "buildbox", lastSeen: Date.now() }] }
    : req.url.startsWith("/machines/health") ? { machines: [{ machine: "buildbox", ts: Date.now() }] } : { ok: true };
  req.resume(); res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body));
});
before(() => new Promise(done => hub.listen(0, "127.0.0.1", done)));
after(() => { hub.closeAllConnections(); hub.close(); });

async function fixture(body) {
  const dir = mkdtempSync(join(root, ".agent-bus-out/up-project-"));
  const home = join(dir, "home"), repo = join(dir, "checkout"), bin = join(dir, "bin");
  const link = join(home, "development", "folder-project"), log = join(dir, "ssh.log");
  for (const path of [join(home, ".agent-bus"), join(home, "development"), repo, bin]) mkdirSync(path, { recursive: true });
  const env = drillEnv({ HOME: home, PWD: link, PATH: `${bin}:/usr/bin:/bin`, CREW_MUX: "tmux",
    CREW_DRY_RUN: "", CREW_HUB: "", TRANTOR_UP_HERE: "", TRANTOR_EXPECT_MACHINE: "",
    RELAY_PROJECT: "caller-project", TRANTOR_ORCH: "caller-project", RELAY_SESSION: "test:caller-project",
    CREW_TEST_POLICY_LINKS: "caller-project:folder-project,caller-project:override-project",
    RELAY_URL: `http://0.0.0.0:${hub.address().port}`, TRANTOR_NO_KEYCHAIN: "1", TRANTOR_SECRETS_BACKEND: "none" });
  spawnSync("git", ["init", "-q", repo], { env, timeout: 5000 });
  mkdirSync(join(repo, ".trantor"));
  writeFileSync(join(repo, ".trantor/project.json"), JSON.stringify({ id: "folder-project" }));
  symlinkSync(repo, link);
  writeFileSync(join(home, ".agent-bus/config.json"), JSON.stringify({ machineLabel: "studio", machines: { buildbox: { ssh: "buildbox" } } }));
  symlinkSync(process.execPath, join(bin, "node"));
  const stub = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub("ssh", `echo "$*" >> '${log}'\ncase "$*" in *TRANTOR_UP_HERE*) echo '{"ok":true,"seat":"codex"}';; *) echo /usr/bin/trantor;; esac`);
  for (const name of ["tmux", "herdr", "osascript", "codex"]) stub(name, "exit 0");
  const run = (args, extra = {}, command = "up") => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, "bin/crew.mjs"), command, ...args, "--json"], {
      cwd: link, env: { ...env, ...extra }, timeout: 20000, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", data => { stdout += data; }); child.stderr.on("data", data => { stderr += data; });
    child.on("error", reject); child.on("close", code => resolve({ code, stdout, stderr }));
  });
  const context = (command, extra = {}, cwd = link) => {
    const code = `import { createContext } from ${JSON.stringify(join(root, "bin/crew/core.mjs"))};
      console.log(JSON.stringify(createContext(${JSON.stringify(command)})));`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  try { await body({ run, context, log, repo, env }); } finally { rmSync(dir, { recursive: true, force: true }); }
}

for (const remote of [false, true]) {
  test(`inherited orchestrator project follows symlinked folder (${remote ? "remote" : "local"})`, () => fixture(async f => {
    const result = await f.run(["codex", ...(remote ? ["--machine", "buildbox"] : ["--dry-run", "--machine", "here"])]);
    assert.equal(result.code, 0, result.stderr);
    const launch = remote ? readFileSync(f.log, "utf8") : result.stderr;
    assert.match(launch, /RELAY_PROJECT=folder-project/);
    assert.doesNotMatch(launch, /RELAY_PROJECT=caller-project/);
    assert.match(result.stderr, /project 'folder-project': this folder's project; the shell brought 'caller-project'/);
    if (remote) assert.ok(requests.includes("/peers?project=folder-project"));
  }));
}

test("different one-command override still wins", () => fixture(async f => {
  const result = await f.run(["codex", "--dry-run"], { RELAY_PROJECT: "override-project" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /RELAY_PROJECT=override-project/);
}));
test("without a badge the environment wins, and nothing is said", () => fixture(async f => {
  const result = await f.run(["codex", "--dry-run"], { TRANTOR_ORCH: "" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /RELAY_PROJECT=caller-project/);
  assert.doesNotMatch(result.stderr, /\[crew\] project/);
}));
test("a folder that is neither marked nor in Git keeps the shell's project", () => fixture(async f => {
  const plain = join(f.env.HOME, "notes");
  mkdirSync(plain);
  const env = { PWD: plain, GIT_CEILING_DIRECTORIES: f.env.HOME, TRANTOR_DEV_ROOT: join(f.env.HOME, "development") };
  // The fixture lies inside this repository, whose own marker would answer for any folder below it.
  mkdirSync(join(f.env.HOME, "notes", ".git"));
  assert.equal(f.context("up", env, plain).project, "caller-project");
}));
test("a project kept in a folder of another name stays itself there, a repository inside it does not", () => fixture(async f => {
  const own = join(f.env.HOME, "other-name"), inner = join(own, "inner-project");
  for (const dir of [own, inner]) spawnSync("git", ["init", "-q", dir], { env: f.env, timeout: 5000 });
  writeFileSync(join(f.env.HOME, ".agent-bus/config.json"), JSON.stringify({ projectFolders: { "caller-project": own } }));
  const sub = join(own, "src");
  mkdirSync(sub);
  for (const dir of [own, sub]) assert.equal(f.context("up", { PWD: dir }, dir).project, "caller-project");
  assert.equal(f.context("up", { PWD: inner }, inner).project, "inner-project");
}));
test("seat inherited identity stays authoritative", () => fixture(async f => {
  const result = await f.run(["codex", "--dry-run"], { TRANTOR_ORCH: "", TRANTOR_SEAT: "caller-project" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /RELAY_PROJECT=caller-project/);
}));
test("seat identity remains authoritative even with a leftover orchestrator badge", () => fixture(async f => {
  const result = await f.run(["codex", "--dry-run"], { TRANTOR_SEAT: "caller-project" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /RELAY_PROJECT=caller-project/);
}));
test("remote one-command override is forwarded unchanged", () => fixture(async f => {
  const result = await f.run(["codex", "--machine", "buildbox"], { RELAY_PROJECT: "override-project" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(readFileSync(f.log, "utf8"), /RELAY_PROJECT=override-project/);
}));
test("folder selection still requires a policy link", () => fixture(async f => {
  const result = await f.run(["codex", "--dry-run"], { CREW_TEST_POLICY_LINKS: "" });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /badged for 'caller-project', not 'folder-project'/);
}));
test("unbadged launch uses the folder's recorded project", () => fixture(async f => {
  const result = await f.run(["codex", "--dry-run"], { TRANTOR_ORCH: "", RELAY_PROJECT: "" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /RELAY_PROJECT=folder-project/);
}));
test("context propagates the folder project and preserves non-up and remote identities", () => fixture(async f => {
  const local = f.context("up");
  assert.equal(local.project, "folder-project");
  assert.equal(local.env.RELAY_PROJECT, "folder-project");
  assert.equal(local.env.TRANTOR_ORCH, "caller-project");
  for (const command of ["open", "down", "swap", "prune"]) {
    assert.equal(f.context(command).project, "caller-project");
  }
  assert.equal(f.context("up", { TRANTOR_UP_HERE: "1" }).project, "caller-project");
}));
test("seat worktrees keep their inherited identity and worktree path fallback", () => fixture(async f => {
  const worktree = join(f.env.HOME, ".agent-bus/worktrees/folder-project/codex");
  mkdirSync(worktree, { recursive: true });
  const extra = { TRANTOR_ORCH: "", TRANTOR_SEAT: "caller-project", PWD: worktree };
  assert.equal(f.context("up", extra, worktree).project, "caller-project");
  assert.equal(f.context("up", { ...extra, RELAY_PROJECT: "" }, worktree).project, "folder-project");
}));

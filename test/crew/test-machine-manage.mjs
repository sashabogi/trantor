import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { readMachinesConfig, renameMachine } from "../../lib/machines.mjs";
import { checkMachine, LOCAL_VERSION } from "../../lib/machine-check.mjs";
import { runCommand } from "../../lib/machine-setup/transport.mjs";
import { configScript } from "../../lib/machine-setup/scripts.mjs";
import { showMachine } from "../../lib/machine-manage/show.mjs";
import { localProjectRows, machineProjectPresence } from "../../lib/machine-manage/projects.mjs";
import { addProjects, updateMachine } from "../../lib/machine-manage/changes.mjs";
import { frame, inventory, snapshot } from "./machine-check-fixture.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
// The setup scripts refuse root, so what runs them for real needs an ordinary account.
const ordinary = { skip: process.getuid?.() === 0 && "needs an ordinary account; run this file as one" };
const MACHINE = "studio-mac";
const SSH = "agents@100.64.0.2";

function fixture(t) {
  mkdirSync(join(root, ".agent-bus-out"), { recursive: true });
  const home = mkdtempSync(join(root, ".agent-bus-out/machine-manage-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, "package.json"), '{"type":"commonjs"}');
  const id = "11111111-1111-4111-8111-111111111111", bus = join(home, ".agent-bus");
  mkdirSync(join(bus, "machine-ssh", id), { recursive: true });
  writeFileSync(join(bus, "machine-ssh", id, "config"), "Host 100.64.0.2\n", { mode: 0o600 });
  const config = { machines: { fixture: { name: "Fixture Mac", ssh: SSH, join: { id } } } };
  writeFileSync(join(bus, "config.json"), JSON.stringify(config));
  const env = { ...process.env, HOME: home, AGENT_BUS_DIR: bus };
  return { home, bus, config, env };
}
// A check that answers like a machine added before, passing show's allProjects ask through.
function checked(overrides = {}, meta = null, run = null) {
  return (route, _run, options) => {
    assert.equal(route, SSH);
    assert.equal(options.allProjects, true, "show reads every project of the machine");
    const self = meta ? { ...snapshot, check: meta } : snapshot;
    return checkMachine(route, run ?? ((command, args) => {
      assert.equal(command, "ssh");
      if (args.includes("-G")) return "user agents\nport 22";
      if (args.at(-1).includes("capture hub_")) return frame("hub_0", "200");
      return inventory(overrides, self);
    }), options);
  };
}
const signedIn = { agent_claude: [""], agent_kimi: [""], auth_claude: ["true"], auth_codex: ["true"], auth_kimi: ["true"] };
const demoMeta = { hubs: [{ project: "demo", configured: true, address: "https://hub.example" }], projects: [{ project: "demo", present: true }] };

test("show answers with the machine's own truth and computes ready", () => {
  const config = { machines: { [MACHINE]: { name: "Studio", ssh: SSH } } };
  const shown = showMachine(MACHINE, { config, check: checked(signedIn, demoMeta) });
  assert.equal(shown.ok, true);
  assert.equal(shown.label, MACHINE);
  assert.equal(shown.name, "Studio");
  assert.equal(shown.ssh, SSH);
  assert.equal(shown.answering, true);
  assert(Number.isFinite(shown.checkedAt));
  assert.equal(shown.os, "Linux");
  assert.equal(shown.memory, 1000);
  assert.equal(shown.managed, false, "this test machine has no invitation behind it");
  assert.deepEqual(shown.trantor, { version: "0.18.175", local: LOCAL_VERSION });
  assert.deepEqual(shown.projects, [{ project: "demo", present: true }]);
  assert.deepEqual(shown.agents, [
    { id: "claude", installed: true, signedIn: true },
    { id: "codex", installed: true, signedIn: true },
    { id: "kimi", installed: true, signedIn: true },
  ]);
  assert.equal(shown.heartbeat, "ok");
  assert.deepEqual(shown.missing, []);
  assert.equal(shown.ready, true);
});

test("show reports the state of an added machine with 97 projects", () => {
  const projects = Array.from({ length: 97 }, (_, n) => `project-${String(n).padStart(3, "0")}`);
  const meta = { hubs: projects.map(project => ({ project, configured: true, address: "https://hub.example" })), projects: projects.map(project => ({ project, present: true })) };
  const config = { machines: { [MACHINE]: { name: "Studio", ssh: SSH } } };
  const shown = showMachine(MACHINE, { config, check: checked(signedIn, meta) });
  assert.equal(shown.projects.length, 97);
  assert.equal(shown.projects.filter(row => row.present).length, 97);
  assert.equal(shown.ready, true);
  const absent = structuredClone(meta);
  absent.projects[50] = { project: absent.projects[50].project, present: false };
  const partial = showMachine(MACHINE, { config, check: checked(signedIn, absent) });
  assert.equal(partial.ready, true, "one absent checkout does not unready a working machine");
});

test("show tells why a machine does not answer, without blaming a fact it never got", () => {
  const config = { machines: { [MACHINE]: { name: "Studio", ssh: SSH } } };
  const offline = () => { throw new Error("connect to host 100.64.0.2 port 22: Connection refused"); };
  const shown = showMachine(MACHINE, { config, check: checked({}, null, offline) });
  assert.equal(shown.ok, true);
  assert.equal(shown.answering, false);
  assert.match(shown.reason, /Cannot reach SSH/);
  assert.equal(shown.os, null);
  assert.equal(shown.memory, null);
  assert.equal(shown.trantor.version, null);
  assert.deepEqual(shown.projects, []);
  assert.equal(shown.agents[0].installed, null);
  assert.equal(shown.heartbeat, "unknown");
  assert.deepEqual(shown.missing, []);
  assert.equal(shown.ready, false);
});

test("show keeps projects and agents readable when the heartbeat stopped", () => {
  const config = { machines: { [MACHINE]: { name: "Studio", ssh: SSH } } };
  const beatDown = { ...signedIn, heartbeat: [JSON.stringify({ installed: true, running: false })] };
  const shown = showMachine(MACHINE, { config, check: checked(beatDown, demoMeta) });
  assert.equal(shown.answering, true);
  assert.deepEqual(shown.projects, [{ project: "demo", present: true }]);
  assert.equal(shown.agents.find(row => row.id === "claude").signedIn, true);
  assert.deepEqual(shown.missing, ["heartbeat"]);
  assert.equal(shown.ready, false);
});

test("show wants a usable hub for each present project, and ignores hubs of absent ones", () => {  const config = { machines: { [MACHINE]: { name: "Studio", ssh: SSH } } };
  const noHubForDemo = {
    hubs: [{ project: "demo", configured: false, address: null }, { project: "ghost", configured: true, address: "https://hub.example" }],
    projects: [{ project: "demo", present: true }, { project: "ghost", present: false }],
  };
  const shown = showMachine(MACHINE, { config, check: checked(signedIn, noHubForDemo) });
  assert.equal(shown.ready, false);
  assert(shown.missing.includes("tools"), JSON.stringify(shown.missing));
  assert(!shown.missing.includes("project"), "a present project without a hub is a tools gap, not a project gap");
  assert(!shown.missing.includes("ghost"), "a hub entry for a project that is not there does not block ready");
  const healed = showMachine(MACHINE, { config, check: checked(signedIn, demoMeta) });
  assert.equal(healed.ready, true);
  assert(!healed.missing.includes("tools"));
});

test("show still answers for an old remote CLI, listing the projects of its hubs", () => {
  const config = { machines: { [MACHINE]: { name: "Studio", ssh: SSH } } };
  const legacyMeta = { hubs: [{ project: "legacy", configured: true, address: "https://hub.example" }] };
  const shown = showMachine(MACHINE, { config, check: checked(signedIn, legacyMeta) });
  assert.equal(shown.answering, true);
  assert.deepEqual(shown.projects, [{ project: "legacy", present: null }]);
  assert.equal(shown.ready, false, "a null present is not a proven checkout and the remote CLI needs the update");
  assert.deepEqual(shown.missing, ["tools"]);
  const bare = showMachine(MACHINE, { config, check: checked(signedIn, { hubs: [{ project: "", configured: true, address: "https://hub.example" }] }) });
  assert.deepEqual(bare.projects, []);
  assert.deepEqual(bare.missing, ["tools"], "it can't list its projects, which is not the same as having none");
  assert.equal(bare.ready, false);
  const empty = showMachine(MACHINE, { config, check: checked(signedIn, { hubs: [{ project: "", configured: true, address: "https://hub.example" }], projects: [] }) });
  assert.deepEqual(empty.missing, ["tools"], "an older one sends an empty list whatever is there");
  const none = showMachine(MACHINE, { config, check: checked(signedIn, { hubs: [{ project: "", configured: true, address: "https://hub.example" }], listed: true, projects: [] }) });
  assert.deepEqual(none.missing, ["project"]);
});

test("show marks a fresh machine not ready for exactly sign-in", () => {
  const config = { machines: { [MACHINE]: { name: "Studio", ssh: SSH } } };
  const signedOut = { agent_claude: [""], agent_kimi: [""], auth_claude: ["false"], auth_codex: ["false"], auth_kimi: ["false"] };
  const shown = showMachine(MACHINE, { config, check: checked(signedOut, demoMeta) });
  assert.deepEqual(shown.missing, ["signin"]);
  assert.equal(shown.ready, false);
  assert.equal(shown.agents.find(row => row.id === "kimi").signedIn, false);
  const unknown = { agent_claude: [""], agent_kimi: [""], auth_claude: ["true"], auth_codex: ["true"] };
  const mixed = showMachine(MACHINE, { config, check: checked(unknown, demoMeta) });
  assert.deepEqual(mixed.missing, [], "kimi without an auth probe stays unknown, not signed out");
  assert.equal(mixed.ready, true);
});

// --- machine projects: the known projects of this computer, sized a few at a time ---

async function gitRepo(home, project, { commit = true } = {}) {
  const dir = join(home, "work", project);
  if (project !== "ghost") mkdirSync(dir, { recursive: true });
  const git = args => runCommand("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-C", dir, ...args], { env: { ...process.env, HOME: home }, timeout: 30_000 });
  if (project === "ghost") return dir;
  await git(["init", "-b", "fixture"]);
  if (commit) await git(["commit", "--allow-empty", "-m", "fixture"]);
  return dir;
}
async function sizedWorld(t, names, options = {}) {
  const w = fixture(t);
  const folders = {};
  for (const name of names) folders[name] = await gitRepo(w.home, name, options);
  const config = { ...w.config, hubs: Object.fromEntries(names.map(name => [name, "https://hub.example"])), projectFolders: folders };
  return { ...w, config };
}
test("machine projects sizes local checkouts and names each copy state", async t => {
  const w = await sizedWorld(t, ["alpha", "ghost", "gamma"], { commit: true });
  await runCommand("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-C", join(w.home, "work", "gamma"), "update-ref", "-d", "HEAD"], { env: { ...process.env, HOME: w.home }, timeout: 30_000 });
  const rows = await localProjectRows({ env: w.env, config: w.config });
  assert.deepEqual(rows.map(row => row.project), ["alpha", "gamma", "ghost"].sort());
  const byName = Object.fromEntries(rows.map(row => [row.project, row]));
  assert.equal(byName.alpha.copy, "ok");
  assert(byName.alpha.bytes > 0, "even a fresh checkout has loose objects to count");
  assert.equal(byName.ghost.copy, "no-folder");
  assert.equal(byName.ghost.bytes, null);
  assert.equal(byName.gamma.copy, "no-commit");
  assert.equal(byName.gamma.bytes, null);
  assert(!rows.some(row => Object.hasOwn(row, "there")), "there only exists with --for");
});

test("bytes stays null when the size cannot be measured", async t => {
  const w = await sizedWorld(t, ["alpha"]);
  const flaky = async args => {
    if (args.includes("count-objects")) throw new Error("git exited 128");
    return runCommand("git", args, { env: w.env, timeout: 30_000 });
  };
  const rows = await localProjectRows({ env: w.env, config: w.config, git: flaky });
  assert.deepEqual(rows, [{ project: "alpha", bytes: null, copy: "ok" }]);
});

// Wall time failed on a busy machine (#19109). What keeps 100 projects quick is few probes, several at once.
test("machine projects sizes 100 projects with two probes each, eight at a time", async t => {
  const names = Array.from({ length: 100 }, (_, n) => `bulk-${String(n).padStart(3, "0")}`);
  const w = await sizedWorld(t, names);
  let probes = 0, running = 0, most = 0;
  const git = async args => {
    probes++;
    most = Math.max(most, ++running);
    try { return await runCommand("git", args, { env: w.env, timeout: 30_000 }); }
    finally { running--; }
  };
  const rows = await localProjectRows({ env: w.env, config: w.config, git });
  assert.equal(rows.length, 100);
  assert(rows.every(row => row.copy === "ok"), "every bulk project sized");
  assert.equal(probes, 200, "two git probes per project");
  assert.equal(most, 8, "eight probes at a time");
});

test("machine projects --for reads there from the machine's own list, one call", async t => {
  const w = await sizedWorld(t, ["alpha", "beta"]);
  let sshCalls = 0;
  const run = async (command, args) => {
    assert.equal(command, "ssh");
    sshCalls++;
    assert.match(String(args.at(-1)), /machine self --json --check-data/);
    return JSON.stringify({ machine: "fixture", check: { hubs: [], projects: [{ project: "alpha", present: true }, { project: "beta", present: false }] } });
  };
  const presence = await machineProjectPresence("fixture", { env: w.env, config: w.config, run });
  assert.equal(sshCalls, 1, "the machine's list is read in one call");
  assert.equal(presence.get("alpha"), true);
  assert.equal(presence.get("beta"), false);
  const rows = await localProjectRows({ env: w.env, config: w.config });
  for (const row of rows) row.there = !!presence.get(row.project);
  assert.deepEqual(rows.find(row => row.project === "alpha").there, true);
  assert.deepEqual(rows.find(row => row.project === "beta").there, false);
});

test("a machine with one hub address for all lists the projects in its folder", async t => {
  const w = fixture(t);
  const git = (dir, args) => runCommand("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-C", dir, ...args], { env: w.env, timeout: 30_000 });
  for (const name of ["alpha", "bare", "notes"]) mkdirSync(join(w.home, "development", name), { recursive: true });
  await git(join(w.home, "development", "alpha"), ["init", "-b", "fixture"]);
  await git(join(w.home, "development", "alpha"), ["commit", "--allow-empty", "-m", "fixture"]);
  await git(join(w.home, "development", "bare"), ["init", "-b", "fixture"]);
  writeFileSync(join(w.bus, "config.json"), JSON.stringify({ url: "https://hub.example" }));
  delete w.env.RELAY_URL;
  const answer = JSON.parse(await runCommand(process.execPath, [join(root, "bin/machine.mjs"), "self", "--json", "--check-data"], { env: w.env, timeout: 30_000 })).check;
  assert.deepEqual(answer.projects, [{ project: "alpha", present: true }]);
  assert.equal(answer.listed, true);
  assert.deepEqual(answer.hubs, [{ project: "alpha", address: "https://hub.example", configured: true }]);
  // Here a repository without a commit is offered with its reason, and a plain folder is no project.
  const rows = await localProjectRows({ env: w.env, config: { url: "https://hub.example" } });
  assert.deepEqual(rows.map(row => [row.project, row.copy]), [["alpha", "ok"], ["bare", "no-commit"]]);
});

test("an old CLI's empty list is not known, and a broken answer is an error", async t => {
  const w = await sizedWorld(t, ["alpha"]);
  const old = await machineProjectPresence("fixture", { env: w.env, config: w.config, run: async () => JSON.stringify({ machine: "fixture", check: { hubs: [], projects: [] } }) });
  assert.equal(old, null);
  const none = await machineProjectPresence("fixture", { env: w.env, config: w.config, run: async () => JSON.stringify({ machine: "fixture", check: { hubs: [], listed: true, projects: [] } }) });
  assert.equal(none.size, 0);
  await assert.rejects(machineProjectPresence("fixture", { env: w.env, config: w.config, run: async () => "not json" }), /self report/);
  await assert.rejects(machineProjectPresence("missing", { env: w.env, config: w.config, run: async () => "" }), /not found/i);
});

// --- round 2 (#18456 review): honest and repeatable ---

const HAND_ADDED = "This machine was added by hand. Add it again with Add a machine to manage it here.";

test("show says managed true only for a machine added with an invitation", () => {
  const handConfig = { machines: { [MACHINE]: { name: "Studio", ssh: SSH } } };
  const byHand = showMachine(MACHINE, { config: handConfig, check: checked(signedIn, demoMeta) });
  assert.equal(byHand.managed, false);
  const invited = { machines: { [MACHINE]: { name: "Studio", ssh: SSH, join: { id: "11111111-1111-4111-8111-111111111111" } } } };
  assert.equal(showMachine(MACHINE, { config: invited, check: checked(signedIn, demoMeta) }).managed, true);
});

test("add-projects and update answer a hand-added machine with one plain sentence, untouched", async t => {
  const w = fakeSetup(t, {});
  delete w.config.machines.fixture.join;
  let calls = 0;
  const run = w.deps.run;
  w.deps.run = async (...args) => { calls++; return run(...args); };
  const events = [];
  const added = await addProjects("fixture", { projects: ["demo"] }, { ...w.deps, emit: row => events.push(row) });
  assert.equal(added.ok, false);
  assert.equal(added.reason, HAND_ADDED);
  assert.equal(events.at(-1).reason, HAND_ADDED);
  const updated = await updateMachine("fixture", w.deps);
  assert.equal(updated.ok, false);
  assert.equal(updated.reason, HAND_ADDED);
  assert.equal(calls, 0, "no ssh, no git, no config write");
});

test("an old CLI that cannot list its projects reads as unknown, never as not there", async t => {
  const w = await sizedWorld(t, ["alpha"]);
  const unknown = await machineProjectPresence("fixture", { env: w.env, config: w.config, run: async () => JSON.stringify({ machine: "fixture", check: { hubs: [{ project: "alpha", configured: true, address: "https://hub.example" }] } }) });
  assert.equal(unknown, null, "hubs without project rows means the CLI is too old to ask");
  const known = await machineProjectPresence("fixture", { env: w.env, config: w.config, run: async () => JSON.stringify({ machine: "fixture", check: { hubs: [{ project: "alpha", configured: true, address: "https://hub.example" }], projects: [{ project: "alpha", present: false }] } }) });
  assert(known instanceof Map, "an empty report from a new CLI is known: nothing is there");
  assert.equal(known.get("alpha"), false);
});

test("add-projects stops before the first change when the machine cannot report its projects", async t => {
  const w = fakeSetup(t, {});
  let calls = 0;
  w.deps.run = async (command, args) => {
    calls++;
    if (command === "ssh" && String(args.at(-1)).includes("machine self --json --check-data"))
      return JSON.stringify({ machine: "fixture", check: { hubs: [{ project: "demo", configured: true, address: "https://hub.example" }] } });
    throw new Error("an old CLI must not be touched");
  };
  const events = [];
  const result = await addProjects("fixture", { projects: ["demo"] }, { ...w.deps, emit: row => events.push(row) });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "Update Trantor on that machine first, then add projects.");
  assert.deepEqual(result.failed, []);
  assert.equal(events.at(-1).reason, result.reason, "the last row carries the reason");
  assert.equal(calls, 1, "only the read-only presence ask happened");
});

test("present means a checkout with a commit: a broken copy is copied again", async t => {
  const w = fixture(t);
  const bare = join(w.home, "bare"), done = join(w.home, "done");
  for (const dir of [bare, done]) mkdirSync(dir, { recursive: true });
  const git = (dir, args) => runCommand("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-C", dir, ...args], { env: w.env, timeout: 30_000 });
  await git(bare, ["init", "-b", "fixture"]);
  await git(done, ["init", "-b", "fixture"]);
  await git(done, ["commit", "--allow-empty", "-m", "fixture"]);
  writeFileSync(join(w.bus, "config.json"), JSON.stringify({ projectFolders: { bare, done } }));
  const answer = JSON.parse(await runCommand(process.execPath, [join(root, "bin/machine.mjs"), "self", "--json", "--check-data"], { env: w.env, timeout: 30_000 }));
  assert.deepEqual(answer.check.projects, [{ project: "bare", present: false }, { project: "done", present: true }]);
  // A linked worktree has a .git file, not a folder.
  const linked = join(w.home, "linked");
  await git(done, ["worktree", "add", "--detach", linked]);
  writeFileSync(join(w.bus, "config.json"), JSON.stringify({ projectFolders: { linked } }));
  const again = JSON.parse(await runCommand(process.execPath, [join(root, "bin/machine.mjs"), "self", "--json", "--check-data"], { env: w.env, timeout: 30_000 }));
  assert.deepEqual(again.check.projects, [{ project: "linked", present: true }]);
});

test("a project already on the machine still goes through enroll and services, so a broken run heals", async t => {
  const w = fakeSetup(t, {});
  const enrolled = [];
  w.deps.enroll = async ({ project }) => { enrolled.push(project); return { ok: true }; };
  let failServices = true;
  const baseRun = w.deps.run;
  w.deps.run = async (command, args, opts) => {
    if (failServices && String(opts?.input ?? "").includes("supervisor")) throw new Error("The fixture services step failed.");
    return baseRun(command, args, opts);
  };
  // First run: the copy lands, then services fail. The machine now holds "one".
  const broken = await addProjects("fixture", { projects: ["one"] }, w.deps);
  assert.equal(broken.ok, false);
  assert.deepEqual(broken.failed, [], "no copy failed; the run broke after the copy");
  w.present.add("one");
  failServices = false;
  const healed = await addProjects("fixture", { projects: ["one"] }, w.deps);
  assert.equal(healed.ok, true, JSON.stringify(healed.steps));
  assert.deepEqual(enrolled, ["one", "one"], "the kept project enrolls on both runs");
  const rows = w.events.filter(row => row.id === "projects" && row.project === "one");
  assert.deepEqual(rows.map(row => row.state), ["running", "ok", "skipped"]);
  assert.equal(rows.at(-1).reason, "already on the machine");
});

test("add-projects reports refused enrollment for a kept copy and continues with the other projects", async t => {
  const w = fakeSetup(t, {}), enrolled = [];
  w.present.add("one");
  w.deps.enroll = async ({ project }) => {
    enrolled.push(project);
    return project === "one" ? { ok: false, reason: "The owner refused this project." } : { ok: true };
  };
  const result = await addProjects("fixture", { projects: ["one", "two"] }, w.deps);
  assert.equal(result.ok, false);
  assert.deepEqual(result.failed, ["one"]);
  assert.deepEqual(enrolled.sort(), ["one", "two"]);
  assert.equal(result.steps.find(row => row.id === "services").state, "ok");
  assert.deepEqual(result.steps.find(row => row.id === "enroll").projects.map(row => [row.project, row.state]), [["two", "ok"], ["one", "failed"]]);
});

test("a project folder the machine already configured is kept while it exists", ordinary, async t => {
  const w = fixture(t);
  const chosen = join(w.home, "chosen");
  mkdirSync(chosen, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q", chosen]).status, 0);
  assert.equal(spawnSync("git", ["-C", chosen, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"]).status, 0);
  writeFileSync(join(w.bus, "config.json"), JSON.stringify({ hubs: { sample: "https://old.example" }, projectFolders: { sample: chosen, gone: join(w.home, "gone") } }));
  const script = configScript([{ project: "sample", hub: "https://hub.example" }, { project: "gone", hub: "https://hub.example" }]);
  const run = () => spawnSync("/bin/sh", ["-s"], { input: script, env: w.env, encoding: "utf8", timeout: 10_000 });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const config = JSON.parse(readFileSync(join(w.bus, "config.json"), "utf8"));
  assert.equal(config.projectFolders.sample, chosen, "the machine's own folder wins");
  assert.equal(config.projectFolders.gone, undefined, "a folder without a copy must not be registered");
  assert.equal(config.hubs.sample, "https://hub.example");
});

// --- add-projects and update over the one existing setup ---

function shellInput(input) {
  const text = String(input), match = /child\.stdin\.end\((.*)\);/.exec(text);
  return match ? JSON.parse(match[1]) : text;
}
function fakeSetup(t, options = {}) {
  const w = fixture(t), events = [], calls = [], finished = new Set();
  const present = new Set(options.present ?? []);
  let current, dropped = false;
  const run = async (command, args, opts) => {
    calls.push({ command, args, opts, id: current });
    if (command === "git") {
      if (args[2] === "rev-parse") return "a".repeat(40);
      if (args[2] === "config" && args[3] === "user.name") return "Fixture";
      if (args[2] === "config" && args[3] === "user.email") return "fixture@example.invalid";
      if (args[2] === "config" && args[3] === "--get") throw new Error("unset");
      if (args.includes("push") && args[1].endsWith(options.failPush ?? "\n")) throw new Error("git exited 1");
      return "";
    }
    assert.equal(command, "ssh"); assert.equal(args[0], "-F");
    const remote = String(args.at(-1));
    if (remote.includes("machine self --json --check-data")) return JSON.stringify({ machine: "fixture", check: { hubs: [], listed: true, projects: [...present].map(project => ({ project, present: true })) } });
    if (options.fail === current) throw new Error("The fixture step failed.");
    if (options.drop === current && !dropped) { dropped = true; const error = new Error("Connection lost"); error.connectionLost = true; throw error; }
    const input = shellInput(opts.input);
    if (input.includes('exec "$HOME/.local/bin/trantor" machine self --json')) return JSON.stringify({ machine: options.self ?? "fixture" });
    if (current === "trantor" && input.includes("echo needed")) return finished.has(current) ? "unchanged" : "needed";
    if (current === "trantor" && !input.includes("trantor.sha256")) return "";
    if (current === "projects" && input.includes(".git/trantor-machine-setup")) return finished.has(current) ? "unchanged" : "changed";
    const result = finished.has(current) ? "unchanged" : "changed"; finished.add(current); return result;
  };
  const deps = {
    ...w, run, pack: async () => Buffer.from("package fixture"), checkout: project => join(w.home, project), hubInfo: () => ({ url: "https://hub.example" }),
    enroll: async () => ({ ok: true }),
    check: (route, _run, checkOpts) => checkMachine(route, (command, args) => {
      assert.equal(command, "ssh");
      if (args.includes("-G")) return "user agents\nport 22";
      if (args.at(-1).includes("capture hub_")) return frame("hub_0", "200");
      return inventory(options.checkOverrides ?? { agent_claude: [""], agent_kimi: [""], auth_claude: ["false"], auth_codex: ["false"] }, {
        ...snapshot, machine: "fixture", health: { ...snapshot.health, machine: "fixture" },
        check: { hubs: [{ project: "demo", configured: true, address: "https://hub.example" }], projects: [{ project: "demo", present: true }, ...[...present].map(project => ({ project, present: true }))] },
      });
    }, checkOpts),
    save: label => label,
    emit: row => { events.push(row); if (row.state === "running") current = row.id; },
  };
  return { ...w, deps, events, calls, present };
}

test("add-projects copies only the new projects, skips the ones there, and survives one failed copy", async t => {
  const w = fakeSetup(t, { present: ["sample"], failPush: "broken" });
  const result = await addProjects("fixture", { projects: ["sample", "one", "broken"] }, w.deps);
  assert.equal(result.ok, false);
  assert.equal(result.label, "fixture");
  assert.deepEqual(result.failed, ["broken"]);
  const rows = w.events.filter(row => row.id === "projects");
  const byProject = Object.fromEntries(rows.filter(row => row.project && !["running"].includes(row.state)).map(row => [row.project, row]));
  assert.deepEqual(byProject.sample, { id: "projects", project: "sample", state: "skipped", at: 1, of: 3, reason: "already on the machine" });
  assert.equal(byProject.one.state, "ok");
  assert.equal(byProject.one.at, 2); assert.equal(byProject.one.of, 3);
  assert.equal(byProject.broken.state, "failed");
  assert.equal(byProject.broken.at, 3);
  assert.match(byProject.broken.reason, /git exited/);
  assert(w.events.some(row => row.id === "projects" && row.state === "running" && row.project === "broken"));
  for (const id of ["config", "enroll", "services"]) assert(w.events.some(row => row.id === id && row.state === "ok"), id);
  assert(w.events.some(row => row.id === "check" && row.state === "failed"), "the check names the project the machine never received");
  assert.equal(w.events.at(-1).failed.length, 1, "the last row names the failed project");
  // Repeat: everything is on the machine now, nothing is copied, and the answer is unchanged.
  for (const project of ["one", "broken"]) w.present.add(project);
  w.events.length = 0;
  const again = await addProjects("fixture", { projects: ["sample", "one", "broken"] }, w.deps);
  assert.equal(again.ok, true);
  assert.deepEqual(again.failed, []);
  assert(w.events.filter(row => row.id === "projects").every(row => row.state === "skipped"));
  assert(again.steps.every(row => !row.changed), JSON.stringify(again.steps));
});

test("add-projects skips a project that has no folder or no commit here, by name", async t => {
  const w = fakeSetup(t, {});
  w.deps.checkout = project => project === "pinned-only" ? null : join(w.home, project);
  const run = w.deps.run;
  w.deps.run = async (command, args, opts) => {
    if (command === "git" && args[1].endsWith("empty") && args[2] === "rev-parse") throw new Error("git exited 128");
    return run(command, args, opts);
  };
  const result = await addProjects("fixture", { projects: ["pinned-only", "empty"] }, w.deps);
  assert.equal(result.ok, true);
  assert.deepEqual(result.failed, []);
  const reasons = w.events.filter(row => row.id === "projects" && row.state === "skipped").map(row => `${row.project}: ${row.reason}`);
  assert.deepEqual(reasons, ["pinned-only: has no folder on this computer", "empty: has no commit yet"]);
});

test("add-projects fails closed on bad input before any SSH", async t => {
  const w = fakeSetup(t, {});
  await assert.rejects(addProjects("fixture", { projects: [] }, w.deps), /--project/);
  await assert.rejects(addProjects("fixture", { projects: ["../bad"] }, w.deps), /valid projects/);
  await assert.rejects(addProjects("unknown", { projects: ["demo"] }, w.deps), /not found/i);
  assert.equal(w.calls.length, 0);
});

test("update runs trantor, services and check over the existing setup, and repeats unchanged", async t => {
  const w = fakeSetup(t, {});
  const first = await updateMachine("fixture", w.deps);
  assert.equal(first.ok, true);
  assert.deepEqual(first.steps.map(row => row.id), ["git", "trantor", "services", "check"]);
  assert(first.steps.every(row => row.state === "ok"));
  const second = await updateMachine("fixture", w.deps);
  assert.equal(second.ok, true);
  assert(second.steps.every(row => !row.changed), JSON.stringify(second.steps));
});

// --- rename ---

test("rename changes the operator name and never the routing label", t => {
  const w = fixture(t);
  const file = join(w.bus, "config.json");
  const result = renameMachine("fixture", "Kitchen Mac", { path: file });
  assert.deepEqual(result, { ok: true, label: "fixture", name: "Kitchen Mac" });
  const saved = readMachinesConfig(file);
  assert.equal(saved.machines.fixture.name, "Kitchen Mac");
  assert(saved.machines.fixture.join.id, "the route identity is untouched");
  assert.throws(() => renameMachine("fixture", "", { path: file }), /1–80/);
  assert.throws(() => renameMachine("fixture", "x".repeat(81), { path: file }), /1–80/);
  assert.throws(() => renameMachine("missing", "Name", { path: file }), /not found/i);
});

// --- the public CLI speaks the app interface ---

test("the CLI emits show, projects, there, rename, add-projects and update JSON", async t => {
  const w = fixture(t);
  const bin = join(w.home, "bin"); mkdirSync(bin);
  const healthySelf = inventory(signedIn, {
    ...snapshot, machine: "fixture", health: { ...snapshot.health, machine: "fixture" },
    check: { hubs: [{ project: "sample", configured: true, address: "https://hub.example" }], projects: [{ project: "sample", present: true }] },
  });
  const sized = await gitRepo(w.home, "sample");
  const config = { ...w.config, machines: { fixture: { ...w.config.machines.fixture, enrollBy: "caller" } }, hubs: { sample: "https://hub.example" }, projectFolders: { sample: sized } };
  writeFileSync(join(w.bus, "config.json"), JSON.stringify(config));
  writeFileSync(join(bin, "ssh"), `#!${process.execPath}
const args = process.argv.slice(2), last = String(args.at(-1) || "");
if (args.includes("-G")) { console.log("user agents\\nport 22"); process.exit(0); }
if (last.includes("capture os")) { console.log(${JSON.stringify(healthySelf)}); process.exit(0); }
if (last.includes("capture hub_")) { console.log(${JSON.stringify(frame("hub_0", "200"))}); process.exit(0); }
if (last.includes("--enroll-account")) { console.log(JSON.stringify({ ok: true })); process.exit(0); }
if (last.includes("machine self --json --check-data")) { console.log(JSON.stringify({ machine: "fixture", check: { hubs: [], projects: [{ project: "sample", present: true }] } })); process.exit(0); }
let input = ""; process.stdin.on("data", b => input += b); process.stdin.on("end", () => {
  if (input.includes('exec "$HOME/.local/bin/trantor" machine self --json')) console.log(JSON.stringify({ machine: "fixture" }));
  else console.log("unchanged");
});
`, { mode: 0o755 });
  const env = { ...w.env, PATH: `${bin}:${process.env.PATH}` };
  const cli = args => spawnSync(process.execPath, [join(root, "bin/machine.mjs"), ...args, "--json"], { env, encoding: "utf8", timeout: 30_000 });
  const lines = raw => raw.trim().split("\n").map(line => JSON.parse(line));

  const shown = JSON.parse(cli(["show", "fixture"]).stdout);
  assert.equal(shown.ok, true);
  assert.equal(shown.answering, true);
  assert.equal(shown.ready, true);
  assert.deepEqual(Object.keys(shown), ["ok", "label", "name", "ssh", "managed", "answering", "checkedAt", "os", "memory", "trantor", "projects", "agents", "heartbeat", "missing", "ready"]);
  assert.equal(shown.missing.length, 0);

  const local = JSON.parse(cli(["projects"]).stdout);
  assert.equal(local.projects.length, 1);
  assert.equal(local.projects[0].copy, "ok");
  assert(!Object.hasOwn(local.projects[0], "there"));

  const remote = JSON.parse(cli(["projects", "--for", "fixture"]).stdout);
  assert.equal(remote.projects[0].there, true, "the machine already has sample");

  const renamed = JSON.parse(cli(["rename", "fixture", "--name", "CLI Mac"]).stdout);
  assert.deepEqual(renamed, { ok: true, label: "fixture", name: "CLI Mac" });

  const added = cli(["add-projects", "fixture", "--project", "sample"]);
  assert.equal(added.status, 0, added.stdout + added.stderr);
  const addedRows = lines(added.stdout);
  assert.deepEqual(addedRows.at(-1), { ok: true, label: "fixture", steps: addedRows.at(-1).steps, failed: [] });
  assert.deepEqual(addedRows.filter(row => row.id === "projects").map(row => [row.project, row.state]), [["sample", "skipped"]]);

  const updated = cli(["update", "fixture"]);
  assert.equal(updated.status, 0, updated.stdout + updated.stderr);
  const updateRows = lines(updated.stdout);
  assert.deepEqual(updateRows.slice(0, -1).map(row => [row.id, row.state]), [["git", "running"], ["git", "ok"], ["trantor", "running"], ["trantor", "ok"], ["services", "running"], ["services", "ok"], ["check", "running"], ["check", "ok"]]);
  assert.deepEqual(Object.keys(updateRows.at(-1)), ["ok", "label", "steps"]);

  const unknown = cli(["show", "missing"]);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stdout, /not found/i);
});

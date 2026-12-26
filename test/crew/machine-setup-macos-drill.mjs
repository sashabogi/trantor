import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, copyFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";
import { setupMachine } from "../../lib/machine-setup/setup.mjs";
import { addProjects } from "../../lib/machine-manage/changes.mjs";
import { runCommand } from "../../lib/machine-setup/transport.mjs";
import { pinRoute } from "../../lib/machine-join/storage.mjs";
import { removalCommand } from "../../lib/machine-join/remove.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { drillEnv } from "../drill-env.mjs";

export async function machineSetupDrill({ root, dir, receipt, publicKey, report, sudo }) {
  const bus = join(dir, "operator-bus");
  // More than fits one screen, as on a real operator's Mac: one project hid every fault that comes with many (#18284).
  const projects = ["sample", ...Array.from({ length: 96 }, (_, n) => `sample-${n + 1}`)], offered = [...projects, "pinned-only", "empty"];
  const checkout = project => join(dir, "work", project);
  mkdirSync(join(bus, "keys"), { recursive: true });
  for (const project of [...projects, "empty"]) mkdirSync(checkout(project), { recursive: true });
  const env = { ...drillEnv(), HOME: dir, AGENT_BUS_DIR: bus, RELAY_DATA_DIR: bus };
  const token = randomBytes(32).toString("hex");
  const hub = await startTestHub({ dir: join(dir, "hub"), env: { RELAY_HOST: "0.0.0.0", RELAY_AUTH: "enforce", RELAY_ENROLL: "invite", RELAY_BOOTSTRAP_TOKEN: token } });
  const owner = { ...generate(), name: "fixture-owner", kind: "human" };
  const previous = { ...process.env };
  try {
    const body = JSON.stringify({ name: owner.name, kind: owner.kind, token });
    const response = await fetch(hub.base + "/enroll", { method: "POST", body, headers: { "content-type": "application/json", ...signRequest(owner, { method: "POST", path: "/enroll", body }) } });
    assert.equal(response.status, 200);
    writeFileSync(join(bus, "keys", owner.name + ".json"), JSON.stringify(owner), { mode: 0o600 });
    const id = randomUUID(), directory = join(bus, "machine-ssh", id); mkdirSync(directory, { recursive: true, mode: 0o700 });
    copyFileSync(join(dir, "identity"), join(directory, "identity")); chmodSync(join(directory, "identity"), 0o600);
    const managed = pinRoute({ id, directory, identityFile: join(directory, "identity"), publicKey }, "100.100.0.2", receipt, env);
    const hubAddress = hub.base.replace("127.0.0.1", "100.100.0.1");
    const provisional = `joined-${id}`;
    const config = { ownerIdentity: owner.name, machines: { [provisional]: { ssh: managed.ssh, join: managed.join } }, hubs: Object.fromEntries(offered.map(project => [project, hubAddress])), projectFolders: Object.fromEntries([...projects, "empty"].map(project => [project, checkout(project)])) };
    writeFileSync(join(bus, "config.json"), JSON.stringify(config), { mode: 0o600 });
    for (const [key, value] of Object.entries(env)) process.env[key] = value;
    delete process.env.RELAY_URL; delete process.env.RELAY_OWNER_IDENTITY;
    for (const project of [...projects, "empty"]) {
      const git = args => runCommand("git", ["-C", checkout(project), ...args], { env, timeout: 30_000 });
      await git(["init", "-b", "fixture"]); await git(["config", "user.name", "Fixture"]); await git(["config", "user.email", "fixture@example.invalid"]);
      if (project === "empty") continue;
      writeFileSync(join(checkout(project), "README.md"), `Disposable copy of ${project}.\n`);
      await git(["add", "README.md"]); await git(["commit", "-m", "fixture"]);
    }
    const run = (command, args, options) => runCommand(command, args, { ...options, env: options.env || env });
    const check = async () => JSON.parse(await runCommand(process.execPath, [join(root, "bin/machine.mjs"), "check", "--ssh", managed.ssh, ...projects.flatMap(project => ["--project", project]), "--json"], { env, timeout: 90_000 }));
    const deps = { config, env, run, check, checkout: project => project === "pinned-only" ? null : checkout(project), hubInfo: () => ({ url: hubAddress }) };
    const result = await setupMachine(provisional, { projects: offered }, deps);
    assert(result.ok, JSON.stringify(result.steps));
    assert.equal(result.steps.find(row => row.id === "projects").reason, "Not copied: pinned-only has no folder on this computer, empty has no commit yet.");
    for (const project of projects) assert.equal(sudo(["cat", `/Users/agents/development/${project}/README.md`]).stdout, `Disposable copy of ${project}.\n`);
    assert.notEqual(result.label, provisional);
    assert(result.steps.slice(result.steps.findIndex(row => row.id === "trantor")).every(row => row.label === result.label));
    const renamed = JSON.parse(readFileSync(join(bus, "config.json")));
    assert(!renamed.machines[provisional]); assert.equal(renamed.machines[result.label].join.id, id);
    report.push(`Machine setup over the managed SSH route: ${result.steps.length} steps ok with ${projects.length} projects copied and two left out by name; official Node download and real Trantor, herdr, Claude, Codex and Kimi installs.`);
    const second = await setupMachine(provisional, { projects: offered }, { ...deps, config: JSON.parse(readFileSync(join(bus, "config.json"))) });
    assert(second.ok, JSON.stringify(second.steps));
    assert(second.steps.every(row => !row.changed), JSON.stringify(second.steps));
    report.push("Second machine setup: every step ok and unchanged.");
    // #18435: after setup, two more projects join over add-projects, and show names the only gap.
    const extra = ["drill-extra-1", "drill-extra-2"];
    for (const project of extra) {
      mkdirSync(checkout(project), { recursive: true });
      const git = args => runCommand("git", ["-C", checkout(project), ...args], { env, timeout: 30_000 });
      await git(["init", "-b", "fixture"]); await git(["config", "user.name", "Fixture"]); await git(["config", "user.email", "fixture@example.invalid"]);
      writeFileSync(join(checkout(project), "README.md"), `Disposable copy of ${project}.\n`);
      await git(["add", "README.md"]); await git(["commit", "-m", "fixture"]);
    }
    const added = await addProjects(result.label, { projects: extra }, deps);
    assert(added.ok, JSON.stringify(added.steps));
    assert.deepEqual(added.failed, []);
    for (const project of extra) assert.equal(sudo(["cat", `/Users/agents/development/${project}/README.md`]).stdout, `Disposable copy of ${project}.\n`);
    const shown = JSON.parse(await runCommand(process.execPath, [join(root, "bin/machine.mjs"), "show", result.label, "--json"], { env, timeout: 90_000 }));
    assert.equal(shown.ok, true);
    assert.equal(shown.answering, true);
    assert(shown.projects.filter(row => row.present).length >= projects.length + extra.length, JSON.stringify(shown.projects.length));
    assert.deepEqual(shown.missing, ["signin"], JSON.stringify(shown));
    assert.equal(shown.ready, false);
    report.push("Machine add-projects over the managed route: two more projects copied after setup; show answers ready false with missing exactly sign-in.");
    // #18435 round 2 (review #18456 B): a copy broken after git init — a managed .git with no
    // commit — is finished by repeating add-projects, and the next repeat changes nothing.
    const broken = extra[0], brokenDir = `/Users/agents/development/${broken}`;
    // Git refuses another account's folder, so the machine's own account asks, from a folder it can read.
    const commit = () => sudo(["-u", "agents", "-H", "/bin/sh", "-c", 'cd / && exec git -C "$1" rev-parse --verify HEAD', "sh", brokenDir], true).status;
    assert.equal(commit(), 0);
    // What a push that died leaves: git init, and neither a commit nor files.
    sudo(["rm", "-rf", `${brokenDir}/.git/refs/heads`, `${brokenDir}/.git/index`, `${brokenDir}/README.md`]);
    assert.notEqual(commit(), 0, "the copy now has no commit, like a push that died");
    const healed = await addProjects(result.label, { projects: [broken] }, deps);
    assert(healed.ok, JSON.stringify(healed.steps));
    assert.deepEqual(healed.failed, []);
    assert.equal(commit(), 0, "the repeat finished the copy");
    assert.equal(sudo(["cat", `${brokenDir}/README.md`]).stdout, `Disposable copy of ${broken}.\n`);
    const quietRows = [];
    const quiet = await addProjects(result.label, { projects: [broken] }, { ...deps, emit: row => quietRows.push(row) });
    assert(quiet.ok, JSON.stringify(quiet.steps));
    assert(quiet.steps.every(row => !row.changed), JSON.stringify(quiet.steps));
    assert(quietRows.some(row => row.id === "projects" && row.project === broken && row.state === "skipped" && row.reason === "already on the machine"));
    report.push("Machine add-projects repeat: a copy left with no commit by a failed push is finished on repeat, and the following repeat skips it unchanged.");
    assert.notEqual(sudo(["launchctl", "print", `gui/${sudo(["id", "-u", "agents"]).stdout.trim()}`], true).status, 0);
    const service = sudo(["launchctl", "print", "system/com.trantor.machine.agents"]);
    assert.match(service.stdout, /state = running/);
    const state = JSON.parse(sudo(["cat", "/Users/agents/.agent-bus/machine-supervisor.json"]).stdout);
    const pids = [...new Set([state.pid, ...Object.values(state.children).map(row => row.pid).filter(Boolean)])];
    for (const pid of pids) assert.equal(sudo(["ps", "-o", "user=", "-p", String(pid)]).stdout.trim(), "agents");
    report.push("System LaunchDaemon and all supervisor children run as agents with no GUI login; checkMachine reports a successful recent heartbeat.");
    const record = { account: "agents", publicKey, created: true };
    await runCommand("sh", ["-c", removalCommand(record)], { timeout: 60_000, env });
    assert.notEqual(sudo(["id", "-u", "agents"], true).status, 0);
    for (const path of ["/Users/agents", "/Library/LaunchDaemons/com.trantor.machine.agents.plist", "/var/db/trantor-machine-join/agents", "/var/db/trantor-machine-join/boot-agents"]) assert.notEqual(sudo(["test", "-e", path], true).status, 0, path);
    for (const pid of pids) assert.notEqual(sudo(["kill", "-0", String(pid)], true).status, 0);
    report.push("Removal line removed the created account, home, boot job, records and all recorded service processes. Reboot before human login remains an operator drill.");
  } finally {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(previous, key)) delete process.env[key];
    Object.assign(process.env, previous);
    await hub.stop();
  }
}

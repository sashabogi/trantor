import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { prepareIdentity, pinRoute } from "../../lib/machine-join/storage.mjs";
import { removeMachine } from "../../lib/machines.mjs";
import { setupProject } from "../../lib/machine-setup/projects.mjs";
import { runCommand } from "../../lib/machine-setup/transport.mjs";
import { shellQuote } from "../../bin/crew/core.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
async function world(t) {
  mkdirSync(join(root, ".agent-bus-out"), { recursive: true });
  const home = mkdtempSync(join(root, ".agent-bus-out/project ssh "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bus = join(home, "bus"), checkout = join(home, "project"), configFile = join(bus, "config.json");
  mkdirSync(bus); mkdirSync(checkout); mkdirSync(join(home, ".ssh"));
  const original = "Host normal\n HostName git.example.invalid\n User original\n Port 2222\nHost *\n IdentityFile ~/.ssh/operator_key\n ProxyCommand operator-proxy %h %p\n";
  writeFileSync(join(home, ".ssh/config"), original);
  const env = { ...process.env, HOME: home, AGENT_BUS_DIR: bus, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const config = { machines: {} };
  writeFileSync(configFile, JSON.stringify(config));
  const machines = ["100.100.0.1", "100.100.0.2"].map((address, i) => {
    const identity = prepareIdentity(env);
    const entry = pinRoute(identity, address, { account: "agents", created: false, hostKeys: [identity.publicKey] }, env);
    config.machines[`fixture-${i}`] = entry;
    writeFileSync(configFile, JSON.stringify(config));
    return { ...entry, identity };
  });
  const git = args => runCommand("git", ["-C", checkout, ...args], { env, timeout: 5000 });
  await git(["init", "-b", "fixture"]);
  await git(["config", "user.name", "Fixture"]); await git(["config", "user.email", "fixture@example.invalid"]);
  await git(["commit", "--allow-empty", "-m", "fixture"]);
  await git(["remote", "add", "origin", "normal:source.git"]);
  const setup = machine => setupProject({ project: "sample", checkout }, {
    route: machine.ssh, machine, env, options: ["-F", machine.sshConfig], remote: async () => "unchanged", run: runCommand,
  });
  const shared = join(bus, "machine-ssh/config"), command = `ssh -F ${shellQuote(shared)}`;
  const effective = host => {
    const result = spawnSync("ssh", ["-F", shared, "-G", host], { env, encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr); return result.stdout;
  };
  return { home, bus, env, checkout, configFile, machines, git, setup, shared, command, effective, original };
}

test("project SSH survives package updates, either machine removal, and keeps a normal remote", async t => {
  for (const first of [0, 1]) await t.test(`remove machine ${first} first`, async t => {
    const w = await world(t);
    for (const machine of w.machines) await w.setup(machine);
    assert.equal(await w.git(["config", "--local", "core.sshCommand"]), w.command);
    for (const machine of w.machines) {
      const output = w.effective(machine.ssh);
      assert(output.includes(`identityfile ${machine.identity.identityFile}\n`));
      assert(output.includes(`userknownhostsfile ${join(machine.identity.directory, "known_hosts")}\n`));
      assert(!output.includes("operator-proxy")); assert(!output.includes("operator_key"));
    }
    assert.match(w.effective("normal"), /hostname git.example.invalid\n/);
    assert.match(w.effective("normal"), /port 2222\n/);
    assert.match(w.effective("normal"), /operator-proxy/);
    // Git invokes only a shell and ssh; this stand-in resolves the config without connecting.
    const bin = join(w.home, "bin"); mkdirSync(bin);
    const captured = join(w.home, "ssh-options");
    writeFileSync(join(bin, "ssh"), '#!/bin/sh\n/usr/bin/ssh -G "$@" > "$SSH_CAPTURE" || exit $?\nprintf 0000\n# git still writes; leaving early would kill it with SIGPIPE\ncat >/dev/null\n', { mode: 0o755 });
    const probe = async remote => {
      await runCommand("git", ["-C", w.checkout, "ls-remote", remote], {
        env: { ...w.env, PATH: `${bin}:/usr/bin:/bin`, SSH_CAPTURE: captured }, timeout: 5000,
      });
      return readFileSync(captured, "utf8");
    };
    assert.match(await probe("origin"), /hostname git.example.invalid\n/);
    assert((await probe(`trantor-${w.machines[1].join.id.slice(0, 8)}`)).includes(w.machines[1].identity.identityFile));
    removeMachine(`fixture-${first}`, w.configFile);
    assert(!existsSync(w.machines[first].identity.directory));
    assert(!readFileSync(w.shared, "utf8").includes(w.machines[first].join.id));
    assert(w.effective(w.machines[1 - first].ssh).includes(w.machines[1 - first].identity.identityFile));
    assert.match(w.effective("normal"), /user original\n/);
    assert.equal(await w.git(["config", "--local", "core.sshCommand"]), w.command);
    removeMachine(`fixture-${1 - first}`, w.configFile);
    await assert.rejects(w.git(["config", "--local", "--get", "core.sshCommand"]));
    assert.equal(await w.git(["remote"]), "origin");
    assert.equal(await w.git(["remote", "get-url", "origin"]), "normal:source.git");
    assert.match(w.effective("normal"), /port 2222\n/, "a leftover reference to the shared file still works");
    assert.equal(readFileSync(join(w.home, ".ssh/config"), "utf8"), w.original);
  });
});

test("removal preserves changed values and matching settings setup did not create", async t => {
  const w = await world(t), [first, second] = w.machines;
  const existing = `trantor-${first.join.id.slice(0, 8)}`;
  await w.git(["remote", "add", existing, `ssh://${first.ssh}/~/development/sample`]);
  await w.git(["config", "core.sshCommand", w.command]);
  await w.setup(first);
  removeMachine("fixture-0", w.configFile);
  await w.setup(second);
  const changed = `trantor-${second.join.id.slice(0, 8)}`;
  await w.git(["remote", "set-url", changed, "normal:keep.git"]);
  await w.git(["config", "core.sshCommand", "ssh -v"]);
  removeMachine("fixture-1", w.configFile);
  assert.equal(await w.git(["config", "core.sshCommand"]), "ssh -v");
  assert.equal(await w.git(["remote", "get-url", changed]), "normal:keep.git");
  assert.equal(await w.git(["remote", "get-url", existing]), `ssh://${first.ssh}/~/development/sample`);
});


test("last removal leaves a matching pre-existing SSH command and custom push URL alone", async t => {
  const w = await world(t), [first, second] = w.machines;
  await w.git(["config", "core.sshCommand", w.command]);
  await w.setup(first); await w.setup(second);
  const remote = `trantor-${first.join.id.slice(0, 8)}`;
  await w.git(["remote", "set-url", "--push", remote, "normal:push.git"]);
  removeMachine("fixture-0", w.configFile); removeMachine("fixture-1", w.configFile);
  assert.equal(await w.git(["config", "core.sshCommand"]), w.command);
  assert.equal(await w.git(["remote", "get-url", "--push", remote]), "normal:push.git");
  assert.match(w.effective("normal"), /port 2222\n/);
});

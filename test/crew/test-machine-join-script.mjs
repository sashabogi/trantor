import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { sandbox } from "./machine-join-sandbox.mjs";
import { removalCommand } from "../../lib/machine-join/remove.mjs";

for (const system of ["Darwin", "Linux"]) {
  test(`${system}: sudo denial text admits the standard account even with exit zero`, t => {
    for (const sudoListStderr of [false, true]) {
      const w = sandbox(t, { system, exists: true, existingAccount: true, sudoListStderr });
      const result = w.run(); assert.equal(result.status, 0, result.stderr);
      assert.equal(w.state().sudoLocale, "C");
      assert(w.state().receipt);
    }
  });
  test(`${system}: sudo listing errors, empty output and command grants refuse before changes`, t => {
    for (const options of [
      { sudoListOutput: "sudo: policy plugin failed", sudoListStatus: 1, sudoListStderr: true },
      { sudoListOutput: "sudo: unable to initialize policy plugin", sudoListStatus: 0, sudoListStderr: true },
      { sudoListOutput: "", sudoListStatus: 0 },
      { sudo: true },
    ]) {
      const w = sandbox(t, { system, exists: true, existingAccount: true, ...options });
      const result = w.run(); assert.equal(result.status, 1);
      assert.match(result.stderr, /sudo permissions/);
      assert.equal(w.state().sudoLocale, "C");
      assert.deepEqual(w.state().changes, []);
      assert(!w.state().receipt);
    }
  });
  test(`${system}: matches the interface address without a working Tailscale command`, t => {
    for (const address of ["100.100.0.2", "fd7a:115c:a1e0::2"]) {
      const w = sandbox(t, { system, tailscaleFails: true, address });
      const result = w.run(); assert.equal(result.status, 0, result.stderr);
      assert(w.state().receipt);
    }
  });
  test(`${system}: interface matching rejects address prefixes and unreadable interfaces before changes`, t => {
    for (const options of [
      { interfaceAddress: "100.100.0.20" },
      { address: "fd7a:115c:a1e0::2", interfaceAddress: "fd7a:115c:a1e0::20" },
      { interfacesFail: true },
    ]) {
      const w = sandbox(t, { system, tailscaleFails: true, ...options });
      const result = w.run(); assert.equal(result.status, 1);
      assert.match(result.stderr, /invited computer|network interfaces/);
      assert.deepEqual(w.state().changes, []);
    }
  });
  test(`${system}: existing account without a home gets the platform-specific recovery`, t => {
    const w = sandbox(t, { system, exists: true, existingAccount: true, account: "worker", missingHome: true });
    const result = w.run();
    if (system === "Darwin") {
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(w.state().changes.filter(c => c[0] === "createhomedir"), [["createhomedir", "-c", "-u", "worker"]]);
      assert(!w.state().changes.some(c => ["useradd", "dscl"].includes(c[0])));
      assert.equal(readFileSync(join(w.directory, "home/.ssh/authorized_keys"), "utf8"), w.publicKey + "\n");
      assert.equal(w.state().receipt, `worker\nexisting\n${w.publicKey}\n`);
      assert.equal(w.run().status, 0);
      assert.equal(w.state().changes.filter(c => c[0] === "createhomedir").length, 1);
    } else {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /worker.*home folder/i);
      assert.match(result.stderr, /administrator.*create.*home.*own/i);
      assert.deepEqual(w.state().changes, []);
      assert(!existsSync(join(w.directory, "home")));
      assert(!existsSync(join(w.directory, "records")));
    }
  });
  test(`${system}: plain sh creates an ordinary account, installs its key and sends the answer privately`, t => {
    const w = sandbox(t, { system, restricted: true });
    assert.equal(spawnSync("/bin/sh", ["-n"], { input: w.source, timeout: 5000 }).status, 0);
    const result = w.run(); assert.equal(result.status, 0, result.stderr);
    const state = w.state(); assert(state.exists); assert(state.enabled);
    assert.equal(state.receipt, `agents\ncreated\n${w.publicKey}\n`);
    assert(!state.curlArgs.join(" ").includes(w.replySecret));
    assert(state.curlConfig.includes(w.replySecret));
    assert(!(result.stdout + result.stderr).includes(w.replySecret));
    const auth = join(w.directory, "home/.ssh/authorized_keys");
    assert.equal(readFileSync(auth, "utf8"), w.publicKey + "\n");
    assert.equal(statSync(auth).mode & 0o777, 0o600);
    assert.equal(statSync(join(w.directory, "home/.ssh")).mode & 0o777, 0o700);
    const again = w.run(); assert.equal(again.status, 0, again.stderr);
    assert.equal(readFileSync(auth, "utf8"), w.publicKey + "\n");
    const changes = w.state().changes;
    assert.equal(changes.filter(c => c[0] === "useradd" || (c[0] === "dscl" && c.length === 4)).length, 1);
    if (system === "Darwin") assert(changes.some(c => c[0] === "dseditgroup" && c.includes("com.apple.access_ssh")));
  });
  test(`${system}: existing standard account keeps its password and every authorized_keys line`, t => {
    const w = sandbox(t, { system, exists: true, enabled: true, existingAccount: true, account: "worker", restricted: true });
    mkdirSync(join(w.directory, "home/.ssh"));
    const path = join(w.directory, "home/.ssh/authorized_keys"), before = "# keep comment\ncommand=fixture unrelated-key\n";
    writeFileSync(path, before);
    const result = w.run(); assert.equal(result.status, 0, result.stderr);
    assert(readFileSync(path, "utf8").startsWith(before));
    assert.equal(w.state().receipt, `worker\nexisting\n${w.publicKey}\n`);
    assert(!w.state().changes.some(c => ["useradd", "dscl", "createhomedir"].includes(c[0])));
    assert.match(result.stdout, /already on/);
    assert.equal(w.run().status, 0);
    assert.equal(readFileSync(path, "utf8").split(w.publicKey).length, 2);
  });
  for (const refusal of [{ admin: true }, { sudo: true }]) test(`${system}: refuses administrator before any mutation (${Object.keys(refusal)[0]})`, t => {
    const w = sandbox(t, { system, exists: true, existingAccount: true, missingHome: true, ...refusal });
    const result = w.run(); assert.equal(result.status, 1);
    assert.match(result.stderr, /administrator|sudo permissions/);
    assert.deepEqual(w.state().changes, []);
  });
}

test("macOS: failed home creation gives an actionable error without installing a key or enabling SSH", t => {
  const w = sandbox(t, { exists: true, existingAccount: true, account: "worker", missingHome: true, homeCreationFails: true });
  const result = w.run(); assert.equal(result.status, 1);
  assert.match(result.stderr, /home folder.*worker|worker.*home folder/i);
  assert.match(result.stderr, /administrator/);
  assert.deepEqual(w.state().changes, [["createhomedir", "-c", "-u", "worker"]]);
  assert(!w.state().receipt);
});

test("Linux: capitalized SSH settings are enforced while account names remain case sensitive", t => {
  for (const wrongAccountCase of [false, true]) {
    const w = sandbox(t, { system: "Linux", restricted: true, capitalizedSettings: true, wrongAccountCase });
    const path = join(w.directory, "etc/ssh/sshd_config"), before = readFileSync(path, "utf8");
    const result = w.run();
    if (wrongAccountCase) {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /earlier SSH Match rule/);
      assert.equal(readFileSync(path, "utf8"), before);
      assert(!w.state().receipt);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.match(readFileSync(path, "utf8"), /Match User agents\n AllowUsers agents\n AllowGroups \*/);
      assert(w.state().receipt);
    }
  }
});

test("macOS: accepts the system GeneratedUID instead of trying to overwrite it", t => {
  const w = sandbox(t, { rejectGeneratedUID: true });
  const result = w.run(); assert.equal(result.status, 0, result.stderr);
  assert(!w.state().changes.some(c => c[0] === "dscl" && c.includes("GeneratedUID")));
  assert.equal(readFileSync(join(w.directory, "records/agents"), "utf8"), "GeneratedUID: fixture-user\n");
});

test("macOS: interrupted creation removes only this run's new account and partial home", t => {
  for (const options of [{ failAttribute: "UniqueID" }, { failAttribute: "Password" }, { missingHome: true, homeCreationFails: true }]) {
    const w = sandbox(t, options);
    const result = w.run(); assert.equal(result.status, 1);
    assert.equal(w.state().exists, false);
    const removals = w.state().changes.filter(c => c.includes("-delete") || c.includes("-deleteUser"));
    assert.equal(removals.length, 1);
    assert(removals[0].at(-1) === "agents" || removals[0].at(-1) === join(w.directory, "Users/agents"));
    if (options.homeCreationFails) assert(!existsSync(join(w.directory, "home")));
    assert(!existsSync(join(w.directory, "records/agents")));
    assert(!existsSync(join(w.directory, "records/lock")));
    assert(!w.state().receipt);
  }
});

test("macOS: creation rollback leaves a replaced account and an initial create failure alone", t => {
  for (const options of [{ failAttribute: "Password", replaceAccountOnFailure: true }, { failInitialCreate: true }]) {
    const w = sandbox(t, options);
    const result = w.run(); assert.equal(result.status, 1);
    assert(!w.state().changes.some(c => c.includes("-delete") || c.includes("-deleteUser")));
    if (options.replaceAccountOnFailure) {
      assert.equal(w.state().exists, true);
      assert.match(result.stderr, /identity.*changed|changed.*identity/);
    }
  }
});

test("macOS: SSH needs an answering port, even when launchctl reports success", t => {
  for (const options of [{ launchFailsSilently: true }, { enabled: true, portClosed: true }]) {
    const w = sandbox(t, options);
    const result = w.run(); assert.equal(result.status, 1);
    assert.match(result.stderr, /Remote Login.*System Settings/);
    assert.equal(w.state().portChecks, 3);
    assert(w.state().exists, "Completed account creation is retained for a retry.");
    assert(!w.state().receipt);
  }
  const w = sandbox(t);
  const result = w.run(); assert.equal(result.status, 0, result.stderr);
  assert.equal(w.state().portChecks, 1);
  assert.deepEqual(w.state().portArgs, ["-z", "-G", "2", "-w", "2", "100.100.0.2", "22"]);
});

test("unowned agents account, absent explicit account, wrong machine and nonroot all stop", t => {
  for (const [options, message] of [[{ exists: true }, /--account agents/], [{ existingAccount: true }, /does not exist/], [{ wrongMachine: true }, /not the invited/], [{ nonroot: true }, /sudo/]]) {
    const w = sandbox(t, options), result = w.run();
    assert.equal(result.status, 1); assert.match(result.stderr, message); assert.deepEqual(w.state().changes, []);
  }
});
test("truncated download executes nothing; function consumes no script stdin", t => {
  const w = sandbox(t);
  const callAt = w.script.lastIndexOf("if :; then trantor_join");
  const cut = w.script.slice(0, callAt);
  assert.equal(w.run(cut).status, 0);
  assert.deepEqual(w.state().changes, []);
  for (let length = callAt + 3; length < w.script.trimEnd().length; length++) {
    w.run(w.script.slice(0, length));
    assert.deepEqual(w.state().changes, []);
  }
  const result = w.run(w.script + "printf 'TRAILING_SHELL_INPUT\\n'\n");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /TRAILING_SHELL_INPUT/);
});
test("symlinked SSH directory is refused without touching its target", t => {
  const w = sandbox(t, { exists: true, existingAccount: true });
  const target = join(w.directory, "untouched"); mkdirSync(target);
  const beforeMode = statSync(target).mode;
  symlinkSync(target, join(w.directory, "home/.ssh"));
  assert.equal(w.run().status, 1);
  assert.equal(statSync(target).mode, beforeMode);
});
test("removal only offers account deletion for recorded created accounts", t => {
  const w = sandbox(t);
  const existing = removalCommand({ account: "worker", publicKey: w.publicKey, created: false });
  assert.doesNotMatch(existing, /userdel|sysadminctl|deleteUser/);
  const created = removalCommand({ account: "agents", publicKey: w.publicKey, created: true });
  assert.match(created, /userdel --remove/); assert.match(created, /Account record does not match/);
  for (const input of [created, existing]) assert.equal(spawnSync("sh", ["-n"], { input, timeout: 5000 }).status, 0);
});

test("Linux: a useradd failure removes only the tagged account created by this attempt", t => {
  const w = sandbox(t, { system: "Linux", useraddFails: true });
  const result = w.run();
  assert.equal(result.status, 1);
  assert.equal(w.state().exists, false);
  assert.equal(w.state().changes.filter(row => row[0] === "userdel").length, 1);
  assert(!existsSync(join(w.directory, "records/agents")));
});
test("boot service waits for setup as the account and a repeated join does not reload it", t => {
  const w = sandbox(t);
  const first = w.run(); assert.equal(first.status, 0, first.stderr);
  const plist = readFileSync(join(w.directory, "LaunchDaemons/com.trantor.machine.agents.plist"), "utf8");
  assert.match(plist, /<key>UserName<\/key><string>agents<\/string>/);
  assert.match(plist, /while \[ ! -f .*supervisor.sh/);
  assert(!existsSync(join(w.directory, "home/.local/share/trantor-machine/supervisor.sh")));
  const second = w.run(); assert.equal(second.status, 0, second.stderr);
  assert.equal(w.state().changes.filter(row => row[0] === "launchctl" && row[1] === "bootstrap").length, 1);
});

test("removing an adopted account stops its boot job and deletes only one matching key line", t => {
  const w = sandbox(t, { exists: true, existingAccount: true });
  const joined = w.run(); assert.equal(joined.status, 0, joined.stderr);
  const path = join(w.directory, "home/.ssh/authorized_keys");
  writeFileSync(path, `# keep this line\n${w.publicKey}\n${w.publicKey}\n`);
  const command = removalCommand({ account: "agents", publicKey: w.publicKey, created: false })
    .replaceAll("/var/db/trantor-machine-join", join(w.directory, "records"))
    .replaceAll("/Library/LaunchDaemons/", join(w.directory, "LaunchDaemons") + "/");
  const result = w.run(`PATH='${join(w.directory, "bin")}:/usr/bin:/bin'\nexport PATH\n${command}\n`);
  assert.equal(result.status, 0, result.stderr);
  const lines = readFileSync(path, "utf8").trim().split("\n");
  assert.equal(lines.filter(line => line === w.publicKey).length, 1);
  assert(lines.includes("# keep this line")); assert(w.state().exists); assert(!w.state().booted);
  assert(!existsSync(join(w.directory, "LaunchDaemons/com.trantor.machine.agents.plist")));
  assert(!existsSync(join(w.directory, "records/boot-agents")));
});

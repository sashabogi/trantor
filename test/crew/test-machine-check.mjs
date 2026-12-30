import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { userInfo } from "node:os";
import { createServer } from "node:net";
import { checkMachine, CHECK_STEPS, runCheckCommand, machineCheckData } from "../../lib/machine-check.mjs";
import { probeMachine, addMachine } from "../../lib/machines.mjs";
import { frame, inventory, snapshot } from "./machine-check-fixture.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const out = join(root, ".agent-bus-out"); mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "machine-check-"));
let checks = 0;
function check(name, fn) { fn(); console.log(`ok ${++checks} - ${name}`); }
const step = (report, id) => report.steps.find(s => s.id === id);
const raw = inventory();
const fake = (result = raw) => (command, args, options) => {
  assert.equal(command, "ssh");
  assert(options.timeout <= 30_000);
  return args.includes("-G") ? "user remote-user\nport 22" : result;
};
const failure = message => (_command, args) => {
  if (args.includes("-G")) return "user configured-user\nport 22";
  throw new Error(message);
};
const metadata = { hubs: [{ project: "demo", configured: true, address: "https://hub.example" }], projects: [{ project: "demo", present: true }] };
const withMeta = (overrides = {}, meta = metadata) => inventory(overrides, { ...snapshot, check: meta });
const runMeta = (first = withMeta(), last = frame("hub_0", "200")) => (_command, args) => args.includes("-G") ? "user remote-user\nport 22" : args.at(-1).includes("capture os") ? first : last;
try {
  check("refused port returns every step in order and waits after reachability", () => {
    const r = checkMachine("studio-mac", failure("connect to host studio-mac port 22: Connection refused"));
    assert.deepEqual(r.steps.map(s => s.id), CHECK_STEPS);
    assert.equal(r.steps[0].state, "missing");
    assert(r.steps.slice(1).every(s => s.state === "waiting"));
    assert.match(r.steps[0].next, /Remote Login/);
  });
  check("new and changed host keys stop before login without a bypass", () => {
    for (const [error, state] of [["No ED25519 host key is known for studio-mac and you have requested strict checking. Host key verification failed.", "missing"], ["WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!", "failed"], ["WARNING: REVOKED HOST KEY DETECTED!", "failed"], ["Host key verification failed.", "failed"]]) {
      const r = checkMachine("studio-mac", failure(error));
      assert.equal(step(r, "hostKey").state, state);
      assert(r.steps.slice(2).every(s => s.state === "waiting"));
      assert.doesNotMatch(step(r, "hostKey").next, /skip|StrictHostKeyChecking=no/);
    }
  });
  check("rejected key describes actual user and absent route user without key material", () => {
    const r = checkMachine("studio-mac", failure("debug1: Authenticating to studio-mac:22 as 'actual-user'\ndebug1: Offering public key: PRIVATE_SECRET\nactual-user@studio-mac: Permission denied (publickey)."));
    assert.equal(step(r, "login").state, "failed");
    assert.match(step(r, "login").detail, /actual-user; no user in route/);
    assert(!JSON.stringify(r).includes("PRIVATE_SECRET"));
  });
  check("known host, accepted key, OS resources and supported older version are reported", () => {
    const r = checkMachine("remote-user@studio-mac", fake(), { localVersion: "0.18.269" });
    assert.equal(step(r, "hostKey").state, "ok"); assert.equal(step(r, "login").state, "ok");
    assert.match(step(r, "login").detail, /user named in route/);
    assert.equal(step(r, "os").memory, 1000);
    assert.equal(step(r, "os").diskFree, 2000);
    assert.equal(step(r, "trantor").state, "ok");
    assert.match(step(r, "trantor").detail, /0.18.175; local version 0.18.269/);
    assert.match(step(r, "trantor").next, /npm install/);
  });
  check("missing tools and unreadable versions stay distinct", () => {
    for (const tool of ["node", "trantor", "herdr"]) {
      assert.equal(step(checkMachine("studio-mac", fake(inventory({ [tool]: ["", 127] }))), tool).state, "missing");
      assert.equal(step(checkMachine("studio-mac", fake(inventory({ [tool]: ["unreadable"] }))), tool).state, "unknown");
    }
    const r = checkMachine("studio-mac", fake(inventory({ node: ["", 127], trantor: ["", 127], self: ["", 127] })));
    assert.equal(step(r, "node").state, "missing");
    assert.equal(step(r, "trantor").state, "missing");
  });
  check("an incompatible Trantor fails and leaves every later step waiting", () => {
    const r = checkMachine("studio-mac", fake(inventory({ self: ["unknown command", 1] })));
    assert.equal(step(r, "trantor").state, "failed");
    assert(r.steps.slice(r.steps.findIndex(s => s.id === "trantor") + 1).every(s => s.state === "waiting"));
  });
  check("a machine with as many projects as an operator has reports all of them", () => {
    const projects = Array.from({ length: 200 }, (_, n) => `a-project-with-a-long-name-${n}`);
    const many = { hubs: projects.map(project => ({ project, configured: true, address: "https://hub.example" })), projects: projects.map(project => ({ project, present: true })) };
    const r = checkMachine("studio-mac", runMeta(withMeta({}, many)), { projects });
    assert.equal(step(r, "hub").state, "ok", step(r, "hub").detail); assert.equal(step(r, "projects").state, "ok", step(r, "projects").detail);
  });
  check("unsupported OS and invalid or oversized output are rejected as data", () => {
    for (const bad of ["not a report", raw + "\n" + frame("os", "Linux"), raw + "\n$(touch bad)", "x".repeat(65537), frame("os", "x".repeat(8193)), frame("unexpected", "Linux")]) {
      const r = checkMachine("studio-mac", fake(bad));
      assert.equal(step(r, "os").state, "failed");
      assert(r.steps.slice(4).every(s => s.state === "waiting"));
    }
    assert.equal(step(checkMachine("studio-mac", fake(inventory({ os: ["OtherOS"] }))), "os").state, "failed");
    assert.equal(step(checkMachine("studio-mac", fake(inventory({ os: ["Darwin"], arch: ["arm64"] }))), "os").platform, "darwin");
  });
  check("hub is checked from the remote machine in a second bounded SSH trip", () => {
    const calls = [];
    const r = checkMachine("studio-mac", (cmd, args, options) => { calls.push({ args, options }); return runMeta()(cmd, args); }, { projects: ["demo"] });
    assert.equal(step(r, "hub").state, "ok"); assert.equal(step(r, "heartbeat").state, "ok"); assert.equal(step(r, "projects").state, "ok");
    const trips = calls.filter(c => !c.args.includes("-G")); assert.equal(trips.length, 2);
    for (const { args, options } of trips) {
      assert(args.includes("StrictHostKeyChecking=yes")); assert(args.includes("UpdateHostKeys=no"));
      assert(args.includes("ControlPath=none")); assert(args.includes("PermitLocalCommand=no"));
      assert.equal(options.timeout, 30_000); assert.equal(options.maxBuffer, 262144);
      assert.match(args.at(-1), /exec \/bin\/sh -c/);
    }
    assert.match(trips[1].args.at(-1), /curl -q.*--max-time 3/);
  });
  check("hub gaps, heartbeat failure and missing checkout are truthful", () => {
    assert.equal(step(checkMachine("studio-mac", fake(withMeta({}, { ...metadata, hubs: [{ project: "demo", configured: false, address: null }] }))), "hub").state, "missing");
    const down = checkMachine("studio-mac", runMeta(withMeta(), frame("hub_0", "000", 7)));
    assert.equal(step(down, "hub").state, "failed");
    // #18456 C: a failed later step never hides the agents and projects the frames already carried.
    assert.equal(step(down, "heartbeat").state, "ok");
    assert.equal(step(down, "agents").state, "unknown");
    assert.equal(step(down, "projects").state, "ok");
    const beat = checkMachine("studio-mac", runMeta(withMeta({ heartbeat: [JSON.stringify({ installed: true, running: false })] })));
    assert.equal(step(beat, "heartbeat").state, "failed");
    assert.equal(step(beat, "agents").state, "unknown");
    assert.equal(step(beat, "agents").agents.find(a => a.id === "codex").installed, true);
    assert.equal(step(beat, "projects").state, "ok");
    assert.equal(step(checkMachine("studio-mac", runMeta(withMeta({ heartbeat: [JSON.stringify({ installed: false })] }))), "heartbeat").state, "missing");
    assert.equal(step(checkMachine("studio-mac", runMeta(withMeta({}, { ...metadata, projects: [{ project: "demo", present: false }] })), { projects: ["demo"] }), "projects").state, "missing");
  });
  check("the disk step reports the scheduled janitor and its heartbeat fallback", () => {
    assert.equal(step(checkMachine("studio-mac", fake()), "disk").state, "ok");
    const notLoaded = checkMachine("studio-mac", fake(inventory({ diskjob: [JSON.stringify({ installed: true, running: false, detail: "LaunchAgent plist is present but not loaded (no login session?)" })] })));
    assert.equal(step(notLoaded, "disk").state, "missing");
    assert.match(step(notLoaded, "disk").detail, /heartbeat runs the janitor/);
    const absent = checkMachine("studio-mac", fake(inventory({ diskjob: [JSON.stringify({ installed: false, running: false, detail: "no LaunchAgent plist" })] })));
    assert.equal(step(absent, "disk").state, "missing");
    assert.match(step(absent, "disk").next, /trantor disk install/);
    assert.equal(step(checkMachine("studio-mac", fake(inventory({ diskjob: ["", 127] }))), "disk").state, "unknown");
    assert.equal(step(checkMachine("studio-mac", fake(inventory({ diskjob: ["not json"] }))), "disk").state, "unknown");
  });
  check("an older Trantor is never asked for its disk job, which it takes for a whole disk scan", () => {
    const older = mkdtempSync(join(dir, "older-")), asked = join(older, "asked");
    writeFileSync(join(older, "trantor"), `#!/bin/sh\nif [ "$1 $2" = "disk --help" ]; then echo "trantor disk [--dry-run]"; elif [ "$1" = disk ]; then echo x > "${asked}"; fi\n`, { mode: 0o755 });
    const report = checkMachine("studio-mac", (cmd, args) => {
      if (args.includes("-G")) return "user fixture\nport 22";
      return spawnSync("/bin/sh", ["-c", args.at(-1)], { encoding: "utf8", timeout: 10000, env: { ...process.env, PATH: `${older}:${process.env.PATH}` } }).stdout;
    });
    assert.equal(existsSync(asked), false);
    assert.equal(step(report, "disk").state === "ok", false);
  });
  check("agent installation never implies a valid sign-in", () => {
    const r = checkMachine("studio-mac", fake());
    assert.equal(step(r, "agents").state, "unknown");
    assert.deepEqual(step(r, "agents").agents.find(a => a.id === "codex"), { id: "codex", installed: true, signedIn: null });
  });
  check("known sign-in states give a complete healthy report or a sign-in action", () => {
    const healthy = checkMachine("studio-mac", runMeta(withMeta({ auth_codex: ["true"] })), { projects: ["demo"] });
    assert(healthy.steps.every(s => s.state === "ok"), JSON.stringify(healthy));
    const signedOut = checkMachine("studio-mac", fake(inventory({ auth_codex: ["false"] })));
    assert.equal(step(signedOut, "agents").state, "missing");
    assert.equal(step(signedOut, "agents").agents.find(a => a.id === "codex").signedIn, false);
  });
  check("a changed host key during the hub trip invalidates earlier login results", () => {
    const r = checkMachine("studio-mac", (cmd, args) => {
      if (!args.includes("-G") && !args.at(-1).includes("capture os")) throw new Error("REMOTE HOST IDENTIFICATION HAS CHANGED");
      return runMeta()(cmd, args);
    });
    assert.equal(step(r, "hostKey").state, "failed");
    assert(r.steps.slice(2).every(s => s.state === "waiting"));
    assert.equal(r.machine, undefined);
  });
  check("remote extra fields, credentials and command strings do not escape into report", () => {
    const malicious = { ...snapshot, token: "SECRET", health: { ...snapshot.health, secret: "SECRET" }, check: { hubs: [{ project: "demo", configured: true, address: "https://user:SECRET@hub.example" }], projects: [] } };
    const r = checkMachine("studio-mac", fake(inventory({}, malicious)));
    assert(!JSON.stringify(r).includes("SECRET")); assert.equal(step(r, "hub").state, "unknown");
    for (const route of ["-oProxyCommand=touch", "user@host extra", "$(touch bad)"]) assert.throws(() => checkMachine(route, () => assert.fail("spawn")), /SSH destination/);
    assert.throws(() => checkMachine("studio-mac", () => assert.fail("spawn"), { projects: ["../bad"] }), /valid projects/);
  });
  check("add uses the same report and keeps existing optional-herdr placement", () => {
    const path = join(dir, "config.json"); writeFileSync(path, '{"unrelated":true}');
    assert.equal(addMachine({ name: "Studio", ssh: "studio-mac" }, { path, run: fake() }).label, "studio-mac");
    assert.equal(JSON.parse(readFileSync(path)).unrelated, true);
    const before = readFileSync(path, "utf8");
    assert.throws(() => addMachine({ name: "Bad", ssh: "offline" }, { path, run: failure("Connection refused") }), /Remote Login/);
    assert.equal(readFileSync(path, "utf8"), before);
    assert.equal(probeMachine("studio-mac", fake(inventory({ herdr: ["", 127] })), { optional: ["herdr"] }).machine, "studio-mac");
    assert.throws(() => probeMachine("studio-mac", fake(inventory({ herdr: ["", 127] }))), /Install herdr/);
  });
  check("plain sh inventory runs without Node or Trantor and preserves bounded framing", () => {
    const report = checkMachine("studio-mac", (cmd, args) => {
      if (args.includes("-G")) return "user fixture\nport 22";
      const command = args.at(-1).replace('capture node node --version', 'capture node absent_node --version').replace('capture trantor trantor --version', 'capture trantor absent_trantor --version').replace('capture self trantor', 'capture self absent_trantor').replace('capture heartbeat trantor', 'capture heartbeat absent_trantor').replace('capture diskjob diskjob_field', 'capture diskjob absent_trantor');
      const result = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8", timeout: 10000 });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    });
    assert.equal(step(report, "os").state, "ok"); assert.equal(step(report, "node").state, "missing");
  });
  const fixtureBin = join(dir, "bin"); mkdirSync(fixtureBin);
  writeFileSync(join(fixtureBin, "ssh"), `#!${process.execPath}\nprocess.stdout.write(process.argv.includes('-G') ? 'user fixture\\nport 22' : ${JSON.stringify(raw)});\n`, { mode: 0o755 });
  check("CLI check emits JSON or readable steps and does not write config", () => {
    const env = { ...process.env, PATH: `${fixtureBin}:${process.env.PATH}`, AGENT_BUS_DIR: dir };
    const command = args => spawnSync(process.execPath, [join(root, "bin/machine.mjs"), "check", "--ssh", "studio-mac", ...args], { env, encoding: "utf8", timeout: 10000 });
    const before = readFileSync(join(dir, "config.json"), "utf8");
    assert.equal(JSON.parse(command(["--json"]).stdout).steps.length, 13);
    assert.match(command([]).stdout, /reachable: ok/);
    assert.equal(readFileSync(join(dir, "config.json"), "utf8"), before);
    assert.equal(command(["--project"]).status, 1);
  });
  check("local check metadata selects safe hubs and actual project checkouts", () => {
    assert.throws(() => machineCheckData(["../bad"]), /valid projects/);
    const projectsRoot = join(dir, "projects"); mkdirSync(join(projectsRoot, "demo"), { recursive: true });
    mkdirSync(join(projectsRoot, "empty"));
    // #18456 B: present takes a commit, so a bare .git no longer reads as a checkout.
    const demoGit = args => assert.equal(spawnSync("git", ["-C", join(projectsRoot, "demo"), ...args], { encoding: "utf8", timeout: 10000 }).status, 0);
    demoGit(["init", "-b", "fixture"]); demoGit(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture"]);
    mkdirSync(join(projectsRoot, "stale", ".git"), { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ projectsRoot, hubs: { demo: "https://hub.example", empty: "https://user:SECRET@hub.example", stale: "https://hub.example" }, token: "SECRET" }));
    const env = { ...process.env, AGENT_BUS_DIR: dir, RELAY_URL: "", TRANTOR_DEV_ROOT: "", HOME: dir };
    const result = spawnSync(process.execPath, [join(root, "bin/machine.mjs"), "self", "--json", "--check-data", "--project", "demo", "--project", "empty", "--project", "stale"], { env, encoding: "utf8", timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout).check;
    assert.deepEqual(data.projects, [{ project: "demo", present: true }, { project: "empty", present: false }, { project: "stale", present: false }]);
    assert.equal(data.hubs[0].address, "https://hub.example");
    assert.equal(data.hubs[1].address, null);
    assert(!JSON.stringify(data).includes("SECRET"));
  });

  const sshd = ["/usr/sbin/sshd", "/usr/local/sbin/sshd"].find(existsSync);
  if (sshd) {
    const allocate = createServer(); await new Promise(resolve => allocate.listen(0, "127.0.0.1", resolve));
    const port = allocate.address().port; await new Promise(resolve => allocate.close(resolve));
    const key = join(dir, "host-key"), identity = join(dir, "identity");
    for (const path of [key, identity]) {
      const made = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path], { timeout: 10000, encoding: "utf8" });
      assert.equal(made.status, 0, made.stderr);
    }
    const auth = join(dir, "authorized_keys"); writeFileSync(auth, readFileSync(identity + ".pub"), { mode: 0o600 });
    const known = join(dir, "known_hosts"); writeFileSync(known, `[127.0.0.1]:${port} ${readFileSync(key + ".pub", "utf8")}`);
    const serverConfig = join(dir, "sshd_config");
    writeFileSync(serverConfig, `Port ${port}\nListenAddress 127.0.0.1\nHostKey ${key}\nPidFile ${join(dir, "sshd.pid")}\nAuthorizedKeysFile ${auth}\nStrictModes no\nUsePAM no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin yes\nAllowUsers ${userInfo().username}\n`);
    const clientConfig = join(dir, "ssh_config");
    writeFileSync(clientConfig, `Host fixture\n HostName 127.0.0.1\n Port ${port}\n User ${userInfo().username}\n IdentityFile ${identity}\n IdentitiesOnly yes\n UserKnownHostsFile ${known}\n GlobalKnownHostsFile /dev/null\n`);
    const server = spawn(sshd, ["-D", "-e", "-f", serverConfig], { stdio: ["ignore", "ignore", "pipe"] });
    let errors = ""; server.stderr.on("data", b => { errors += b.toString(); });
    try {
      await new Promise(resolve => setTimeout(resolve, 250));
      assert.equal(server.exitCode, null, errors);
      const report = checkMachine("fixture", runCheckCommand, { sshConfig: clientConfig });
      check("real isolated sshd accepts the configured key and reads the OS", () => {
        assert.equal(step(report, "login").state, "ok", JSON.stringify(report));
        assert.equal(step(report, "os").state, "ok", JSON.stringify(report));
      });
      const before = readFileSync(known, "utf8"); writeFileSync(known, "");
      const fresh = checkMachine("fixture", runCheckCommand, { sshConfig: clientConfig });
      check("real new host key is reported without writing known_hosts", () => {
        assert.equal(step(fresh, "hostKey").state, "missing"); assert.equal(readFileSync(known, "utf8"), "");
      });
      writeFileSync(known, `[127.0.0.1]:${port} ${readFileSync(identity + ".pub", "utf8")}`);
      const changed = checkMachine("fixture", runCheckCommand, { sshConfig: clientConfig });
      check("real changed host key fails and blocks login", () => {
        assert.equal(step(changed, "hostKey").state, "failed"); assert.equal(step(changed, "login").state, "waiting");
      });
      writeFileSync(known, before);
    } finally {
      if (server.exitCode === null) { server.kill("SIGTERM"); await new Promise(resolve => server.once("exit", resolve)); }
      console.log(`Stopped test sshd PID ${server.pid}.`);
    }
  } else console.log("SKIP real sshd: no installed sshd.");
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(`${checks} machine check checks passed`);

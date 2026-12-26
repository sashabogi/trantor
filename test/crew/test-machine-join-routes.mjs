import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createServer, connect } from "node:net";
import { userInfo } from "node:os";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { prepareIdentity, pinRoute } from "../../lib/machine-join/storage.mjs";
import { inviteMachine } from "../../lib/machine-join/invite.mjs";
import { machineSshArgs, machineRsyncRoute } from "../../lib/machine-ssh-config.mjs";
import { checkMachine } from "../../lib/machine-check.mjs";
import { sshCommand, removeMachine } from "../../lib/machines.mjs";
import { stopElsewhere } from "../../bin/crew/remote-down.mjs";
import { swapElsewhere } from "../../bin/crew/remote-swap.mjs";
import { syncLeakDeny } from "../../bin/crew/leak-deny-sync.mjs";
import { runOnMachine } from "../../lib/run/caller.mjs";
import { inventory } from "./machine-check-fixture.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
function world(t) {
  const out = join(root, ".agent-bus-out"); mkdirSync(out, { recursive: true });
  const dir = mkdtempSync(join(out, "join routes ")), bus = join(dir, "bus"), bin = join(dir, "bin");
  mkdirSync(bus); mkdirSync(bin); mkdirSync(join(dir, ".ssh"));
  writeFileSync(join(dir, ".ssh/config"), "Host other\n HostName other.example\n User original\n Port 2222\n");
  const env = { ...process.env, HOME: dir, AGENT_BUS_DIR: bus, PATH: `${bin}:${process.env.PATH}`, JOIN_ROUTE_TEST: dir };
  const config = join(bus, "config.json"); writeFileSync(config, "{}");
  const identity = prepareIdentity(env);
  const route = pinRoute(identity, "100.100.0.2", { account: "agents", created: false, hostKeys: [identity.publicKey] }, env);
  const entry = { name: "Fixture", ssh: route.ssh, join: route.join };
  const save = managed => writeFileSync(config, JSON.stringify({ machineLabel: "local-fixture", machines: { remote: managed ? entry : { name: entry.name, ssh: entry.ssh } } }));
  const before = {};
  for (const key of ["HOME", "AGENT_BUS_DIR", "PATH", "JOIN_ROUTE_TEST"]) { before[key] = process.env[key]; process.env[key] = env[key]; }
  t.after(() => {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(dir, { recursive: true, force: true });
  });
  const common = `import { appendFileSync, readFileSync } from 'node:fs';\nimport { spawnSync } from 'node:child_process';\nconst args=process.argv.slice(2), dir=process.env.JOIN_ROUTE_TEST;\n`;
  writeFileSync(join(bin, "ssh"), `#!${process.execPath}\n${common}
appendFileSync(dir+'/calls', JSON.stringify({kind:'ssh',args})+'\\n');
if(args[0]==='-F') {
 const resolved=spawnSync('/usr/bin/ssh',['-F',args[1],'-G','agents@100.100.0.2'],{encoding:'utf8'});
 if(resolved.status!==0) process.exit(3);
 appendFileSync(dir+'/resolved',resolved.stdout);
}
const command=args.at(-1);
if(args.includes('-G')) console.log('user agents\\nport 22');
else if(command.includes('capture os')) process.stdout.write(${JSON.stringify(inventory())});
else if(command.includes('runner.mjs')) {
 const {createInterface}=await import('node:readline'); let token;
 const send=o=>process.stdout.write('\\x1e'+token+':'+JSON.stringify(o)+'\\n');
 createInterface({input:process.stdin}).on('line',line=>{if(!line)return;const o=JSON.parse(line);if(!token){token=o.token;send({ready:'/fixture/tree'});}else if(o.go){send({done:{exit:0,found:['out']}});process.exit(0);}});
} else if(command.includes('HASH:')) console.log('MISSING');
else if(command.includes('cat >')) process.stdin.resume();
else console.log(JSON.stringify({ok:true,to:'codex-2'}));
`, { mode: 0o755 });
  writeFileSync(join(bin, "rsync"), `#!${process.execPath}\n${common}
appendFileSync(dir+'/calls',JSON.stringify({kind:'rsync',args})+'\\n');process.stdin.resume();
`, { mode: 0o755 });
  return { dir, bus, env, config, identity, route, save,
    calls: () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n").map(JSON.parse),
    clear: () => writeFileSync(join(dir, "calls"), ""),
  };
}

test("every machine SSH caller selects the managed key/pin and preserves unmanaged arguments", async t => {
  const w = world(t), ctx = { project: "demo", home: w.dir, env: w.env };
  writeFileSync(join(w.dir, "deny"), "fixture\n");
  async function callers() {
    const result = {};
    async function capture(name, fn) { w.clear(); await fn(); result[name] = w.calls(); }
    await capture("sshCommand/up/versions", () => sshCommand(w.route.ssh, "true"));
    await capture("checkMachine", () => checkMachine(w.route.ssh));
    await capture("down", async () => {
      let calls = 0;
      assert.equal((await stopElsewhere(ctx, "codex", { peer: async () => ++calls === 1 ? { online: true, machine: "remote" } : null })).stopped, true);
    });
    await capture("swap", async () => {
      assert.equal((await swapElsewhere(ctx, { from: "codex", replacement: "codex", agent: "codex" }, { peer: async () => ({ online: true, machine: "remote" }), sync: () => {} })).ok, true);
    });
    await capture("leak-deny-sync", () => assert.equal(syncLeakDeny(w.route.ssh, { ctx, localPath: join(w.dir, "deny") }).status, "copied"));
    await capture("run and rsync send/receive", async () => {
      const out = new PassThrough(); out.resume();
      const result = await runOnMachine({ target: { ssh: w.route.ssh, runs: "/fixture/runs" }, project: "demo", key: "fixture", root: w.dir, listing: { files: [], links: [] }, job: {}, get: [] }, { out, say: () => {}, signal: new AbortController().signal });
      assert.equal(result.exit, 0); out.destroy();
    });
    return result;
  }
  w.save(false); const plain = await callers();
  w.save(true); const managed = await callers();
  for (const [caller, calls] of Object.entries(managed)) {
    assert(calls.length > 0, caller);
    assert.equal(calls.length, plain[caller].length, caller);
    calls.forEach((call, i) => {
      const args = [...call.args];
      if (call.kind === "ssh") {
        assert.deepEqual(args.splice(0, 2), ["-F", w.route.sshConfig], caller);
      } else {
        const at = args.indexOf("-e") + 1;
        assert(args[at].includes(`-F "${w.route.sshConfig}"`), caller);
        args[at] = args[at].replace(` -F "${w.route.sshConfig}"`, "");
      }
      assert.deepEqual(args, plain[caller][i].args, caller);
    });
  }
  const resolved = readFileSync(join(w.dir, "resolved"), "utf8");
  assert(resolved.includes(`identityfile ${w.identity.identityFile}`));
  assert(resolved.includes(`userknownhostsfile ${join(w.identity.directory, "known_hosts")}`));
  assert.match(resolved, /stricthostkeychecking true|stricthostkeychecking yes/);
  const other = spawnSync("/usr/bin/ssh", ["-F", w.route.sshConfig, "-G", "other"], { encoding: "utf8", timeout: 5000 });
  assert.equal(other.status, 0, other.stderr); assert.match(other.stdout, /hostname other.example/); assert.match(other.stdout, /user original/); assert.match(other.stdout, /port 2222/);
  assert.deepEqual(machineSshArgs("other", ["-o", "BatchMode=yes"]), ["-o", "BatchMode=yes"]);
  const originalConfig = readFileSync(join(w.dir, ".ssh/config"), "utf8");
  const removed = removeMachine("remote", w.config);
  assert.equal(removed.accountCreated, false); assert.doesNotMatch(removed.command, /userdel|deleteUser/);
  assert.equal(existsSync(w.identity.directory), false);
  assert.equal(readFileSync(join(w.dir, ".ssh/config"), "utf8"), originalConfig);
  assert.equal(existsSync(join(w.dir, ".ssh/known_hosts")), false);
});

test("invitation persists the isolated route, emits states and returns the machine check report", async t => {
  const w = world(t), states = [], original = readFileSync(join(w.dir, ".ssh/config"), "utf8");
  const report = { machine: "joined-fixture", checkedAt: 42, steps: [{ id: "node", state: "missing" }] };
  const result = await inviteMachine({ device: "chosen", name: "New fixture", account: "worker" }, {
    env: w.env, emit: row => states.push(row),
    run: () => JSON.stringify({ BackendState: "Running", Self: { TailscaleIPs: ["100.100.0.1"] }, Peer: { peer: { ID: "chosen", TailscaleIPs: ["100.100.0.2"] } } }),
    listen: async settings => {
      assert.equal(settings.existingAccount, true);
      return { code: "fixture-only", origin: "http://100.100.0.1:12345", expiresAt: 42, cancel() {}, done: Promise.resolve({ state: "joined", receipt: { account: "worker", created: false, hostKeys: [w.identity.publicKey] } }) };
    },
    check: (route, _run, options) => { assert.equal(route, "worker@100.100.0.2"); assert(existsSync(options.sshConfig)); return report; },
  });
  assert.deepEqual(states.map(row => row.state), ["waiting", "joined", "checked"]);
  assert.match(states[0].command, /\| sudo sh$/); assert(!states[0].command.includes("sh -c"));
  assert.equal(result.report, report);
  const config = JSON.parse(readFileSync(w.config)); assert.equal(config.machines[report.machine].ssh, "worker@100.100.0.2");
  assert.equal(config.machines[report.machine].enrollBy, "caller");
  assert.equal(readFileSync(join(w.dir, ".ssh/config"), "utf8"), original);
  removeMachine(report.machine, w.config);
});

test("real isolated sshd accepts the managed key and rejects a subsequently changed host key", async t => {
  const sshd = ["/usr/sbin/sshd", "/usr/local/sbin/sshd"].find(existsSync);
  if (!sshd) { t.skip("No sshd is installed; real SSH drill not run."); return; }
  const w = world(t), user = userInfo().username;
  const allocate = createServer(); await new Promise(resolve => allocate.listen(0, "127.0.0.1", resolve));
  const port = allocate.address().port; await new Promise(resolve => allocate.close(resolve));
  const auth = join(w.dir, "authorized_keys"); writeFileSync(auth, w.identity.publicKey + "\n", { mode: 0o600 });
  const hostKey = join(w.dir, "host");
  assert.equal(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostKey], { timeout: 10000 }).status, 0);
  const known = join(w.identity.directory, "known_hosts"), alias = `trantor-${w.identity.id}`;
  writeFileSync(known, `${alias} ${readFileSync(hostKey + ".pub", "utf8")}`);
  const serverConfig = join(w.dir, "sshd_config");
  writeFileSync(serverConfig, `Port ${port}\nListenAddress 127.0.0.1\nHostKey "${hostKey}"\nPidFile "${join(w.dir, "sshd.pid")}"\nAuthorizedKeysFile "${auth}"\nStrictModes no\nUsePAM no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin yes\nAllowUsers ${user}\n`);
  writeFileSync(w.route.sshConfig, readFileSync(w.route.sshConfig, "utf8").replace("HostName 100.100.0.2", "HostName 127.0.0.1").replace("Port 22", `Port ${port}`));
  let server, errors = "";
  async function start() {
    errors = "";
    server = spawn(sshd, ["-D", "-e", "-f", serverConfig], { stdio: ["ignore", "ignore", "pipe"] });
    server.stderr.on("data", chunk => { errors += chunk; });
    for (let i = 0; i < 40; i++) {
      assert.equal(server.exitCode, null, errors);
      const ready = await new Promise(resolve => {
        const socket = connect({ host: "127.0.0.1", port });
        socket.once("connect", () => { socket.destroy(); resolve(true); });
        socket.once("error", () => resolve(false));
      });
      if (ready) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail("Fixture sshd did not listen.");
  }
  async function stop() {
    if (server?.exitCode === null) { server.kill("SIGTERM"); await new Promise(resolve => server.once("close", resolve)); }
  }
  try {
    await start();
    const args = ["-F", w.route.sshConfig, "-o", "BatchMode=yes", `${user}@100.100.0.2`, "true"];
    const good = spawnSync("/usr/bin/ssh", args, { encoding: "utf8", timeout: 10000 });
    assert.equal(good.status, 0, good.stderr);
    const saved = readFileSync(known, "utf8");
    await stop();
    rmSync(hostKey); rmSync(hostKey + ".pub");
    assert.equal(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostKey], { timeout: 10000 }).status, 0);
    await start();
    const changed = spawnSync("/usr/bin/ssh", args, { encoding: "utf8", timeout: 10000 });
    assert.equal(changed.status, 255); assert.match(changed.stderr, /REMOTE HOST IDENTIFICATION HAS CHANGED/);
    assert.equal(readFileSync(known, "utf8"), saved);
  } finally { await stop(); }
});

test("Linux account-only Allow rules preserve every effective setting for other users", t => {
  const sshd = ["/usr/sbin/sshd", "/usr/local/sbin/sshd"].find(existsSync);
  if (!sshd) { t.skip("No sshd is installed; effective-policy comparison not run."); return; }
  const w = world(t), original = join(w.dir, "policy-before"), changed = join(w.dir, "policy-after");
  writeFileSync(original, "Port 22022\nAllowUsers other\nAllowGroups other\n");
  writeFileSync(changed, readFileSync(original, "utf8") + "\n# trantor-machine-join agents\nMatch User agents\n AllowUsers agents\n AllowGroups *\nMatch all\n");
  const effective = (config, user) => {
    const result = spawnSync(sshd, ["-T", "-h", w.identity.identityFile, "-f", config, "-C", `user=${user},host=fixture,addr=100.100.0.1`], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.replace(/^\S+/gm, keyword => keyword.toLowerCase());
  };
  assert.equal(effective(changed, "other"), effective(original, "other"));
  assert.match(effective(changed, "agents"), /^allowusers agents$/m);
  assert.match(effective(changed, "agents"), /^allowgroups \*$/m);
});

for (const state of ["expired", "failed"]) test(`${state} invitations delete their unused identity and save no machine`, async t => {
  const w = world(t), states = [];
  const before = readdirSync(join(w.bus, "machine-ssh"));
  const result = await inviteMachine({ device: "chosen", name: "Fixture" }, {
    env: w.env, emit: row => states.push(row.state),
    run: () => JSON.stringify({ BackendState: "Running", Self: { TailscaleIPs: ["100.100.0.1"] }, Peer: { peer: { ID: "chosen", TailscaleIPs: ["100.100.0.2"] } } }),
    listen: async () => ({ code: "fixture-only", origin: "http://100.100.0.1:12345", expiresAt: 42, cancel() {}, done: Promise.resolve({ state }) }),
    check: () => assert.fail("An unanswered invitation must not start an SSH check."),
  });
  assert.equal(result.state, state); assert.deepEqual(states, ["waiting", state]);
  assert.deepEqual(readdirSync(join(w.bus, "machine-ssh")), before);
  assert.deepEqual(JSON.parse(readFileSync(w.config)), {});
});

test("only managed IPv6 routes gain rsync host brackets", t => {
  const w = world(t), route = "agents@fd7a:115c:a1e0::2";
  assert.equal(machineRsyncRoute(route), route);
  writeFileSync(w.config, JSON.stringify({ machines: { remote: { ssh: route, join: w.route.join } } }));
  assert.equal(machineRsyncRoute(route), "agents@[fd7a:115c:a1e0::2]");
  assert.equal(machineRsyncRoute("other@fd7a:115c:a1e0::2"), "other@fd7a:115c:a1e0::2");
});

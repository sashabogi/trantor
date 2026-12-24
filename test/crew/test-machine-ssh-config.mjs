import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { sshAliases, sshConfigHosts, matchingSshHost } from "../../lib/machine-ssh-config.mjs";
import { tailnetDevices, probeMachine, runMachineCommand } from "../../lib/machines.mjs";

const dir = mkdtempSync(join(tmpdir(), "machine-ssh-"));
const config = join(dir, "config");
let checks = 0;
function check(name, fn) { fn(); console.log(`ok ${++checks} - ${name}`); }
try {
  mkdirSync(join(dir, "hosts"));
  writeFileSync(join(dir, "hosts", "mini.conf"), `Host studio-mini studio-backup\n HostName 192.0.2.45\n User builder\n IdentityFile /fixture/mini-key\n`);
  writeFileSync(config, `# Host ignored-comment\nInclude "${dir}/hosts/*.conf"\nHost dns-mini\n HostName studio-mini.example.\nHost other\n HostName 192.0.2.46\nHost * !ignored\n User fallback\n IdentityFile /fixture/default-key\n`);
  const hosts = sshConfigHosts(runMachineCommand, config);
  check("fixture aliases resolve through real ssh -G with includes, multiple names and wildcard defaults", () => {
    assert.deepEqual(sshAliases(config), ["studio-mini", "studio-backup", "dns-mini", "other"]);
    assert.equal(hosts[0].hostname, "192.0.2.45");
    assert.equal(hosts[0].user, "builder");
    assert.deepEqual(hosts[0].identityFiles, ["/fixture/mini-key", "/fixture/default-key"]);
    assert.equal(hosts.at(-1).user, "fallback");
  });
  check("matching covers IP, case-insensitive MagicDNS with trailing dot, and no match", () => {
    assert.equal(matchingSshHost(hosts, ["192.0.2.45"]).alias, "studio-mini");
    assert.equal(matchingSshHost(hosts, ["STUDIO-MINI.EXAMPLE"]).alias, "dns-mini");
    assert.equal(matchingSshHost(hosts, ["192.0.2.99"]), undefined);
    assert.deepEqual(sshConfigHosts(runMachineCommand, join(dir, "missing")), []);
  });
  check("tailnet discovery carries config alias without losing the IP or DNS alternatives", () => {
    const devices = tailnetDevices((command, args) => command === "ssh" ? runMachineCommand(command, args) : JSON.stringify({ BackendState: "Running", Peer: { a: { ID: "mini", HostName: "studio-mini", TailscaleIPs: ["192.0.2.45"], DNSName: "studio-mini.example.", Online: true } } }), { sshConfig: config });
    assert.equal(devices[0].sshConfigHost, "studio-mini");
    assert.equal(devices[0].ssh, "192.0.2.45");
    assert.equal(devices[0].dns, "studio-mini.example");
  });
  check("auth failure names the actual user and offered agent key and suggests the matching Host", () => {
    assert.throws(() => probeMachine("192.0.2.45", (command, args) => {
      if (args.includes("-G")) return runMachineCommand(command, args);
      assert(args.includes("-v"));
      throw new Error("debug1: Authenticating to 192.0.2.45:22 as 'local-user'\ndebug1: Offering public key: /fixture/agent-key ED25519 SHA256:fixture agent\nlocal-user@192.0.2.45: Permission denied (publickey).");
    }, { sshConfig: config }), error => {
      assert.match(error.message, /User: local-user/);
      assert.match(error.message, /Keys attempted: \/fixture\/agent-key/);
      assert.match(error.message, /Try SSH config Host "studio-mini"/);
      assert(!error.message.includes("debug1:"));
      return true;
    });
  });
  check("auth diagnostics without an offered key do not claim a configured key was attempted", () => {
    assert.throws(() => probeMachine("192.0.2.99", (command, args) => {
      if (args.includes("-G")) return runMachineCommand(command, args);
      throw new Error("fallback@192.0.2.99: Permission denied (publickey).");
    }, { sshConfig: config }), /User: fallback. Keys attempted: none reported by SSH/);
  });
  const bin = join(dir, "bin"); mkdirSync(bin);
  const snapshot = { machine: "studio-mini", health: { machine: "studio-mini", memTotal: 1000 } };
  for (const tool of ["node", "trantor", "herdr"]) writeFileSync(join(bin, tool), `#!/bin/sh\nif [ "$1" = machine ]; then echo '${JSON.stringify(snapshot)}'; else echo '${tool} fixture'; fi\n`, { mode: 0o755 });
  const startup = join(dir, "login-env");
  // BASH_ENV runs in both shells; only the login shell receives the tool PATH.
  writeFileSync(startup, `if shopt -q login_shell; then export PATH='${bin}'; else export PATH=/nonexistent; fi\n`);
  // Without SHLVL bash takes itself for one that sshd started and reads the machine's own .bashrc.
  const executeRemote = (_command, args) => {
    const result = spawnSync("/bin/bash", ["-c", args.at(-1)], { env: { ...process.env, SHLVL: "1", SHELL: "/bin/bash", BASH_ENV: startup }, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  check("real remote shell sees tools available only in its login PATH", () => {
    assert.equal(probeMachine("studio-mini", executeRemote).machine, "studio-mini");
    const nonLogin = spawnSync("/bin/bash", ["-c", "command -v node"], { env: { ...process.env, SHLVL: "1", BASH_ENV: startup }, encoding: "utf8" });
    assert.notEqual(nonLogin.status, 0);
  });
  check("one tool check reports every missing tool by name", () => {
    writeFileSync(startup, "export PATH=/nonexistent\n");
    assert.throws(() => probeMachine("studio-mini", executeRemote), error => {
      for (const tool of ["node", "trantor", "herdr"]) assert.match(error.message, new RegExp(`${tool} is missing from the remote login shell`));
      return true;
    });
  });
  check("a real login shell without herdr shows it missing beside the versions it has", () => {
    writeFileSync(startup, `if shopt -q login_shell; then export PATH='${bin}'; else export PATH=/nonexistent; fi\n`);
    const herdr = join(bin, "herdr");
    const script = readFileSync(herdr, "utf8");
    rmSync(herdr);
    try {
      const report = probeMachine("studio-mini", executeRemote, { optional: ["herdr"] });
      assert.equal(report.machine, "studio-mini");
      assert.equal(report.versions, "node fixture · trantor fixture · herdr missing");
      assert.throws(() => probeMachine("studio-mini", executeRemote), /herdr is missing from the remote login shell.*Install herdr/);
    } finally { writeFileSync(herdr, script, { mode: 0o755 }); }
  });
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(`${checks} SSH config and login-shell checks passed`);

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { joinScript } from "../../lib/machine-join/script.mjs";
import { machineSetupDrill } from "./machine-setup-macos-drill.mjs";
import { joinReceipt } from "../../lib/machine-join/validate.mjs";

if (process.platform !== "darwin" || process.env.GITHUB_ACTIONS !== "true" || process.env.RUN_MACHINE_JOIN_ROOT_DRILL !== "1") {
  throw new Error("This root drill runs only in its manually dispatched, disposable macOS Actions job.");
}
const root = fileURLToPath(new URL("../..", import.meta.url)), out = join(root, ".agent-bus-out");
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "macos-join-")), report = [];
const call = (command, args, allowFailure = false) => {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C" } });
  if (!allowFailure) assert.equal(result.status, 0, `${command} failed: ${result.stderr}`);
  return result;
};
const sudo = (args, allowFailure) => call("sudo", ["-n", ...args], allowFailure);
const accounts = [], aliases = [];
let fixtureInstalled = false, server, receipt, replySecret, agentsReceipt;
const hadSsh = sudo(["launchctl", "print", "system/com.openssh.sshd"], true).status === 0;
const fixture = "/usr/local/bin/tailscale";
async function apply(script, expectedExit = 0) {
  const child = spawn("sudo", ["-n", "sh"], { stdio: ["pipe", "pipe", "pipe"] });
  let errors = "";
  child.stdout.resume(); child.stderr.on("data", chunk => { errors += chunk; });
  const timer = setTimeout(() => child.kill("SIGTERM"), 45_000);
  child.stdin.on("error", () => {}); child.stdin.end(script);
  const code = await new Promise(resolve => child.once("close", resolve)); clearTimeout(timer);
  assert.equal(code, expectedExit, errors);
}
try {
  for (const account of ["agents", "joinexisting", "joinnohome"]) {
    assert.notEqual(call("id", ["-u", account], true).status, 0, "Refusing an existing runner account.");
    assert.notEqual(sudo(["test", "-e", `/Users/${account}`], true).status, 0, "Refusing an existing runner home folder.");
    assert.notEqual(sudo(["test", "-L", `/Users/${account}`], true).status, 0, "Refusing an existing runner home symlink.");
  }
  assert(!existsSync(fixture), "Refusing to replace Tailscale on this runner.");
  for (const address of ["100.100.0.1", "100.100.0.2"]) { sudo(["ifconfig", "lo0", "alias", address, "255.255.255.255"]); aliases.push(address); }
  writeFileSync(join(dir, "tailscale"), "#!/bin/sh\n# Simulate the App Store CLI failing to reach its service under sudo.\nexit 1\n", { mode: 0o755 });
  sudo(["install", "-m", "755", join(dir, "tailscale"), fixture]); fixtureInstalled = true;
  call("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "identity")]);
  const publicKey = readFileSync(join(dir, "identity.pub"), "utf8").trim().split(" ").slice(0, 2).join(" ");
  server = createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/joined" || req.headers.authorization !== `Bearer ${replySecret}`) { res.writeHead(403).end(); return; }
    let body = ""; req.on("data", chunk => { body += chunk; if (body.length > 16384) req.destroy(); });
    req.on("end", () => { receipt = body; res.end("ok"); });
  });
  await new Promise(resolve => server.listen(0, "100.100.0.1", resolve));
  const origin = `http://100.100.0.1:${server.address().port}`;
  for (const account of ["agents", "joinexisting", "joinnohome"]) {
    const existingAccount = account !== "agents";
    accounts.push(account);
    if (existingAccount) {
      let uid = 501;
      while (call("dscl", [".", "-search", "/Users", "UniqueID", String(uid)]).stdout.trim()) uid++;
      for (const [attribute, value] of [["UniqueID", String(uid)], ["PrimaryGroupID", "20"], ["UserShell", "/bin/bash"], ["NFSHomeDirectory", `/Users/${account}`], ["Password", "*"]]) {
        sudo(["dscl", ".", "-create", `/Users/${account}`, attribute, value]);
      }
      if (account === "joinexisting") {
        sudo(["createhomedir", "-c", "-u", account]);
        sudo(["-H", "-u", account, "sh", "-c", "umask 077; mkdir -p ~/.ssh; printf '# existing key file\\n' > ~/.ssh/authorized_keys"]);
      } else assert.notEqual(sudo(["test", "-d", `/Users/${account}`], true).status, 0, "Existing account must start without a home.");
    }
    replySecret = randomBytes(32).toString("hex");
    const script = joinScript({ account, existingAccount, publicKey, address: "100.100.0.2", origin, replySecret });
    if (!existingAccount) {
      for (const point of ['        dscl . -create "/Users/$account" Password \'*\'', '        createhomedir -c -u "$account" >/dev/null']) {
        const interrupted = script.replace("\n" + point + "\n", () => "\n" + point + "\n        false\n");
        assert.notEqual(interrupted, script, "The creation failure must be injected.");
        await apply(interrupted, 1);
        assert.notEqual(sudo(["dscl", ".", "-read", `/Users/${account}`], true).status, 0, "Failed creation must remove its account record.");
        assert.notEqual(sudo(["test", "-e", `/Users/${account}`], true).status, 0, "Failed creation must remove its partial home.");
      }
      report.push("New macOS account creation failures before and after home creation rolled back their account records and homes.");
    }
    await apply(script);
    const parsed = joinReceipt(receipt, account, existingAccount);
    assert.equal(parsed.created, !existingAccount);
    if (account === "agents") agentsReceipt = parsed;
    const keysBefore = sudo(["cat", `/Users/${account}/.ssh/authorized_keys`]).stdout;
    await apply(script);
    assert.equal(sudo(["cat", `/Users/${account}/.ssh/authorized_keys`]).stdout, keysBefore);
    assert(!call("id", ["-Gn", account]).stdout.split(/\s+/).includes("admin"));
    const sudoPermissions = sudo(["-l", "-U", account], true);
    assert.ifError(sudoPermissions.error);
    assert.match(sudoPermissions.stdout + sudoPermissions.stderr, /is not allowed to run sudo/);
    writeFileSync(join(dir, "known_hosts"), parsed.hostKeys.map(key => `127.0.0.1 ${key}`).join("\n") + "\n", { mode: 0o600 });
    const ssh = call("ssh", ["-F", "/dev/null", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${join(dir, "known_hosts")}`, "-o", "GlobalKnownHostsFile=/dev/null", "-i", join(dir, "identity"), `${account}@127.0.0.1`, "id -un"]);
    assert.equal(ssh.stdout.trim(), account);
    report.push(`${account}: real root setup, repeat run, SSH public-key login and non-administrator checks passed with a failing Tailscale CLI.${account === "joinnohome" ? " The existing account started without a home folder; setup created it." : ""}`);
  }
  const gui = sudo(["launchctl", "print", `gui/${call("id", ["-u", "agents"]).stdout.trim()}`], true);
  report.push(`agents GUI login domain present: ${gui.status === 0}. This job does not reboot or test FileVault pre-unlock.`);
  for (const [tool, path] of [["Claude", ".claude/.credentials.json"], ["Codex", ".codex/auth.json"], ["Kimi", ".kimi-code/credentials"]]) {
    const present = sudo(["test", "-e", `/Users/agents/${path}`], true).status === 0;
    report.push(`${tool}: documented file store ~/${path}; present in fresh account: ${present}. No provider sign-in performed; persistence of a real sign-in is untested.`);
  }
  report.push(`Login keychain exists for agents: ${sudo(["test", "-e", "/Users/agents/Library/Keychains/login.keychain-db"], true).status === 0}.`);
  await machineSetupDrill({ root, dir, receipt: agentsReceipt, publicKey, report, sudo });
} finally {
  if (server?.listening) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  for (const account of accounts.reverse()) {
    sudo(["launchctl", "bootout", `system/com.trantor.machine.${account}`], true);
    sudo(["rm", "-f", `/Library/LaunchDaemons/com.trantor.machine.${account}.plist`, `/var/db/trantor-machine-join/boot-${account}`], true);
    sudo(["sysadminctl", "-deleteUser", account], true);
    sudo(["rm", "-f", `/var/db/trantor-machine-join/${account}`], true);
  }
  if (!hadSsh) sudo(["launchctl", "unload", "-w", "/System/Library/LaunchDaemons/ssh.plist"], true);
  if (fixtureInstalled) sudo(["rm", "-f", fixture], true);
  for (const address of aliases) sudo(["ifconfig", "lo0", "-alias", address], true);
  writeFileSync(join(out, "machine-join-macos-report.txt"), report.join("\n") + "\n");
  rmSync(dir, { recursive: true, force: true });
}
console.log(report.join("\n"));

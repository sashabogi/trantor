import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { joinScript } from "../../lib/machine-join/script.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const stub = String.raw`
import { readFileSync, writeFileSync, mkdirSync, statSync, rmSync, chmodSync } from 'node:fs';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2), name = basename(process.argv[1]);
const dir = process.env.JOIN_SANDBOX;
const statePath = join(dir, 'state.json'), state = JSON.parse(readFileSync(statePath));
const save = () => writeFileSync(statePath, JSON.stringify(state));
const out = text => process.stdout.write(String(text) + '\n');
const mutate = () => { state.changes.push([name, ...args]); save(); };
switch (name) {
  case 'git': out('git version 2.43.0'); break;
  case 'softwareupdate': process.exit(1);
  case 'xcode-select': process.exit(1);
  case 'uname': out(state.system); break;
  case 'tailscale':
    if (state.tailscaleFails) process.exit(1);
    out(state.wrongMachine ? '100.100.0.9' : '100.100.0.2'); break;
  case 'ifconfig':
  case 'ip': {
    if (state.interfacesFail) process.exit(1);
    const address = state.interfaceAddress || (state.wrongMachine ? '100.100.0.9' : (state.address || '100.100.0.2'));
    const family = address.includes(':') ? 'inet6' : 'inet';
    if (name === 'ifconfig') {
      out('lo0: flags=8049<UP,LOOPBACK,RUNNING> mtu 16384\n\tinet 127.0.0.1 netmask 0xff000000');
      out('utun5: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1280\n\t'+family+' '+address+(family === 'inet' ? ' netmask 0xffffffff' : ' prefixlen 128'));
    } else {
      if (args.join(' ') !== '-o addr') process.exit(2);
      out('1: lo    inet 127.0.0.1/8 scope host lo');
      out('7: tailscale0    '+family+' '+address+(family === 'inet' ? '/32' : '/128')+' scope global tailscale0');
    }
    break;
  }
  case 'id':
    if (args.length === 1) { out(state.nonroot ? '501' : '0'); break; }
    if (!state.exists) process.exit(1);
    out(args[0] === '-Gn' ? (state.admin ? 'staff admin' : 'staff') : '501'); break;
  case 'stat': out('0:' + (statSync(args.at(-1)).mode & 0o777).toString(8)); break;
  case 'sudo':
    if (args.includes('-l')) {
      state.sudoLocale = process.env.LC_ALL; save();
      const account = args[args.indexOf('-U') + 1];
      const message = state.sudoListOutput ?? (state.sudo
        ? 'User '+account+' may run the following commands on fixture-host:\n    (ALL) ALL'
        : 'User '+account+' is not allowed to run sudo on fixture-host.');
      (state.sudoListStderr ? process.stderr : process.stdout).write(message + '\n');
      process.exit(state.sudoListStatus ?? 0);
    }
    { const at = args.includes('/bin/sh') ? args.indexOf('/bin/sh') : args.indexOf('sh');
      if (at < 0) process.exit(2);
      const r = spawnSync('/bin/sh', args.slice(at + 1), { env: { ...process.env, HOME: join(dir, 'home') }, stdio: 'inherit' });
      process.exit(r.status ?? 1); } break;
  case 'dscl':
    if (args.includes('-search')) break;
    if (args.includes('-read')) {
      if (args.includes('/Groups/com.apple.access_ssh')) process.exit(state.restricted ? 0 : 1);
      if (!state.exists) process.exit(1);
      out('GeneratedUID: '+(state.generatedIdentity || 'fixture-user')); break;
    }
    if (args.includes('-delete')) { state.exists = false; mutate(); break; }
    if ((state.rejectGeneratedUID && args.includes('GeneratedUID')) || args.includes(state.failAttribute)) {
      if (state.replaceAccountOnFailure) { state.generatedIdentity = 'replacement-user'; save(); }
      process.exit(1);
    }
    if (state.failInitialCreate && args.length === 3) process.exit(1);
    state.exists = true; mutate(); break;
  case 'getent': if (!state.exists) process.exit(1); out(state.passwd || 'agents:x:501:501::/home/agents:/bin/bash'); break;
  case 'uuidgen': out('fixture-user'); break;
  case 'useradd': state.exists = true; state.passwd='agents:x:501:501:'+args[args.indexOf('--comment')+1]+':/home/agents:/bin/bash'; mutate(); if (state.useraddFails) process.exit(1); break;
  case 'userdel': state.exists = false; rmSync(join(dir, 'home'), { recursive: true, force: true }); mutate(); break;
  case 'loginctl': if (args[0] === 'show-user') { out(state.linger ? 'yes' : 'no'); break; } state.linger=args[0] === 'enable-linger'; mutate(); break;
  case 'install': { const source=args.at(-2), target=args.at(-1); mkdirSync(join(target, '..'), {recursive:true}); writeFileSync(target, readFileSync(source), {mode:0o644}); chmodSync(target, 0o644); mutate(); break; }
  case 'createhomedir':
    mutate();
    mkdirSync(join(dir, 'home'), { recursive: true });
    if (state.homeCreationFails) process.exit(1);
    break;
  case 'sysadminctl':
    if (args[0] !== '-deleteUser') process.exit(2);
    state.exists = false; rmSync(join(dir, 'home'), { recursive: true, force: true }); mutate(); break;
  case 'dseditgroup': mutate(); break;
  case 'launchctl':
    if (args[0] === 'print') process.exit(args[1].includes('com.trantor.machine.') ? (state.booted ? 0 : 1) : (state.enabled ? 0 : 1));
    if (args[0] === 'bootstrap') { state.booted=true; mutate(); break; }
    if (args[0] === 'bootout') { state.booted=false; mutate(); break; }
    if (state.launchFailsSilently) { mutate(); break; }
    state.enabled = true; mutate(); break;
  case 'nc':
    state.portChecks = (state.portChecks || 0) + 1; state.portArgs = args; save();
    process.exit(state.enabled && !state.portClosed ? 0 : 1);
  case 'sleep': break;
  case 'systemctl':
    if (args[0] === 'is-active') process.exit(state.enabled ? 0 : 1);
    if (args[0] === 'cat') break;
    state.enabled = true; mutate(); break;
  case 'sshd':
    if (args.includes('-T') && state.restricted) {
      const account = /user=([^,]+)/.exec(args.at(-1))[1];
      const path = args.includes('-f') ? args[args.indexOf('-f') + 1] : join(dir, 'etc/ssh/sshd_config');
      const allowedAccount = state.wrongAccountCase ? account.toUpperCase() : account;
      let settings = readFileSync(path, 'utf8').includes('# trantor-machine-join '+account) ? 'allowusers '+allowedAccount+'\nallowgroups *' : 'allowusers other\nallowgroups other';
      if (state.capitalizedSettings) settings = settings.replaceAll('allowusers', 'AllowUsers').replaceAll('allowgroups', 'AllowGroups');
      out(settings);
    } break;
  case 'ssh-keygen': mutate(); break;
  case 'curl':
    state.curlArgs = args;
    state.curlConfig = readFileSync(0, 'utf8');
    state.receipt = readFileSync(args[args.indexOf('--data-binary') + 1].slice(1), 'utf8');
    save(); break;
  default: throw new Error('Unexpected sandbox command.');
}
`;

export function sandbox(t, options = {}) {
  const out = join(root, ".agent-bus-out"); mkdirSync(out, { recursive: true });
  const directory = mkdtempSync(join(out, "join-sandbox-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, "bin"); mkdirSync(bin);
  if (!options.missingHome) mkdirSync(join(directory, "home"));
  for (const name of ["git", "softwareupdate", "xcode-select", "uname", "tailscale", "ifconfig", "ip", "id", "stat", "sudo", "dscl", "getent", "uuidgen", "useradd", "userdel", "loginctl", "install", "createhomedir", "sysadminctl", "dseditgroup", "launchctl", "nc", "sleep", "systemctl", "sshd", "ssh-keygen", "curl"]) {
    writeFileSync(join(bin, name), `#!${process.execPath}\n${stub}`, { mode: 0o755 });
  }
  const keygen = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(directory, "public-fixture")], { timeout: 10_000 });
  if (keygen.status !== 0) throw new Error("Could not prepare the sandbox public key.");
  const publicKey = readFileSync(join(directory, "public-fixture.pub"), "utf8").trim().split(" ").slice(0, 2).join(" ");
  mkdirSync(join(directory, "etc/ssh"), { recursive: true });
  writeFileSync(join(directory, "etc/ssh/ssh_host_ed25519_key.pub"), publicKey + "\n");
  writeFileSync(join(directory, "etc/ssh/sshd_config"), "Port 22\nAllowUsers other\nAllowGroups other\n", { mode: 0o600 });
  const state = { system: "Darwin", exists: false, enabled: false, restricted: false, changes: [], ...options };
  writeFileSync(join(directory, "state.json"), JSON.stringify(state));
  const replySecret = randomBytes(32).toString("hex");
  const source = joinScript({ account: options.account || "agents", existingAccount: !!options.existingAccount, address: options.address || "100.100.0.2", publicKey, origin: "http://100.100.0.1:12345", replySecret });
  const script = source.replace('PATH=/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin', `PATH='${bin}:/usr/bin:/bin'`)
    .replaceAll('/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress', directory + '/clt-marker')
    .replaceAll('/var/db/trantor-machine-join', directory + '/records')
    .replaceAll('/var/lib/trantor-machine-join', directory + '/records')
    .replaceAll('/Users/$account', directory + '/Users/$account')
    .replaceAll('/home/$account', directory + '/homes/$account')
    .replaceAll('/Library/LaunchDaemons/', directory + '/LaunchDaemons/')
    .replaceAll('/etc/ssh/', directory + '/etc/ssh/');
  return { directory, source, publicKey, replySecret,
    state: () => JSON.parse(readFileSync(join(directory, "state.json"))),
    run: (input = script) => spawnSync("/bin/sh", [], { input, env: { ...process.env, JOIN_SANDBOX: directory }, encoding: "utf8", timeout: 15_000 }),
    script,
  };
}

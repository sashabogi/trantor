import { mkdirSync, lstatSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { machineSshRoot } from "../machine-ssh-config.mjs";
import { refreshProjectSsh, forgetProjectSsh } from "./project-ssh.mjs";
import { accountName, hostPublicKey, tailnetAddress } from "./validate.mjs";

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.uid !== process.getuid()) throw new Error("The managed SSH directory must be private and owned by this account.");
}
function configQuote(path) {
  if (!isAbsolute(path) || /[\x00-\x1f\x7f"\\%]/.test(path)) throw new Error("The SSH file path contains unsupported characters.");
  return `"${path}"`;
}
export function prepareIdentity(env = process.env) {
  const root = machineSshRoot(env);
  privateDirectory(root);
  const id = randomUUID(), directory = join(root, id);
  privateDirectory(directory);
  const identityFile = join(directory, "identity");
  try {
    const result = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "trantor-machine", "-f", identityFile], { timeout: 10_000, stdio: "ignore" });
    if (result.error || result.status !== 0) throw new Error("Could not create the machine SSH key.");
    return { id, directory, identityFile, publicKey: hostPublicKey(readFileSync(`${identityFile}.pub`, "utf8").trim()) };
  } catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
}
export function pinRoute(identity, address, receipt, env = process.env) {
  if (!tailnetAddress(address)) throw new Error("Invalid Tailscale address.");
  const account = accountName(receipt.account);
  const alias = `trantor-${identity.id}`;
  const knownHostsFile = join(identity.directory, "known_hosts"), sshConfig = join(identity.directory, "config");
  writeFileSync(knownHostsFile, receipt.hostKeys.map(key => `${alias} ${hostPublicKey(key)}`).join("\n") + "\n", { mode: 0o600, flag: "wx" });
  const lines = [`Host ${address}`, ` HostName ${address}`, ` User ${account}`, " Port 22", ` HostKeyAlias ${alias}`,
    ` IdentityFile ${configQuote(identity.identityFile)}`, ` UserKnownHostsFile ${configQuote(knownHostsFile)}`,
    " GlobalKnownHostsFile /dev/null", " StrictHostKeyChecking yes", " UpdateHostKeys no", " IdentitiesOnly yes", " IdentityAgent none",
    " PasswordAuthentication no", " KbdInteractiveAuthentication no", " PreferredAuthentications publickey", " ControlMaster no", " ControlPath none",
    " ProxyCommand none", " ProxyJump none", " CanonicalizeHostname no", " ClearAllForwardings yes", " PermitLocalCommand no", " RemoteCommand none",
    `Host * !${address}`, ` Include ${configQuote(join(env.HOME || homedir(), ".ssh/config"))}`, " Include /etc/ssh/ssh_config", ""];
  writeFileSync(sshConfig, lines.join("\n"), { mode: 0o600, flag: "wx" });
  refreshProjectSsh(dirname(identity.directory), env.HOME || homedir());
  return { ssh: `${account}@${address}`, sshConfig, join: { id: identity.id, account, created: receipt.created, publicKey: identity.publicKey } };
}
export function discardIdentity(identity) {
  rmSync(identity.directory, { recursive: true, force: true });
  refreshProjectSsh(dirname(identity.directory));
}
export function removeIdentity(id, configFile) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid managed machine ID.");
  const root = join(dirname(configFile), "machine-ssh");
  privateDirectory(root);
  rmSync(join(root, id), { recursive: true, force: true });
  refreshProjectSsh(root);
  const registry = JSON.parse(readFileSync(configFile, "utf8"));
  const remaining = Object.values(registry.machines ?? {}).filter(row => row.join?.id && row.join.id !== id).length;
  forgetProjectSsh(root, id, remaining);
}

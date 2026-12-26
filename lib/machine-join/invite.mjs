import { configPath, readMachinesConfig, runMachineCommand, saveJoinedMachine } from "../machines.mjs";
import { checkMachine } from "../machine-check.mjs";
import { accountName, invitationDevice } from "./validate.mjs";
import { prepareIdentity, pinRoute, discardIdentity } from "./storage.mjs";
import { listenJoin } from "./listener.mjs";
import { joinScript } from "./script.mjs";

export async function inviteMachine({ device, name, account }, { env = process.env, run = runMachineCommand, listen = listenJoin, check = checkMachine, emit = row => console.log(JSON.stringify(row)), signal } = {}) {
  name = name?.trim();
  if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("Give the machine a name of 1 to 80 characters.");
  const existingAccount = account !== undefined;
  account = accountName(account);
  const selected = invitationDevice(JSON.parse(run("tailscale", ["status", "--json"])), device);
  const path = configPath(env), registry = readMachinesConfig(path);
  if (Object.values(registry.machines ?? {}).some(row => row.name === name || row.ssh === `${account}@${selected.address}`)) throw new Error("That machine name or account route is already added. Remove its saved route before inviting it again.");
  const identity = prepareIdentity(env);
  let invitation, joined = false;
  const cancel = () => invitation?.cancel();
  try {
    invitation = await listen({ ...selected, account, existingAccount, script: credentials => joinScript({ ...credentials, account, existingAccount, address: selected.address, publicKey: identity.publicKey }) });
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    emit({ state: "waiting", account, expiresAt: invitation.expiresAt, command: `curl -fsS ${invitation.origin}/join/${invitation.code} | sudo sh` });
    const result = await invitation.done;
    if (result.state !== "joined") { emit({ state: result.state }); return result; }
    joined = true;
    const route = pinRoute(identity, selected.address, result.receipt, env);
    const provisional = `joined-${identity.id}`;
    saveJoinedMachine(provisional, { name, device, enrollBy: "caller", ssh: route.ssh, join: route.join }, path);
    emit({ state: "joined", label: provisional, account, ssh: route.ssh });
    const report = check(route.ssh, undefined, { sshConfig: route.sshConfig });
    const label = saveJoinedMachine(provisional, { name, device, enrollBy: "caller", ssh: route.ssh, join: route.join, versions: report.versions || "", checkedAt: report.checkedAt }, path, report.machine);
    const answer = { state: "checked", label, report };
    emit(answer);
    return answer;
  } catch {
    emit({ state: "failed", reason: joined ? "The machine answered, but saving or checking its SSH route failed. Its private key was kept in the machine-ssh directory for recovery." : "Could not start the invitation. Check Tailscale and local SSH file permissions." });
    return { state: "failed" };
  } finally {
    signal?.removeEventListener("abort", cancel);
    invitation?.cancel();
    if (invitation) await invitation.done;
    if (!joined) discardIdentity(identity);
  }
}

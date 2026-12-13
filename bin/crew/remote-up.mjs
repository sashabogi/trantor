import { resolveProjectSigner } from "../../lib/identity.mjs";
import { spawnSync } from "node:child_process";
import { busConfig } from "./remote-down.mjs";
import { syncLeakDeny } from "./leak-deny-sync.mjs";
import { placementMachines } from "../../lib/machine-placement.mjs";
import { remoteUpCommand, sshCommand } from "../../lib/machines.mjs";
import { signedGet } from "../../hooks/lib/api.mjs";

export function takeMachine(args) {
  const at = args.indexOf("--machine");
  if (at < 0) return { args, machine: "" };
  const machine = args[at + 1];
  if (!machine || machine.startsWith("--") || args.lastIndexOf("--machine") !== at) throw new Error("--machine requires one known machine ID");
  return { machine, args: [...args.slice(0, at), ...args.slice(at + 2)] };
}
function runRemote(command, args, env) {
  const options = { encoding: "utf8", timeout: 180_000, maxBuffer: 2 * 1024 * 1024 };
  if (env) options.env = env;
  const result = spawnSync(command, args, options);
  if (result.error) throw result.error;
  // Launch compatibility notes are stderr; stdout remains the remote JSON protocol.
  if (result.stderr?.trim()) console.error(result.stderr.trim());
  if (!result.stdout?.trim()) throw new Error(result.stderr?.trim() || `SSH exited ${result.status}`);
  return result.stdout.trim();
}
export async function remoteOccupied(ctx, get = signedGet, signer = resolveProjectSigner) {
  const session = ctx.env?.RELAY_SESSION || (await signer(ctx.hub, ctx.project)).name;
  const response = await get(`${ctx.hub}/peers?project=${encodeURIComponent(ctx.project)}`, { project: ctx.project, session, timeoutMs: 8000 });
  if (!response.ok) throw new Error("Cannot read occupied seat names from the hub; no remote seat started.");
  return (response.json?.peers ?? []).filter(peer => peer.session.endsWith(`:${ctx.project}`)).map(peer => peer.session.slice(0, -ctx.project.length - 1));
}

export async function upElsewhere(ctx, machine, args, {
  placements = placementMachines,
  run,
  get = signedGet,
  signer = resolveProjectSigner,
  sync = syncLeakDeny,
} = {}) {
  if (ctx.dry) throw new Error("Remote placement requires a live health check; dry-run does not launch seats.");
  if (/^https?:\/\/(localhost|127\.|\[::1\])/.test(ctx.hub)) throw new Error("Pin this project to a hub reachable from both machines before adding a remote seat.");
  const session = ctx.env?.RELAY_SESSION || (await signer(ctx.hub, ctx.project)).name;
  const machines = await placements(ctx.project, { config: busConfig(ctx), hub: ctx.hub, session });
  const target = machines.find(row => row.label === machine);
  if (!target?.available) throw new Error(target?.reason || "Unknown machine. Add it in Settings > Machines.");
  sync(target.ssh, { ctx, machine });
  const execRemote = run || ((command, sshArgs) => runRemote(command, sshArgs, ctx.env));
  const output = sshCommand(target.ssh, remoteUpCommand(ctx.project, args, ctx.hub, machine), execRemote);
  const result = JSON.parse(output.split("\n").at(-1));
  if (!result.ok) return { ...result, machine };
  const peers = await get(`${ctx.hub}/peers?project=${encodeURIComponent(ctx.project)}`, { project: ctx.project, session, timeoutMs: 8000 });
  const seats = String(result.seat || "").split(",").filter(Boolean);
  if (!peers.ok || !seats.length || seats.some(seat => !peers.json?.peers?.some(peer => peer.session === `${seat}:${ctx.project}` && peer.online && peer.machine === machine))) {
    return { ...result, ok: false, machine, reason: "The remote command returned, but its seats are not online on the selected machine. Check the machine before retrying." };
  }
  return { ...result, machine };
}

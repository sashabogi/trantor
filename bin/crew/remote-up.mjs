import { resolveProjectSigner } from "../../lib/identity.mjs";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { busConfig } from "./remote-down.mjs";
import { syncLeakDeny } from "./leak-deny-sync.mjs";
import { placementMachines } from "../../lib/machine-placement.mjs";
import { isLocalMachine, remoteUpCommand, sshCommand } from "../../lib/machines.mjs";
import { signedGet } from "../../hooks/lib/api.mjs";

export function takeMachine(args) {
  const at = args.indexOf("--machine");
  if (at < 0) return { args, machine: "" };
  const machine = args[at + 1];
  if (!machine || machine.startsWith("--") || args.lastIndexOf("--machine") !== at) throw new Error("--machine requires one known machine ID");
  const rest = [...args.slice(0, at), ...args.slice(at + 2)];
  if (isLocalMachine(machine)) return { machine: "", local: true, args: rest };
  return { machine, args: rest };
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
  return (response.json?.peers ?? []).filter(peer => peer.session.endsWith(`:${ctx.project}`))
    .filter(peer => !(ctx.requested && peer.session === `${ctx.requested}:${ctx.project}` && peer.machine && peer.machine === ctx.env.TRANTOR_EXPECT_MACHINE))
    .map(peer => peer.session.slice(0, -ctx.project.length - 1));
}

export async function upElsewhere(ctx, machine, args, {
  placements = placementMachines,
  run,
  get = signedGet,
  signer = resolveProjectSigner,
  sync = syncLeakDeny,
  pause = sleep,
  now = Date.now,
  registerTimeoutMs = 30_000,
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
  const seats = String(result.seat || "").split(",").filter(Boolean);
  if (!seats.length) return { ...result, ok: false, machine, reason: "The remote command returned no seat names to verify on the bus." };
  // Bus registration can precede machine presence; give the final check the same polling window as crew-verify.
  const deadline = now() + registerTimeoutMs;
  for (;;) {
    const peers = await get(`${ctx.hub}/peers?project=${encodeURIComponent(ctx.project)}`, { project: ctx.project, session, timeoutMs: 8000 });
    const missing = seats.flatMap(seat => {
      const peer = peers.json?.peers?.find(row => row.session === `${seat}:${ctx.project}`);
      if (peer?.online && peer.machine === machine) return [];
      return [`${seat}: ${peer?.online ? `online on ${peer.machine || "an unlabelled machine"}` : "not online on the bus"}`];
    });
    if (peers.ok && !missing.length) return { ...result, machine };
    if (now() >= deadline) {
      const detail = peers.ok ? missing.join("; ") : `could not read the bus (${peers.reason || peers.json?.error || `HTTP ${peers.status}`})`;
      const observed = seats.map(seat => {
        const session = `${seat}:${ctx.project}`;
        const peer = peers.json?.peers?.find(row => row.session === session);
        return { session, online: peer?.online ?? null, machine: peer?.machine ?? null, lastSeen: peer?.lastSeen ?? null };
      });
      return { ...result, ok: false, machine, reason: `The remote command returned, but could not verify its seats on ${machine}: ${detail}. HTTP ${peers.status ?? "unknown"}; reader=${session}; observed=${JSON.stringify(observed)}. Check the machine before retrying.` };
    }
    await pause(1000);
  }
}

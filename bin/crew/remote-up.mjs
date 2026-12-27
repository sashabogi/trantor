import { enrolledOwner } from "../../lib/identity.mjs";
import { sfetch } from "../../lib/signed-fetch.mjs";
import { projectSigner } from "../../lib/enroll.mjs";
import { machineSshArgs } from "../../lib/machine-ssh-config.mjs";
import { shellQuote } from "./core.mjs";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { busConfig } from "./remote-down.mjs";
import { syncLeakDeny } from "./leak-deny-sync.mjs";
import { placementMachines } from "../../lib/machine-placement.mjs";
import { isLocalMachine, remoteUpCommand, sshCommand, SSH_ROUTE } from "../../lib/machines.mjs";
import { signedGet } from "../../hooks/lib/api.mjs";

export function takeMachine(args) {
  const at = args.indexOf("--machine");
  if (at < 0) return { args, machine: "" };
  const machine = args[at + 1];
  if (!machine || machine.startsWith("--") || args.lastIndexOf("--machine") !== at) throw new Error("--machine requires one known machine ID");
  const rest = [...args.slice(0, at), ...args.slice(at + 2)];
  if (machine === "here" || isLocalMachine(machine)) return { machine: "", local: true, args: rest };
  return { machine, args: rest };
}
function runRemote(command, args, { env, input, timeout = 180_000 } = {}) {
  const options = { encoding: "utf8", timeout, input, maxBuffer: 2 * 1024 * 1024 };
  if (env) options.env = env;
  const result = spawnSync(command, args, options);
  const packet = input ? JSON.parse(input) : null;
  const secrets = packet ? [packet.account, ...packet.seats] : [];
  const clean = value => secrets.reduce((text, secret) => text.replaceAll(secret, "[invite]"), String(value || ""));
  if (result.error) throw new Error(clean(result.error.message));
  result.stdout = clean(result.stdout);
  result.stderr = clean(result.stderr);
  // Launch compatibility notes are stderr; stdout remains the remote JSON protocol.
  if (result.stderr?.trim()) console.error(result.stderr.trim());
  if (!result.stdout?.trim()) throw new Error(result.stderr?.trim() || `SSH exited ${result.status}`);
  return result.stdout.trim();
}
const LOOPBACK_HUB = /^https?:\/\/(localhost|127\.|\[::1\])/;
async function projectPeers(ctx, get, signer, refusal) {
  const session = ctx.env?.RELAY_SESSION || (await signer(ctx.hub, ctx.project)).name;
  const response = await get(`${ctx.hub}/peers?project=${encodeURIComponent(ctx.project)}`, { project: ctx.project, session, timeoutMs: 8000 });
  if (!response.ok) throw new Error(refusal);
  return (response.json?.peers ?? []).filter(peer => peer.session.endsWith(`:${ctx.project}`));
}
const nameOf = (ctx, peer) => peer.session.slice(0, -ctx.project.length - 1);
/** Seat names other machines hold, so a seat started here never takes one of them. */
export async function namesElsewhere(ctx, { config = busConfig(ctx), get = signedGet, signer = projectSigner } = {}) {
  if (!Object.keys(config.machines ?? {}).length || LOOPBACK_HUB.test(ctx.hub)) return [];
  const peers = await projectPeers(ctx, get, signer, "Cannot read the seat names on other machines from the hub; no seat started here.");
  return peers.filter(peer => peer.machine && !isLocalMachine(peer.machine, config)).map(peer => nameOf(ctx, peer));
}
export async function remoteOccupied(ctx, get = signedGet, signer = projectSigner) {
  const peers = await projectPeers(ctx, get, signer, "Cannot read occupied seat names from the hub; no remote seat started.");
  return peers
    .filter(peer => !(ctx.requested && peer.session === `${ctx.requested}:${ctx.project}` && peer.machine && peer.machine === ctx.env.TRANTOR_EXPECT_MACHINE))
    .map(peer => nameOf(ctx, peer));
}
// The start command has not been sent yet when this runs, so a refusal here means no seat started there.
async function readyMachine(ctx, machine, { placements, signer, execRemote, fallback, config }) {
  if (ctx.dry) throw new Error("Remote placement requires a live health check; dry-run does not launch seats.");
  if (LOOPBACK_HUB.test(ctx.hub)) throw new Error("Pin this project to a hub reachable from both machines before adding a remote seat.");
  const session = ctx.env?.RELAY_SESSION || (await signer(ctx.hub, ctx.project)).name;
  const machines = await placements(ctx.project, { config, hub: ctx.hub, session });
  const target = machines.find(row => row.label === machine);
  if (!target?.available) throw new Error(target?.reason || "Unknown machine. Add it in Settings > Machines.");
  if (fallback && sshCommand(target.ssh, `command -v trantor || echo ${NO_CLI}`, execRemote).endsWith(NO_CLI)) {
    throw new Error("The trantor command is not installed there or not on PATH.");
  }
  return { session, target };
}
const NO_CLI = "TRANTOR_CLI_MISSING";

/** `fallback`: the caller starts here what surely did not start there. It proves the connection before the start
 *  command goes out, and asks the other machine to refuse a signed-out agent instead of starting it. */
export async function upElsewhere(ctx, machine, args, {
  config = busConfig(ctx),
  placements = placementMachines,
  run,
  get = signedGet,
  signer = projectSigner,
  sync = syncLeakDeny,
  pause = sleep,
  now = Date.now,
  registerTimeoutMs = 30_000,
  fallback = false,
} = {}) {
  const execRemote = run || ((command, sshArgs, options) => runRemote(command, sshArgs, { env: ctx.env, ...options }));
  const { session, target } = await readyMachine(ctx, machine, { placements, signer, execRemote, fallback, config })
    .catch(error => { throw Object.assign(error, { nothingStarted: true }); });
  let input;
  if (Object.hasOwn(config.machines || {}, machine) && config.machines[machine].enrollBy === "caller") {
    registeredCaller(config, machine, target.ssh);
    input = await callerPacket(ctx.hub, ctx.project, machine, seatCount(args))
      .catch(error => { throw Object.assign(error, { nothingStarted: true }); });
  }
  sync(target.ssh, { ctx, machine });
  const remoteArgs = input ? [...args, "--enroll-stdin"] : args;
  const launch = remoteUpCommand(ctx.project, remoteArgs, ctx.hub, machine, fallback ? ["TRANTOR_UP_REFUSE_SIGNED_OUT=1"] : []);
  const execute = (command, sshArgs) => execRemote(command, sshArgs, { input, timeout: 180_000, env: ctx.env });
  const output = await (input ? callerSsh(target.ssh, launch, execute, config, ctx.env) : sshCommand(target.ssh, launch, execute));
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

function registeredCaller(config, machine, route) {
  const entry = Object.hasOwn(config.machines || {}, machine) ? config.machines[machine] : null;
  if (entry?.enrollBy !== "caller" || entry.ssh !== route) {
    throw new Error("Caller enrollment requires the machine's registered SSH route and enrollBy mark.");
  }
}

function seatCount(args) {
  const values = new Set(["--task", "--difficulty", "--diff", "--as", "--job"]);
  let count = 0;
  for (let i = 0; i < args.length; i++) {
    if (values.has(args[i])) i++;
    else if (!args[i].startsWith("--")) count++;
  }
  if (count > 100) throw new Error("Caller enrollment accepts at most 100 seats.");
  return count || 1;
}

async function callerPacket(hub, project, machine, count) {
  const owner = await enrolledOwner(hub);
  if (!owner) throw new Error("Starting seats there needs the owner; run it from your own computer.");
  const tokens = [];
  for (let i = 0; i <= count; i++) {
    const response = await sfetch(`${hub}/invite`, {
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ scopes: [{ project, role: "write" }], kind: "agent", ttlSec: 300, replace: false }),
    }, owner);
    if (!response.ok) throw new Error(`The owner could not invite this machine (HTTP ${response.status}).`);
    const { token } = await response.json();
    if (!/^[a-f0-9]{64}$/.test(token || "")) throw new Error("The hub returned an invalid invite.");
    tokens.push(token);
  }
  return JSON.stringify({ version: 1, hub, project, machine, account: tokens.shift(), seats: tokens }) + "\n";
}

// Setup enrolls the account before its first heartbeat, without starting a seat.
export async function enrollRemoteMachine({ project, hub, machine, route, config, env, run = runRemote }) {
  try { registeredCaller(config, machine, route); }
  catch (error) { return { ok: false, reason: error.message }; }
  const remote = async input => {
    const flags = input ? ["--enroll-account", "--enroll-stdin"] : ["--enroll-account"];
    const command = remoteUpCommand(project, flags, hub, machine);
    const output = await callerSsh(route, command, (binary, args) => run(binary, args, { input, timeout: 30_000, env }), config, env);
    return JSON.parse(output.trim().split("\n").at(-1));
  };
  try {
    const present = await remote();
    if (present.ok) return { ok: true, changed: false };
    if (present.needsInvite) {
      const input = await callerPacket(hub, project, machine, 0);
      const joined = await remote(input);
      if (joined.ok) return { ok: true, changed: true };
      return { ok: false, reason: enrollReason(joined.reason) };
    }
    return { ok: false, reason: enrollReason(present.reason) };
  } catch (error) { return { ok: false, reason: enrollReason(error.diagnostic || error.message) }; }
}

/** What the other machine said, in one line. An invite is 64 hex digits, so nothing that long gets through. */
function enrollReason(text) {
  const said = String(text || "").trim().split("\n").at(-1).replace(/[a-f0-9]{32,}/gi, "[removed]").slice(0, 300);
  return `Could not let the account into the project${said ? `: ${said}` : "; check its connection and owner access"}`;
}

function callerSsh(route, command, run, config, env) {
  if (!SSH_ROUTE.test(route)) throw new Error("Invalid registered SSH route.");
  const args = machineSshArgs(route, ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"], { config, env });
  return run("ssh", [...args, route, `exec "\${SHELL:-/bin/sh}" -lc ${shellQuote(command)}`]);
}

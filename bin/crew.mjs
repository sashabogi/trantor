#!/usr/bin/env node
import { CALLER_REQUIRED, enrollByCaller, projectSigner, readCallerInvites } from "../lib/enroll.mjs";
import { normalizeUpSeat, parkedSeat } from "../lib/seat-revival.mjs";
import { releaseDeadSeat } from "../lib/seat-retirement.mjs";
import { seatProcesses, signalProcesses } from "./crew/processes.mjs";
import { claimPersona, releasePersona } from "./crew/claim-persona.mjs";
import { join } from "node:path";
import { call, createContext } from "./crew/core.mjs";
import { createCmuxAdapter, spawnCmux } from "./crew/cmux.mjs";
import { createHerdrAdapter, spawnHerdr } from "./crew/herdr.mjs";
import { resolveSpec, reportSkipped } from "./crew/models.mjs";
import { openOrchestrator } from "./crew/open.mjs";
import { restoreOrchestrators } from "./crew/restore.mjs";
import { continueParkedSeat } from "./crew/continue.mjs";
import { performSwap, swapOptions, swapRuntime, swapSigner } from "./crew/swap.mjs";
import { SWAP_HERE_ENV, seatDirHere, swapElsewhere } from "./crew/remote-swap.mjs";
import { redactKeys } from "../lib/redact.mjs";
import { reapSeat, down, prune, readRows } from "./crew/state.mjs";
import { spawnTerminal, spawnTmux } from "./crew/tmux.mjs";
import { epochMs, failedAgents, verifyCrew } from "./crew/verify.mjs";
import { guardCrossProjectUp, noProjectLine } from "./crew/worktrees.mjs";
import { preflightFirstSeat } from "./crew/preflight.mjs";
import { resolveAgentLaunchSpecs } from "../lib/agent-preferences.mjs";
import { machineSelf } from "../lib/machines.mjs";
import { machineLabel } from "../lib/machine-label.mjs";
import { seatPlacement } from "../lib/seat-placement.mjs";
import { busConfig } from "./crew/remote-down.mjs";
import { namesElsewhere, takeMachine, upElsewhere, remoteOccupied } from "./crew/remote-up.mjs";
import { seatLivingHere, seatsOn, upArgs, upThereOrHere } from "./crew/placed-up.mjs";
import { checkSeatsHere } from "./crew/up-checks.mjs";
import { readConfig, checkoutFor, hostId } from "../lib/project.mjs";
import { JOBS } from "../lib/machine-test/run.mjs";

const [command = "up", ...inputArgs] = process.argv.slice(2);
const jsonMode = inputArgs.includes("--json");
const rawArgs = inputArgs.filter(arg => arg !== "--json");
const output = console.log.bind(console);
const diagnostics = [];
if (jsonMode) console.log = (...parts) => {
  const line = redactKeys(parts.join(" "));
  diagnostics.push(line);
  console.error(line);
};
// True from the moment a seat may be running, here or on another machine.
let mayHaveStarted = false;
let notStarted = [];
// The machine that asked for this start over SSH reads these two fields, and starts here only what they name.
function startFacts(code) {
  if (command !== "up" || code === 0) return {};
  if (!mayHaveStarted) return { nothingStarted: true };
  return notStarted.length ? { notStarted } : {};
}
const jsonResult = (code, extra = {}) => ({ ok: code === 0, action: command, seat: resultSeat, moved: [], ...startFacts(code), ...extra });
let resultSeat = rawArgs.filter(a => !a.startsWith("--")).join(",");
let ctx;
let overSsh = false;
try {
  ctx = createContext(command);
  overSsh = command === "up" && ctx.env.TRANTOR_UP_HERE === "1" && Boolean(ctx.env.TRANTOR_EXPECT_MACHINE);
  if ((command === "down" && ctx.env.TRANTOR_DOWN_HERE === "1") ||
      (command === "swap" && ctx.env[SWAP_HERE_ENV] === "1")) {
    const dir = checkoutFor(ctx.project, ctx.env);
    if (!dir) throw new Error(`No checkout for ${ctx.project} on this machine; nothing was stopped.`);
    ctx.dir = dir;
  }
  if (overSsh) {
    if (machineSelf().machine !== ctx.env.TRANTOR_EXPECT_MACHINE) throw new Error("SSH reached a different machine; no seat was started.");
    const dir = checkoutFor(ctx.project, ctx.env);
    if (!dir && !rawArgs.includes("--enroll-account")) throw new Error(`No checkout for ${ctx.project} on this machine. Clone it into the configured projects folder first.`);
    if (dir) ctx.dir = dir;
  }
}
catch (error) { if (jsonMode) output(JSON.stringify(jsonResult(1, { reason: redactKeys(error.message) }))); else console.error(error.message); process.exit(1); }

const adapters = {
  cmux: createCmuxAdapter(ctx),
  herdr: createHerdrAdapter(ctx),
};

function usage() {
  console.log("usage: crew.mjs up <agent...> | crew.mjs open [<project>] | crew.mjs restore [--dry-run] | crew.mjs swap <old> <new[:provider[/model]]> | crew.mjs down [<agent>...] [--all] [--fleet] | crew.mjs prune");
}

const UP_USAGE = "usage: trantor up [--task K] [--difficulty D] [--as NAME] [--machine NAME] [--job NAME] [--json] [--dry-run] <agent…>";
const UP_VALUE_FLAGS = { "--task": ["task", "a task"], "--difficulty": ["difficulty", "a difficulty"], "--diff": ["difficulty", "a difficulty"], "--as": ["persona", "a persona name"], "--job": ["job", "a canned job name"] };

// #16314: a flag up does not know is refused here, before placement or launch — it used to become
// a seat name, fail model resolution, and launch the rest of the crew anyway.
function parseUpArgs(args) {
  const result = { task: "code", difficulty: "medium", specs: [] };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const [key, noun] = UP_VALUE_FLAGS[arg] || [];
    if (arg === "--enroll-stdin") result.enrollStdin = true;
    else if (arg === "--enroll-account") result.enrollAccount = true;
    else if (arg === "--await-contract") result.awaitContract = true;
    else if (arg === "--dry-run") result.dry = true;
    else if (key) {
      result[key] = args[index + 1];
      if (!result[key] || /^--?[A-Za-z]/.test(result[key])) throw new Error(`trantor up: ${arg} requires ${noun}\n${UP_USAGE}`);
      index += 1;
    } else if (/^--?[A-Za-z]/.test(arg)) throw new Error(`trantor up: unknown flag '${arg}'\n${UP_USAGE}`);
    else result.specs.push(arg);
  }
  return result;
}

function spawnCrew(options, skipped) {
  const resolve = seat => {
    if (seat.revive && !ctx.dry) signalProcesses(seatProcesses(ctx, ctx.project, seat.persona), "SIGKILL");
    reapSeat(ctx, seat.persona);
    return seat;
  };
  const pruneNow = () => prune(ctx, adapters);
  if (ctx.mux === "herdr") spawnHerdr(ctx, options.specs, resolve, pruneNow);
  else if (ctx.mux === "cmux") spawnCmux(ctx, options.specs, resolve, pruneNow);
  else if (ctx.mux === "tmux") spawnTmux(ctx, options.specs, resolve);
  else spawnTerminal(ctx, options.specs, resolve);
}

function connect() {
  if (ctx.dry) return;
  call(process.execPath, [join(ctx.root, "bin/connect.mjs")], { env: ctx.env, cwd: ctx.dir });
}

// Names in use for this project, here and on the machines this one knows.
async function namesInUse(options, mustKnowElsewhere) {
  const occupied = readRows(ctx).filter(row => row.project === ctx.project).map(row => row.persona);
  if (ctx.dry) return occupied;
  if (overSsh) return [...occupied, ...await remoteOccupied({ ...ctx, requested: options.persona })];
  try { return [...occupied, ...await namesElsewhere(ctx)]; }
  catch (error) {
    if (mustKnowElsewhere) throw error;
    console.error(`[crew] could not read the seat names on other machines (${error.message}); going on with the names known here`);
    return occupied;
  }
}

async function runUp(options, { mustKnowElsewhere = false } = {}) {
  options = normalizeUpSeat(options);
  const requested = resolveAgentLaunchSpecs(options.specs, readConfig());
  options.specs = requested.specs;
  if (options.persona && options.specs.length !== 1) throw new Error("--as requires exactly one agent");
  resultSeat = options.specs.map(spec => spec.split(":")[0]).join(",");
  if (!options.specs.length) {
    console.log("usage: crew.mjs up [--task K --difficulty D] codex glm kimi deepseek (or set a default in Settings → Agents)");
    return 1;
  }
  if (requested.disabled.length) {
    throw new Error(`[crew] ✗ ${requested.disabled.join(", ")} ${requested.disabled.length === 1 ? "is" : "are"} disabled in ~/.agent-bus/config.json — enable the seat in Settings → Agents`);
  }
  notStarted = [...options.specs];
  if (!ctx.dry && options.enrollStdin && options.invites.seats.length !== options.specs.length) {
    throw new Error("Invite count does not match the requested seats");
  }
  if (!ctx.dry) await checkSeatsHere(ctx, options.specs);
  prune(ctx, adapters);
  if (options.persona && !ctx.dry) releaseDeadSeat(ctx, options.persona);
  connect();
  console.log(`[crew] hub for ${ctx.project}: ${ctx.hub} (baked into every seat; CREW_HUB=<url> overrides)`);
  console.log(`— bringing up crew for ${ctx.project} (${ctx.mux === "terminal" ? "Terminal windows" : ctx.mux}) —`);
  const noProject = noProjectLine(ctx.dir);
  if (noProject) console.log(noProject);
  // #7760: build once in the first seat's worktree before any seat gets a contract.
  const skipped = [], unresolved = [];
  const occupied = await namesInUse(options, mustKnowElsewhere);
  const claimed = [];
  try {
    for (const spec of options.specs) {
      const resolved = resolveSpec(ctx, spec, options.task, options.difficulty, skipped);
      if (!resolved) { unresolved.push(spec); continue; }
      const target = options.persona || resolved.agent;
      if (!occupied.includes(target) && seatProcesses(ctx, ctx.project, target).length) occupied.push(target);
      const revive = parkedSeat(join(ctx.home, ".agent-bus"), ctx.project, options.persona);
      const available = revive ? occupied.filter(name => name !== options.persona) : occupied;
      const seat = await claimPersona({ hub: ctx.hub, dir: join(ctx.home, ".agent-bus"), project: ctx.project, invite: options.invites?.seats[claimed.length], ...resolved, name: options.persona, occupied: available, dry: ctx.dry });
      occupied.push(seat.persona);
      claimed.push({ ...resolved, ...seat, revive });
    }
  } catch (error) {
    for (const seat of claimed) releasePersona({ dir: join(ctx.home, ".agent-bus"), project: ctx.project, dry: ctx.dry }, seat.persona);
    throw error;
  }
  options.specs = claimed;
  resultSeat = options.specs.map(seat => seat.persona).join(",");
  if (!ctx.dry && options.specs.length) await preflightFirstSeat(ctx, options.specs[0].persona);
  const started = epochMs();
  notStarted = unresolved;
  mayHaveStarted ||= !ctx.dry && options.specs.length > 0;
  spawnCrew(options, skipped);
  if (ctx.dry) {
    console.log("— dry run: no bus verify —");
    return reportSkipped(skipped);
  }
  console.log("— verifying on the bus (the spawn is not the truth; the bus is) —");
  let failed = failedAgents(verifyCrew(ctx, options.specs.map(seat => seat.persona), started));
  if (failed.length) {
    const retry = options.specs.filter(seat => failed.includes(seat.persona));
    console.log(`— retrying failed spawns: ${retry.join(" ")} —`);
    options.specs = retry;
    spawnCrew(options, skipped);
    failed = failedAgents(verifyCrew(ctx, failed, epochMs()));
  }
  if (failed.length) {
    console.log(`\n✗✗ CREW INCOMPLETE — these agents are NOT on the bus: ${failed.join(",")}`);
    console.log(`   Do NOT assign them work. Investigate their panes/windows or run: crew.mjs up ${failed.join(" ")}`);
    return 1;
  }
  console.log("— crew verified on the bus. Send contracts with relay_send; runners keep agents alive for free. Teardown (this project only): trantor down —");
  notStarted = unresolved;
  return reportSkipped(skipped);
}

const thisMachine = () => machineLabel(readConfig()) || hostId();

async function startThere(machine, args, fallback = false) {
  const before = mayHaveStarted;
  mayHaveStarted = true;
  try { return await upElsewhere(ctx, machine, args, { fallback }); }
  catch (error) {
    if (error.nothingStarted) mayHaveStarted = before;
    throw error;
  }
}

async function startOnDefault(options, machine) {
  const specs = resolveAgentLaunchSpecs(options.specs, readConfig()).specs;
  if (!specs.length) return { code: await runUp(options) };
  const placed = await upThereOrHere({
    machine, specs,
    there: group => startThere(machine, upArgs({ ...options, specs: group }), true),
    here: async group => {
      const ok = await runUp({ ...options, specs: group }, { mustKnowElsewhere: true }) === 0;
      return { ok, seats: ok ? seatsOn(resultSeat, thisMachine()) : [] };
    },
  });
  return { code: placed.ok ? 0 : 1, result: { ...jsonResult(placed.ok ? 0 : 1), ...placed } };
}

function explainPlace(place, config, asked) {
  if (place.machine) console.log(`[crew] dry run: a live start would go to ${place.machine} (${place.why}); this prints the launch on this machine`);
  else if (place.meant) console.error(`[crew] starting here: ${place.why}`);
  else if (!asked && !overSsh && Object.keys(config.machines ?? {}).length) console.log(`[crew] starting here: ${place.why}`);
}

async function up(args) {
  const asked = takeMachine(args);
  const options = parseUpArgs(asked.args);
  if (ctx.projectNote) console.error(ctx.projectNote);
  if (options.dry) ctx.dry = true;
  if (options.job) {
    // A canned first turn out of a closed list, never free text: the runner starts with it
    // (CREW_KICKOFF) instead of awaiting a contract — the only way a non-orchestrator may give
    // a seat its job in a project with a lease.
    if (!Object.hasOwn(JOBS, options.job)) throw new Error(`trantor up: --job names one of: ${Object.keys(JOBS).join(", ")} — never free text\n${UP_USAGE}`);
    if (options.awaitContract) throw new Error(`trantor up: --job replaces --await-contract\n${UP_USAGE}`);
    if (options.specs.length !== 1) throw new Error(`trantor up: --job requires exactly one agent\n${UP_USAGE}`);
    ctx.jobText = JOBS[options.job](ctx.project);
  }
  if (options.awaitContract) ctx.awaitContract = true;
  if (options.enrollStdin || options.enrollAccount) {
    if (!overSsh || !enrollByCaller() || options.dry) throw new Error("Caller enrollment is only accepted by the registered remote account.");
    if (options.enrollStdin) options.invites = await readCallerInvites({ hub: ctx.hub, project: ctx.project, machine: ctx.env.TRANTOR_EXPECT_MACHINE });
    try { await projectSigner(ctx.hub, ctx.project, { invite: options.invites?.account }); }
    catch (error) {
      if (options.enrollAccount && !options.enrollStdin && error.message.includes(CALLER_REQUIRED)) {
        return { code: 0, result: { ok: false, needsInvite: true, reason: CALLER_REQUIRED } };
      }
      throw error;
    }
    if (options.enrollAccount) return { code: 0, result: { ok: true, action: "enroll-account" } };
  }
  if (!guardCrossProjectUp(ctx)) return { code: 1 };
  if (asked.machine) {
    const result = await startThere(asked.machine, asked.args);
    if (!result.ok) return { code: 1, result };
    return { code: 0, result: { ...result, seats: seatsOn(result.seat, asked.machine) } };
  }
  const config = busConfig(ctx);
  const place = seatPlacement({ asked: asked.local ? "here" : "", env: ctx.env, project: ctx.project, config, seatHere: seatLivingHere(ctx, options) });
  if (place.machine && !ctx.dry) return startOnDefault(options, place.machine);
  explainPlace(place, config, asked.local);
  const code = await runUp(options);
  if (code || ctx.dry) return { code };
  const placed = { seats: seatsOn(resultSeat, thisMachine()), why: place.why };
  if (place.meant) placed.fallbackReason = place.why;
  return { code, result: jsonResult(code, placed) };
}

function spawnReplacement(context, seat) {
  const resolve = () => seat;
  const specs = [seat.agent];
  const noPrune = () => {};
  if (context.mux === "herdr") spawnHerdr(context, specs, resolve, noPrune);
  else if (context.mux === "cmux") spawnCmux(context, specs, resolve, noPrune);
  else if (context.mux === "tmux") spawnTmux(context, specs, resolve);
  else spawnTerminal(context, specs, resolve);
}

async function swap(args) {
  const options = swapOptions(args);
  resultSeat = options.from;
  if (resolveAgentLaunchSpecs([options.replacement], readConfig()).disabled.length) throw new Error(`replacement ${options.agent} is disabled in agent settings`);
  if (!guardCrossProjectUp(ctx)) throw new Error("cross-project swap refused");
  if (ctx.dry) throw new Error("swap requires a live bus; dry-run cannot verify a handoff");
  if (options.keepParked) return continueParkedSeat(ctx, options);
  // #14850: the replacement goes where the old seat runs. Not here: swap it on its own machine.
  const here = readRows(ctx).some(row => row.project === ctx.project && row.persona === options.from)
    || seatProcesses(ctx, ctx.project, options.from).length > 0;
  if (options.local || ctx.env[SWAP_HERE_ENV] === "1") {
    const dir = seatDirHere(ctx, options.from);
    if (!here && !dir) throw new Error(`${options.from} is not running on this machine; old seat unchanged`);
    if (dir) ctx.dir = dir;
  } else if (!here) {
    const remote = await swapElsewhere(ctx, options);
    if (remote) return remote;
  }
  const session = await swapSigner(ctx);
  return performSwap(ctx, options, swapRuntime(ctx, adapters, spawnReplacement, { session }));
}

let code = 0;
let result;
try {
  if (command === "down") code = await down(ctx, rawArgs, adapters);
  else if (command === "prune") { prune(ctx, adapters); console.log(`— pruned dead crew rows (${ctx.statePath}) —`); }
  else if (command === "open") code = await openOrchestrator(ctx, rawArgs);
  else if (command === "restore") code = await restoreOrchestrators(ctx, rawArgs);
  else if (command === "swap") { result = await swap(rawArgs); code = result.ok ? 0 : 1; }
  else if (command === "up") ({ code, result } = await up(rawArgs));
  else { usage(); code = 1; }
} catch (error) {
  code = 1;
  const extra = { reason: redactKeys(error.message) };
  if (Array.isArray(error.alternatives) && error.alternatives.length) extra.alternatives = error.alternatives;
  result = jsonResult(code, extra);
}
if (!result) result = jsonResult(code);
if (!result.ok && !result.reason) result.reason = diagnostics.at(-1) || `${command} failed; see stderr`;
if (result.reason) result.reason = redactKeys(result.reason);
if (jsonMode) {
  if (!result.ok && result.reason) console.error(result.reason);
  output(JSON.stringify(result));
} else if (result.reason) console.error(result.reason);
else if (command === "swap") console.log(`— swapped ${result.seat} → ${result.to}; moved contracts: ${result.moved.join(", ") || "none"} —`);
process.exit(code);

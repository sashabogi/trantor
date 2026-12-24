#!/usr/bin/env node
import { checkAgentCliLaunch } from "../lib/agent-cli-compatibility.mjs";
import { normalizeUpSeat, parkedSeat } from "../lib/seat-revival.mjs";
import { releaseDeadSeat } from "../lib/seat-retirement.mjs";
import { seatProcesses, signalProcesses } from "./crew/processes.mjs";
import { allocatePersona } from "../lib/persona.mjs";
import { join } from "node:path";
import { call, createContext, commandExists } from "./crew/core.mjs";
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
import { resolveAgentLaunchSpecs, seatCliProblem } from "../lib/agent-preferences.mjs";
import { machineSelf } from "../lib/machines.mjs";
import { takeMachine, upElsewhere, remoteOccupied } from "./crew/remote-up.mjs";
import { readConfig, checkoutFor } from "../lib/project.mjs";
import { formatAlternativeHint, localProviderIssue, remoteAlternatives } from "../lib/capacity-inventory.mjs";
import { fetchHubCapacity, fetchKimiSignedInMachines, kimiMachinesFromCapacity, kimiSignedOutMessage, localMachineIds, readKimiAuth } from "../lib/kimi-auth.mjs";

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
const jsonResult = (code, extra = {}) => ({ ok: code === 0, action: command, seat: resultSeat, moved: [], ...extra });
let resultSeat = rawArgs.filter(a => !a.startsWith("--")).join(",");
let ctx;
try {
  ctx = createContext(command);
  if (command === "up" && ctx.env.TRANTOR_UP_HERE === "1") {
    if (machineSelf().machine !== ctx.env.TRANTOR_EXPECT_MACHINE) throw new Error("SSH reached a different machine; no seat was started.");
    const dir = checkoutFor(ctx.project, ctx.env);
    if (!dir) throw new Error(`No checkout for ${ctx.project} on this machine. Clone it into the configured projects folder first.`);
    ctx.dir = dir;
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

const UP_USAGE = "usage: trantor up [--task K] [--difficulty D] [--as NAME] [--machine NAME] [--json] [--dry-run] <agent…>";
const UP_VALUE_FLAGS = { "--task": ["task", "a task"], "--difficulty": ["difficulty", "a difficulty"], "--diff": ["difficulty", "a difficulty"], "--as": ["persona", "a persona name"] };

// #16314: a flag up does not know is refused here, before placement or launch — it used to become
// a seat name, fail model resolution, and launch the rest of the crew anyway.
function parseUpArgs(args) {
  const result = { task: "code", difficulty: "medium", specs: [] };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const [key, noun] = UP_VALUE_FLAGS[arg] || [];
    if (arg === "--await-contract") result.awaitContract = true;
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

async function runUp(options, verify = true) {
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
    console.error(`[crew] ✗ ${requested.disabled.join(", ")} ${requested.disabled.length === 1 ? "is" : "are"} disabled in ~/.agent-bus/config.json — enable the seat in Settings → Agents`);
    return 1;
  }
  if (!ctx.dry) {
    const agents = [...new Set(options.specs.map(spec => spec.split(":")[0]))];
    const missing = agents
      .map(agent => seatCliProblem(agent, cli => commandExists(cli, ctx.env))).filter(Boolean);
    if (missing.length) { for (const line of missing) console.error(line); return 1; }
    checkAgentCliLaunch(agents, { env: ctx.env });
    const config = readConfig();
    const localNames = localMachineIds({ config, env: ctx.env, home: ctx.home });
    const capacity = await fetchHubCapacity({ hub: ctx.hub, home: ctx.home, env: ctx.env, project: ctx.project });
    if (agents.includes("kimi")) {
      const kimi = readKimiAuth(ctx.home);
      if (!kimi.signedIn) {
        const kimiSpec = options.specs.find(spec => spec.split(":")[0] === "kimi") || "kimi";
        const machines = capacity
          ? kimiMachinesFromCapacity(capacity, { exclude: localNames })
          : await fetchKimiSignedInMachines({ home: ctx.home, env: ctx.env, project: ctx.project });
        const alternatives = remoteAlternatives(capacity, kimiSpec, { exclude: localNames });
        if (alternatives.length) console.log(formatAlternativeHint({ spec: kimiSpec, state: "signed_out", detail: "" }, alternatives));
        const err = new Error(kimiSignedOutMessage({ machines }));
        if (alternatives.length) err.alternatives = alternatives;
        throw err;
      }
      console.log(`[crew] kimi: signed in (${kimi.artifact})`);
    }
    for (const spec of options.specs) {
      const issue = await localProviderIssue(spec, { capacity, localNames, home: ctx.home, env: ctx.env });
      if (!issue) continue;
      const alternatives = remoteAlternatives(capacity, spec, { exclude: localNames });
      if (alternatives.length) {
        const err = new Error(formatAlternativeHint(issue, alternatives));
        err.alternatives = alternatives;
        throw err;
      }
      if (issue.state === "out_of_quota") {
        const detail = issue.detail ? ` (${issue.detail})` : "";
        console.error(`[crew] ${spec} is out of quota on this machine${detail}; no other machine in hub capacity has it usable`);
      }
    }
  }
  prune(ctx, adapters);
  if (options.persona && !ctx.dry) releaseDeadSeat(ctx, options.persona);
  connect();
  console.log(`[crew] hub for ${ctx.project}: ${ctx.hub} (baked into every seat; CREW_HUB=<url> overrides)`);
  console.log(`— bringing up crew for ${ctx.project} (${ctx.mux === "terminal" ? "Terminal windows" : ctx.mux}) —`);
  const noProject = noProjectLine(ctx.dir);
  if (noProject) console.log(noProject);
  // #7760: build once in the first seat's worktree before any seat gets a contract.
  const skipped = [];
  const occupied = readRows(ctx).filter(row => row.project === ctx.project).map(row => row.persona);
  if (ctx.env.TRANTOR_UP_HERE === "1") occupied.push(...await remoteOccupied({ ...ctx, requested: options.persona }));
  options.specs = options.specs.map(spec => {
    const resolved = resolveSpec(ctx, spec, options.task, options.difficulty, skipped);
    if (!resolved) return null;
    const target = options.persona || resolved.agent;
    if (!occupied.includes(target) && seatProcesses(ctx, ctx.project, target).length) occupied.push(target);
    const revive = parkedSeat(join(ctx.home, ".agent-bus"), ctx.project, options.persona);
    const available = revive ? occupied.filter(name => name !== options.persona) : occupied;
    const seat = allocatePersona({ dir: join(ctx.home, ".agent-bus"), project: ctx.project, ...resolved, name: options.persona, occupied: available, dry: ctx.dry });
    occupied.push(seat.persona);
    return { ...resolved, ...seat, revive };
  }).filter(Boolean);
  resultSeat = options.specs.map(seat => seat.persona).join(",");
  if (!ctx.dry && options.specs.length) await preflightFirstSeat(ctx, options.specs[0].persona);
  const started = epochMs();
  spawnCrew(options, skipped);
  if (ctx.dry || !verify) {
    if (ctx.dry) console.log("— dry run: no bus verify —");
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
  return reportSkipped(skipped);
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
  else if (command === "up") {
    const placement = takeMachine(rawArgs);
    const options = parseUpArgs(placement.args);
    if (options.dry) ctx.dry = true;
    if (options.awaitContract) ctx.awaitContract = true;
    if (!guardCrossProjectUp(ctx)) code = 1;
    else if (placement.machine) { result = await upElsewhere(ctx, placement.machine, placement.args); code = result.ok ? 0 : 1; }
    else code = await runUp(options);
  }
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

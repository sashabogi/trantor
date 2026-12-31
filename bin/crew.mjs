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
import { machineSelf, isLocalMachine } from "../lib/machines.mjs";
import { machineLabel } from "../lib/machine-label.mjs";
import { seatPlacement, configuredMachine } from "../lib/seat-placement.mjs";
import { keeperModeFromHealth, placeFromHub, refreshStaleBeat, reportPlacement } from "../lib/machine-placement.mjs";
import { noneLine } from "../lib/run/place.mjs";

const oneLine = text => String(text || "").replace(/\s+/g, " ").trim();
import { busConfig } from "./crew/remote-down.mjs";
import { namesElsewhere, takeMachine, upElsewhere, remoteOccupied } from "./crew/remote-up.mjs";
import { seatLivingHere, seatsOn, upArgs, upThereOrHere, startThereAskedTwice } from "./crew/placed-up.mjs";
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

// Names in use for this project, here and on the machines this one knows. {hereOnly}: names on
// other machines do not occupy a local name — the hub's identity claim decides a real clash.
async function namesInUse(options, mustKnowElsewhere, hereOnly = false) {
  const occupied = readRows(ctx).filter(row => row.project === ctx.project).map(row => row.persona);
  if (ctx.dry || hereOnly) return occupied;
  if (overSsh) return [...occupied, ...await remoteOccupied({ ...ctx, requested: options.persona })];
  try { return [...occupied, ...await namesElsewhere(ctx)]; }
  catch (error) {
    if (mustKnowElsewhere) throw error;
    console.error(`[crew] could not read the seat names on other machines (${error.message}); going on with the names known here`);
    return occupied;
  }
}

async function runUp(options, { mustKnowElsewhere = false, namesHereOnly = false } = {}) {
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
  const occupied = await namesInUse(options, mustKnowElsewhere, namesHereOnly);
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

// #19113: a hub-chosen machine: the start either happens there or nowhere — never here as a fallback.
async function startOnHubMachine(options, machine) {
  const specs = resolveAgentLaunchSpecs(options.specs, readConfig()).specs;
  if (!specs.length) return { ok: false, machine, reason: "no enabled agents in these specs" };
  return upThereOrHere({
    machine, specs, allowHere: false,
    // fallback=true: the CLI is proven before the start goes out, and the other machine is ordered
    // to refuse a signed-out agent instead of starting it (so the doubt is asked twice).
    there: group => startThereAskedTwice(machine, upArgs({ ...options, specs: group }), (m, a) => startThere(m, a, true)),
  });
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
  // #19113: the hub states the keeper mode in /health (no identity); a 300 ms question on a cold
  // cache, a five-minute memory after. #19281 finding 2: no question at all when the answer cannot
  // matter — every pin below is the set upKeeper itself treats as pinned, so the legacy path it
  // falls into is the same. A warm cache answers everything else without network.
  const seatHere = seatLivingHere(ctx, options);
  const earlyPlace = seatPlacement({ asked: asked.local ? "here" : "", env: ctx.env, project: ctx.project, config, seatHere });
  const pinnedHere = !earlyPlace.machine && !earlyPlace.meant && /names this machine|TRANTOR_UP_HERE|already belongs/.test(earlyPlace.why);
  const keeperMode = pinnedHere ? "off" : await keeperModeFromHealth({ project: ctx.project, hub: ctx.hub });
  let hubFailed = "";
  if (keeperMode === "on") {
    const kept = await upKeeper(options, asked, config, reason => { hubFailed = reason; });
    if (kept) return kept;
  }
  let result;
  try {
    result = await upLegacy(options, asked, config, hubFailed);
  } finally {
    // Advise: the old path decided and started first; only after it, one dry ask (1 s, nothing
    // held) says what the keeper would have chosen — also when the start itself went wrong. No
    // answer, no line — advice never reads as an error and never changes the start.
    if (keeperMode === "advise" && !asked.local && !overSsh && ctx.env.TRANTOR_UP_HERE !== "1") await printSeatAdvice(options, config).catch(() => {});
  }
  return result;
}

// The pre-keeper path, verbatim: the default machine, else here, with the old lines.
async function upLegacy(options, asked, config, hubFailed = "") {
  const place = seatPlacement({ asked: asked.local ? "here" : "", env: ctx.env, project: ctx.project, config, seatHere: seatLivingHere(ctx, options) });
  if (hubFailed) console.error(`[crew] the hub could not place the seat: ${hubFailed}`);
  if (place.machine && !ctx.dry) return startOnDefault(options, place.machine);
  explainPlace(place, config, asked.local);
  // A failed hub answer never lands the seat here by itself: only a person or the settings naming
  // this computer starts it here; with no machine named anywhere, nothing starts and the line says so.
  if (hubFailed && !ctx.dry && !place.machine && !/names this machine|TRANTOR_UP_HERE|already belongs/.test(place.why)) {
    console.error(`[crew] nothing was started: ${place.why} — name a machine with --machine or set seatMachine`);
    return { code: 1, result: { ...jsonResult(1), ok: false, reason: `the hub could not place the seat: ${hubFailed}; ${place.why}` } };
  }
  const code = await runUp(options);
  if (code || ctx.dry) return { code };
  const placed = { seats: seatsOn(resultSeat, thisMachine()), why: place.why };
  if (place.meant) placed.fallbackReason = place.why;
  return { code, result: jsonResult(code, placed) };
}

// Advise: one dry ask per agent, answered within 1 s in all, holding nothing — a line per agent,
// said only after the start the old rules already made. #19281 finding 4: the ask NAMES the agent,
// so a machine that cannot run that agent is never proposed for it.
async function printSeatAdvice(options, config) {
  const specs = resolveAgentLaunchSpecs(options.specs, readConfig()).specs;
  if (!specs.length) return;
  const agentOf = spec => String(spec).split(":")[0];
  const groups = [];
  for (const spec of specs) {
    const group = groups.find(one => one.agent === agentOf(spec));
    if (group) group.specs.push(spec);
    else groups.push({ agent: agentOf(spec), specs: [spec] });
  }
  const noneMachines = [];
  const planByAgent = new Map();
  await Promise.all(groups.map(async group => {
    const answer = await placeFromHub(ctx.project, { kind: "seat", agent: group.agent, count: group.specs.length,
      prefer: configuredMachine(ctx.project, config).machine, dry: true, timeoutMs: 1000 }).catch(() => null);
    if (!answer?.ok) return;
    const plan = answer.advisory ? answer.advice : answer;
    planByAgent.set(group.agent, plan);
    if (plan.none) noneMachines.push(...(plan.machines ?? []));
  }));
  if (!planByAgent.size) return;
  // The i-th seat of an agent is the i-th placement for that agent — counted, not looked up:
  // identical specs ("codex codex") are one string twice, and indexOf would find the first every
  // time, naming one machine twice where the keeper spread two (#19284 finding 4).
  const taken = new Map();
  const parts = specs.map(spec => {
    const agent = agentOf(spec);
    const plan = planByAgent.get(agent);
    const at = plan ? (taken.get(agent) ?? 0) : -1;
    taken.set(agent, at + 1);
    return `${agent} on ${plan?.placements?.[at]?.machine ?? "no machine"}`;
  });
  console.error(`[crew] the keeper would have chosen ${parts.join(", ")}${noneMachines.length ? ` (${noneLine(noneMachines)})` : ""} — nothing was held`);
}

// #19113 (mode "on" only): no machine named — the keeper chooses; the configured seatMachine is a
// preference, and another machine refusing never starts the seat here silently. Pins (over ssh,
// TRANTOR_UP_HERE=1, a seat already living here) start where they are, before the hub is asked.
// Returns the outcome, or null when the keeper did not decide and the usual path below must run.
async function upKeeper(options, asked, config, onHubFailed) {
  const livingHere = seatLivingHere(ctx, options);
  const pinned = asked.local || overSsh || livingHere || ctx.env.TRANTOR_UP_HERE === "1";
  // #19274 L: a dry run says what the keeper would do, not "starting here". The ask carries
  // {dry:true}, so it holds no slot; when the hub cannot answer, the usual dry-run line stands.
  if (ctx.dry) {
    if (pinned) return null;
    const specs = resolveAgentLaunchSpecs(options.specs, readConfig()).specs;
    const agent = String(specs[0] || "").split(":")[0];
    if (specs.length && agent) {
      const answer = await placeFromHub(ctx.project, { kind: "seat", agent, count: specs.length, prefer: configuredMachine(ctx.project, config).machine, dry: true })
        .catch(() => null);
      const planned = answer?.advisory ? answer.advice.placements : answer?.ok ? answer.placements : null;
      if (planned?.length) {
        console.error(`[crew] dry run: the keeper would start ${specs.map((spec, i) => `${String(spec).split(":")[0]} on ${planned[i]?.machine ?? "no machine"}`).join(", ")}; nothing starts`);
        return { code: 0, result: { ...jsonResult(0), dryRun: true,
          seats: specs.map((spec, i) => ({ seat: String(spec).split(":")[0], machine: planned[i]?.machine ?? "" })) } };
      }
    }
    return null;
  }
  if (pinned) return null;
  const prefer = configuredMachine(ctx.project, config).machine;
  // The keeper only knows machines that beat: a configured default it reads as "away" is probed
  // over SSH first (the old rules), the fresh sample posted as a beat — said with its reason.
  const refreshed = await refreshStaleBeat(ctx.project, prefer).catch(() => ({ state: "unknown" }));
  if (refreshed.state === "probed") console.error(`[crew] ${prefer} had no fresh heartbeat — probed over SSH: ${refreshed.now}; the keeper judges it on the fresh beat`);
  else if (refreshed.state === "away" && refreshed.now) console.error(`[crew] ${prefer} has no fresh heartbeat — probed over SSH: ${refreshed.now}`);
  // One placement per seat: spec i starts on placements[i].machine. A machine that refuses its
  // seat never sees the rest (no twin of a seat that already runs), and the keeper is asked
  // again for exactly the seats still waiting.
  let remaining = resolveAgentLaunchSpecs(options.specs, readConfig()).specs;
  const started = [];
  const tried = [];
  let answer = null;
  let hubAnswered = false;
  const agentOf = spec => String(spec).split(":")[0];
  while (remaining.length) {
    const agent = agentOf(remaining[0]);
    // D of #19274: each agent is judged on its own — a machine that refuses claude still takes
    // codex, and a refusal counts against the machine only for the agent it refused.
    const group = remaining.filter(spec => agentOf(spec) === agent);
    const rest = remaining.filter(spec => agentOf(spec) !== agent);
    answer = await placeFromHub(ctx.project, { kind: "seat", agent, count: group.length, prefer, exclude: tried.filter(row => row.agent === agent).map(row => row.machine) });
    if (!answer.ok) {
      if (answer.failed) onHubFailed(answer.reason);   // the usual path below says it — a failed answer never starts a seat here by itself
      return null;   // hub away (an older hub or no answer): the usual path below.
    }
    // An advisory answer to an on-mode ask (the mode flipped mid-flight): the usual path decides.
    if (answer.advisory) return null;
    hubAnswered = true;
    const placements = answer.placements ?? [];
    const nextGroup = [];
    const localRuns = [];
    let offered = 0;
    for (let i = 0; i < group.length; i += 1) {
      const spec = group[i];
      const p = placements[i];
      if (!p) { nextGroup.push(spec); continue; }
      if (tried.some(row => row.machine === p.machine && row.agent === agent)) { nextGroup.push(spec); continue; }
      offered += 1;
      if (isLocalMachine(p.machine, config)) {
        console.log(`[crew] the hub chose this machine (${p.machine})`);
        localRuns.push({ spec, reservation: p.reservation });
        continue;
      }
      const result = await startOnHubMachine({ ...options, specs: [spec] }, p.machine)
        .catch(error => ({ ok: false, reason: error.message, nothingStarted: error.nothingStarted === true }));
      if (result.ok) {
        started.push(...seatsOn(result.seat, p.machine));
        await reportPlacement(ctx.project, p.reservation?.id).catch(() => {});
        continue;
      }
      // A seat may have started there: stop everything — never a next machine, never here.
      // The seats not yet tried keep no slot: their reservations go back at once (#19274 K).
      if (result.uncertain) {
        await Promise.all(placements.slice(i + 1).map(rest => reportPlacement(ctx.project, rest.reservation?.id, { failed: true, reason: "the start broke off" }))).catch(() => {});
        return { code: 1, result: { ...jsonResult(1), ok: false, seat: started.map(row => row.seat).join(","), reason: `${p.machine}: ${result.reason || "the start gave no answer; a seat may be running there"}` } };
      }
      if (result.nothingStarted !== true && !Array.isArray(result.refused)) {
        await Promise.all(placements.slice(i + 1).map(rest => reportPlacement(ctx.project, rest.reservation?.id, { failed: true, reason: "the start broke off" }))).catch(() => {});
        return { code: 1, result: { ...jsonResult(1), ok: false, seat: started.map(row => row.seat).join(","), reason: `${p.machine}: ${result.reason || "the start gave no answer; a seat may be running there"}` } };
      }
      // A partial start (a seat already runs there) never continues on another machine: the
      // rest would twin it. The untried seats' reservations go back at once (#19274 K).
      if (Array.isArray(result.seats) && result.seats.length) {
        await reportPlacement(ctx.project, p.reservation?.id).catch(() => {});
        await Promise.all(placements.slice(i + 1).map(rest => reportPlacement(ctx.project, rest.reservation?.id, { failed: true, reason: "the start broke off" }))).catch(() => {});
        const all = [...started, ...result.seats];
        return { code: 1, result: { ...jsonResult(1), ok: false, seat: all.map(row => row.seat).join(","), reason: `${p.machine}: started ${result.seats.map(row => row.seat).join(", ")}, but the start broke off; nothing else was started anywhere` } };
      }
      tried.push({ machine: p.machine, agent, reason: oneLine(result.reason) || "it gave no reason" });
      await reportPlacement(ctx.project, p.reservation?.id, { failed: true, reason: tried.at(-1).reason }).catch(() => {});
      nextGroup.push(spec);
    }
    if (localRuns.length) {
      let code = 0;
      try { code = await runUp({ ...options, specs: localRuns.map(one => one.spec) }, { namesHereOnly: true }); }
      catch (error) {
        const report = mayHaveStarted ? {} : { failed: true, reason: error.message };
        await Promise.all(localRuns.map(one => reportPlacement(ctx.project, one.reservation?.id, report))).catch(() => {});
        throw error;
      }
      if (code === 0) {
        started.push(...seatsOn(resultSeat, thisMachine()));
        await Promise.all(localRuns.map(one => reportPlacement(ctx.project, one.reservation?.id))).catch(() => {});
      } else {
        const report = mayHaveStarted ? {} : { failed: true, reason: "the start here did not finish" };
        await Promise.all(localRuns.map(one => reportPlacement(ctx.project, one.reservation?.id, report))).catch(() => {});
        return { code, result: { ...jsonResult(code), seats: started } };
      }
    }
    if (!offered) {
      if (rest.length) { remaining = [...rest, ...nextGroup]; continue; }   // judge the next agent on its own
      remaining = nextGroup;
      break;   // the keeper has nothing more to offer
    }
    remaining = [...nextGroup, ...rest];
  }
  if (hubAnswered) {
    if (!remaining.length) return { code: 0, result: { ...jsonResult(0), seats: started } };
    // The keeper knows nothing (a hub restart before any beat landed): every machine reads
    // "away", so its "no" is ignorance, not refusal — today's rules decide, said in one line.
    // A machine with a fresh beat that says full or refused is a real no: it stands.
    const listed = answer?.machines ?? [];
    if (!started.length && !listed.some(m => m.state !== "away")) {
      console.error(`[crew] no fresh heartbeat for any machine — the keeper knows nothing yet; using the usual rules`);
    } else {
      const line = tried.length ? tried.map(row => `${row.machine}: ${row.reason}`).join("; ") : noneLine(answer?.machines ?? []);
      const missed = remaining.map(spec => String(spec).split(":")[0]);
      const reason = started.length
        ? `started ${started.map(row => row.seat).join(", ")}; not started: ${missed.join(", ")} (${line})`
        : `no machine could take it — nothing started (${line})`;
      console.error(`[crew] ${reason}`);
      return { code: 1, result: { ...jsonResult(1), ok: false, seat: started.map(row => row.seat).join(","), reason } };
    }
  }
  // Hub away or know-nothing (said above): the usual path decides.
  return null;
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

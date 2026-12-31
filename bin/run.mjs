// trantor run: one heavy job on the default machine, or here when that cannot take it (#18253).
import { existsSync, realpathSync } from "node:fs";
import { constants } from "node:os";
import { join, relative } from "node:path";
import { machineSelf, readMachinesConfig } from "../lib/machines.mjs";
import { gitRoot, resolveProject } from "../lib/project.mjs";
import { runOnMachine, runOnThisMachine } from "../lib/run/caller.mjs";
import { diskFullRefusal } from "../lib/disk.mjs";
import { checkoutKey, projectFiles, resultPath, settle } from "../lib/run/files.mjs";
import { parseRunArgs } from "../lib/run/options.mjs";
import { placeRun, placeRunHubFirst, RESERVATION_RENEW_MS } from "../lib/run/place.mjs";
import { noneLine } from "../lib/run/place.mjs";
import { KEEPER_COPY_KEEP_MS } from "../lib/run/folder.mjs";
import { configuredMachine } from "../lib/seat-placement.mjs";
import { keeperModeFromHealth, placeFromHub, reportPlacement } from "../lib/machine-placement.mjs";

const say = text => console.error(`trantor run: ${text}`);

// One signal asks for a clean end, a second one leaves at once.
function endOnSignal() {
  const end = new AbortController();
  const caught = { code: 0 };
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => {
    if (end.signal.aborted) process.exit(caught.code);
    caught.code = 128 + constants.signals[name];
    end.abort();
  });
  // Nobody reads the output any more, as after `| head`.
  process.stdout.on("error", () => { caught.code ||= 128 + constants.signals.SIGPIPE; end.abort(); });
  return { signal: end.signal, caught };
}

async function runThere({ options, target, project, root, cwd, get, jobExtra = {} }, channel) {
  const listing = projectFiles(root);
  await settle(listing.newest);
  say(`running on ${target.name}`);
  const job = { command: options.command, cwd: relative(root, cwd), env: options.env, limitMs: options.limitMs, ...jobExtra };
  return runOnMachine({ target, project, key: checkoutKey(project, root), root, listing, job, get }, channel);
}

function explain(result, options, where) {
  if (result.timedOut) say(`stopped after ${options.limit}, the time limit. --timeout sets a longer one`);
  if (result.stopped) say(result.unsure ? `${where} did not confirm that the job has ended` : `stopped, nothing is left running on ${where}`);
  if (result.lost) say(`no answer from ${where} any more. The job ends there and its result is unknown`);
  if (result.error) say(result.error);
  if (result.getError) say(result.getError);
  if (result.missing.length) say(`--get found nothing at ${result.missing.join(", ")}`);
}

function exitCode(result, caught) {
  if (result.stopped) return caught.code || result.exit;
  return result.exit === 0 && (result.missing.length || result.getError) ? 1 : result.exit;
}

export async function start({ options, root, cwd, get, project, config }, channel, dep = {}) {
  // #19113: the hub states the keeper mode in /health (no identity); a 300 ms question on a cold
  // cache, a five-minute memory after, unknown or off running the path of 0.18.304 unchanged (the
  // parity harness on the card proves it). #19281 finding 2: no question when the answer cannot
  // matter — a named machine or no git project. TRANTOR_UP_HERE asks: on keeps a pinned run here, off sends it to the default machine, as 0.18.304.
  const mode = (!options.machine && root)
    ? await keeperModeFromHealth({ project, hub: dep.hub })
    : "off";
  // --wait is the keeper's flag: a hub that is not choosing (off, missing, unreadable, slow,
  // advise) never knew it, and the CLI of 0.18.304 says "unknown flag" and exits 2 — off keeps
  // those words (the allbusy row of the #19280 side-by-side table).
  if (mode !== "on" && options.waitGiven) {
    const error = new Error("unknown flag '--wait'");
    error.usage = true;
    throw error;
  }
  if (mode === "on") {
    // Machines the keeper offered that died mid-flight (a copy that failed after the look): their
    // slot is given back and the keeper names the next one, never this machine by the back door.
    const died = [];
    for (let guard = 0; guard < 20; guard += 1) {
      const one = await startPlaced({ options, root, cwd, get, project, config }, channel, dep, died);
      if (one.retry) continue;
      return one.result;
    }
    return { exit: 1, where: "nowhere", error: "no machine could start the job" };
  }
  let result;
  try {
    result = await startLegacy({ options, root, cwd, get, project, config }, channel, dep);
  } finally {
    // Advise: the old path decided and started first; only after it, one dry ask (1 s, nothing
    // held) says what the keeper would have chosen — also when the start itself went wrong. No
    // answer, no line — advice never reads as an error and never changes the start.
    if (mode === "advise" && root && !options.machine && process.env.TRANTOR_UP_HERE !== "1") {
      const line = await runAdviceLine({ project, config, dep }).catch(() => "");
      if (line) say(line);
    }
  }
  return result;
}

// The path of 0.18.304, verbatim: the named machine, else the default machine, else this one.
async function startLegacy({ options, root, cwd, get, project, config }, channel, dep) {
  const place = root ? placeRun({ asked: options.machine, project, config, run: dep.run })
    : { here: true, why: options.machine ? "" : "this folder is not a git project" };
  // #18948: under 5% free a run refuses — but only on the machine it would actually run on.
  // A job placed elsewhere answers for its own disk in placeRun (freeDisk); refusing here
  // would block remote runs from a full local disk.
  if (!place.target) {
    const refusal = diskFullRefusal(dep);
    if (refusal) return { exit: 1, error: refusal, where: "this machine" };
  }
  let why = place.why;
  if (place.target) {
    try { return { machine: place.target.label, where: place.target.name, ...await runThere({ options, target: place.target, project, root, cwd, get }, channel) }; }
    catch (error) {
      if (channel.signal.aborted) return { machine: place.target.label, where: place.target.name, exit: 130, stopped: true };
      if (options.machine || !error.nothingRan) throw error;
      why = `${place.target.name} cannot be used: ${error.message}`;
    }
  }
  if (why) say(`running on this machine: ${why}`);
  const result = await runOnThisMachine({ ...options, cwd }, channel);
  return { machine: machineSelf(config).machine, where: "this machine", fallbackReason: why || undefined, ...result,
    found: result.stopped ? [] : get.filter(path => existsSync(join(root || cwd, path))) };
}

// Advise: one dry ask, answered within 1 s, holding nothing. The line says what the keeper would
// have chosen; the start it follows already happened on the old rules.
async function runAdviceLine({ project, config, dep }) {
  const answer = await placeFromHub(project, { kind: "run", count: 1, prefer: configuredMachine(project, config).machine, dry: true, timeoutMs: 1000,
    post: dep.post, hub: dep.hub, session: dep.session }).catch(() => null);
  if (!answer?.ok) return "";
  const plan = answer.advisory ? answer.advice : answer;
  const chosen = plan.placements?.[0];
  return chosen
    ? `the keeper would have chosen ${chosen.machine}${chosen.reason ? ` (${chosen.reason})` : ""} — nothing was held`
    : `the keeper would have chosen nobody (${noneLine(plan.machines ?? [])}) — nothing was held`;
}

async function startPlaced({ options, root, cwd, get, project, config }, channel, dep, died) {
  const place = root ? await placeRunHubFirst({ asked: options.machine, project, config, run: dep.run, waitMs: options.waitMs, say,
    place: dep.place, pause: dep.pause, now: dep.now, exclude: died })
    : { here: true, why: options.machine ? "" : "this folder is not a git project" };
  // #19113: a full local machine refuses heavy jobs, even when the hub could not be asked.
  if (place.localFull) return { result: { exit: 1, error: `this machine cannot take the job: ${place.localFull}`, where: "this machine" } };
  // The keeper said no machine is free and the wait is over: the one line went out already. A hub
  // failure is different: its reason leads, and with no machine named nothing starts by itself.
  if (place.none) {
    const what = place.hubFailed ? `the hub could not place the job: ${place.hubFailed}` : "no machine became free in time; nothing was started";
    const tail = place.noMachineNamed
      ? " — no machine is named; name one with --machine or set seatMachine"
      : place.why ? ` — ${place.why}` : "";
    return { result: { exit: 1, error: `${what}${tail}`, where: "nowhere" } };
  }
  // #18948: under 5% free a run refuses — but only on the machine it would actually run on.
  // A job placed elsewhere answers for its own disk in placeRunHubFirst (usable); refusing here
  // would block remote runs from a full local disk.
  if (!place.target && !place.hubHere) {
    const refusal = diskFullRefusal(dep);
    if (refusal) return { result: { exit: 1, error: refusal, where: "this machine" } };
  }
  let why = place.why;
  const reportIn = (failed = "") => reportPlacement(project, place.reservation?.id, failed ? { failed: true, reason: failed } : {}, { post: dep.post }).catch(() => {});
  // #19274 J: a run longer than the reservation TTL renews its slot while the job lives.
  const renew = place.reservation?.id && RESERVATION_RENEW_MS > 0
    ? setInterval(() => reportPlacement(project, place.reservation.id, { renew: true }, { post: dep.post }).catch(() => {}), RESERVATION_RENEW_MS)
    : null;
  renew?.unref?.();
  try {
    if (place.target) {
      try {
        const outcome = { machine: place.target.label, where: place.target.name, ...await runThere({ options, target: place.target, project, root, cwd, get, jobExtra: { copyKeepMs: KEEPER_COPY_KEEP_MS } }, channel) };
        await reportIn();
        return { result: outcome };
      }
      catch (error) {
        if (channel.signal.aborted) { await reportIn("stopped before the job answered"); return { result: { machine: place.target.label, where: place.target.name, exit: 130, stopped: true } }; }
        if (options.machine || !error.nothingRan) { await reportIn(error.message); throw error; }
        // #19113: a hub-chosen machine failing never lands the job here by the back door.
        if (place.hub) {
          // The machine took nothing: the slot goes back at once and the keeper names the next one.
          await reportIn(error.message);
          say(`${place.target.name} could not take the job (${error.message}); asking the keeper for the next machine`);
          died.push(place.target.label);
          return { retry: true };
        }
        why = `${place.target.name} cannot be used: ${error.message}`;
      }
    }
    if (why) say(`running on this machine: ${why}`);
    const result = await runOnThisMachine({ ...options, cwd }, channel);
    await reportIn();
    return { result: { machine: machineSelf(config).machine, where: "this machine", fallbackReason: why || undefined, ...result,
      found: result.stopped ? [] : get.filter(path => existsSync(join(root || cwd, path))) } };
  } finally { if (renew) clearInterval(renew); }
}

export async function main(argv) {
  const cwd = realpathSync(process.cwd()), top = gitRoot(cwd), root = top && realpathSync(top);
  let options, get;
  try {
    options = parseRunArgs(argv);
    if (options.machine && !root && options.machine !== "here") throw new Error("another machine gets the files git lists, and this folder is not a git project");
    get = options.get.map(path => resultPath(root || cwd, cwd, path));
  } catch (error) {
    say(error.message);
    process.exitCode = 2;
    return;
  }
  const began = Date.now(), { signal, caught } = endOnSignal();
  const channel = { signal, say, out: options.json ? process.stderr : process.stdout };
  let result;
  try { result = await start({ options, root, cwd, get, project: resolveProject(cwd), config: readMachinesConfig() }, channel); }
  catch (error) {
    if (error.usage) { say(error.message); process.exitCode = 2; return; }
    result = { exit: 1, error: error.message, where: options.machine };
  }
  result.missing = result.found ? get.filter(path => !result.found.includes(path)) : [];
  explain(result, options, result.where);
  process.exitCode = exitCode(result, caught);
  if (options.json) {
    const { machine, fallbackReason, timedOut = false, stopped = false, lost = false, error, getError, found = [], missing } = result;
    console.log(JSON.stringify({ ok: process.exitCode === 0, exitCode: process.exitCode, machine, fallbackReason, timedOut, stopped, lost,
      error: error ?? getError, got: found, missing, durationMs: Date.now() - began }));
  }
}

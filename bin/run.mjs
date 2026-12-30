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
import { placeRun } from "../lib/run/place.mjs";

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

async function runThere({ options, target, project, root, cwd, get }, channel) {
  const listing = projectFiles(root);
  await settle(listing.newest);
  say(`running on ${target.name}`);
  const job = { command: options.command, cwd: relative(root, cwd), env: options.env, limitMs: options.limitMs };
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
  catch (error) { result = { exit: 1, error: error.message, where: options.machine }; }
  result.missing = result.found ? get.filter(path => !result.found.includes(path)) : [];
  explain(result, options, result.where);
  process.exitCode = exitCode(result, caught);
  if (options.json) {
    const { machine, fallbackReason, timedOut = false, stopped = false, lost = false, error, getError, found = [], missing } = result;
    console.log(JSON.stringify({ ok: process.exitCode === 0, exitCode: process.exitCode, machine, fallbackReason, timedOut, stopped, lost,
      error: error ?? getError, got: found, missing, durationMs: Date.now() - began }));
  }
}

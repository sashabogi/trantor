// #18253: one job of `trantor run`: one heavy-gate slot, low priority, one time limit, and an end that
// takes everything it started with it.
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";
import { heldSlotEnv, holdHeavySlot } from "../heavy-gate.mjs";
import { markedEnv, stopTree } from "../process-tree.mjs";

export const STOPPED = 130;
export const TIMED_OUT = 124;
const LAST_WORDS_MS = 2000;

const watcher = fileURLToPath(new URL("./watch.mjs", import.meta.url));
// Without the job's mark, so ending the job does not end its watcher.
function watchOver(mark) {
  const guard = spawn(process.execPath, [watcher, mark], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
  guard.on("error", () => { /* The runner still ends the job itself. */ });
  guard.unref();
  return guard;
}

async function runCommand(command, { cwd, env, stdio, signal }) {
  const { mark, env: marked } = markedEnv(env), guard = watchOver(mark);
  const child = spawn("nice", ["-n", "10", ...command], { cwd, env: marked, detached: true, stdio });
  const exit = new Promise(done => {
    child.once("error", error => done({ code: 127, error: error.message }));
    child.once("exit", (code, name) => done({ code: code ?? 128 + constants.signals[name] }));
  });
  const cut = new Promise(done => {
    if (signal.aborted) done({ cut: true });
    signal.addEventListener("abort", () => done({ cut: true }), { once: true });
  });
  const ended = await Promise.race([exit, cut]);
  await stopTree({ group: child.pid, mark });
  guard.kill("SIGKILL");
  if (ended.cut) await Promise.race([exit, new Promise(done => setTimeout(done, LAST_WORDS_MS))]);
  return ended;
}

/** work gets a function that runs one command and gives { code }, or { cut } once the job has to end.
 *  The job is over with the last result work returns. */
export async function runJob({ env, limitMs, signal, say }, work) {
  const free = await holdHeavySlot({ env, signal,
    onWait: count => say(`waiting for a free slot, ${count} heavy ${count === 1 ? "job is" : "jobs are"} running`) });
  if (!free) return { exit: STOPPED, stopped: true };
  const end = new AbortController(), stop = () => end.abort();
  if (signal.aborted) stop();
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, limitMs);
  try {
    const result = await work((command, options) =>
      runCommand(command, { ...options, env: heldSlotEnv(options.env ?? env), signal: end.signal }));
    if (!result.cut) return { exit: result.code, error: result.error };
    return signal.aborted ? { exit: STOPPED, stopped: true } : { exit: TIMED_OUT, timedOut: true };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    free();
  }
}

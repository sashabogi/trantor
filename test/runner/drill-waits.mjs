// What a drill with a real runner waits for (#17931).
import { eventually, ended } from "../lib/waits.mjs";

const gone = runner => runner.exitCode !== null || runner.signalCode !== null;

/// Like `eventually`, but throws as soon as the runner has ended without the answer. `detail` adds to that error.
export async function whileRunning(runner, check, what, detail = () => "") {
  const over = {};
  const answer = await eventually(async () => {
    const last = gone(runner);
    try { const found = await check(); if (found) return found; }
    catch (error) { if (!last) throw error; }
    return last && over;
  }, what);
  if (answer === over) throw new Error(`the runner ended (exit ${runner.exitCode}, signal ${runner.signalCode}) while the test waited for ${what}\n${detail()}`);
  return answer;
}

/// Waits for `count` more bus polls. A runner polls only when it has nothing to do, and the mock hub holds each poll,
/// so a turn it still wanted to start would come before the last of them: the proof for "no further turn".
export async function morePolls(runner, polls, count, detail) {
  const from = polls();
  await whileRunning(runner, () => polls() >= from + count, `${count} more polls`, detail);
}

/// Kills the runner and waits until it has ended, so nothing writes to the files the test reads next.
export async function stopRunner(runner) {
  if (!gone(runner)) runner.kill("SIGKILL");
  await ended(runner);
}

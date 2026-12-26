// #18303: `trantor machine test` — start one fresh seat on a machine with a canned job, read the
// commit back over the machine's saved SSH route, and stop the seat. Pure logic over injected
// `io`. The seat name is whatever `trantor up` claims; the worktree is found on the machine with
// `git worktree list --porcelain`; the job travels with the start (`--job`), never over the bus.

import { shellQuote } from "../../bin/crew/core.mjs";

// Same transformation lib/seat-worktree.mjs applies, kept local so this module stays light.
const safeSegment = value => String(value).replace(/\.{2,}/g, "_").replace(/[^A-Za-z0-9_.-]/g, "_");

export const AGENTS = Object.freeze(["claude", "codex", "kimi"]);
export const LIMIT_MS = 10 * 60 * 1000;
export const COMMIT_POLL_MS = 5_000;
export const LEAVE_TIMEOUT_MS = 20_000;
export const PROC_TIMEOUT_MS = 20_000;
export const WORKTREE_TIMEOUT_MS = 60_000;
// The app ends the process group 60s after its SIGTERM, so a cancelled run must reach its last
// JSON line well inside that: end the start, stop whatever seat came up, say what is unconfirmed.
export const ABORT_BUDGET = Object.freeze({ downMs: 12_000, leaveMs: 8_000, procMs: 8_000 });

export function contractText(project) {
  return [
    `Contract (machine test) for ${project}: make exactly one commit on your seat branch —`,
    "write one small file under .agent-bus-out/ (for example .agent-bus-out/machine-test.md) or make an empty commit.",
    "Touch nothing else: no card moves, no other files, no pushes. Then end your turn.",
  ].join(" ");
}

// The closed list of jobs `trantor up --job` accepts — a fixed name, never free text.
export const JOBS = Object.freeze({ "machine-test": contractText });
export const JOB = "machine-test";

const sha40 = value => /^[0-9a-f]{40}$/.test(String(value || "").trim());
const seatNameOk = value => /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(String(value || ""));

// Upstream start failures land in four plain buckets, each with one next step.
export function startFailure(reason) {
  const text = String(reason || "").trim();
  const clipped = text.length > 300 ? `${text.slice(0, 297)}…` : text;
  if (/timed out|ETIMEDOUT|Connection refused|No route to host|Network is unreachable|Could not resolve|Name or service not known|does not answer/i.test(text))
    return { reason: `machine does not answer: ${clipped}`, next: "Check the machine's network and SSH access, then run the test again." };
  if (/No checkout for/i.test(text))
    return { reason: `no checkout: ${clipped}`, next: "Clone the project into the projects folder on that machine, then run the test again." };
  if (/signed out|not logged in|log in|login required/i.test(text))
    return { reason: `signed out: ${clipped}`, next: "Sign the agent in on that machine, then run the test again." };
  return { reason: clipped || "the seat did not start", next: "Fix the reason above and run the test again." };
}

// --- remote scripts (POSIX sh; the tests execute these verbatim in /bin/sh) ---

// Where the project's checkout lives on that machine: the same derivation lib/project.mjs uses
// ($TRANTOR_DEV_ROOT, else $HOME/development), including the renamed-directory marker scan.
// Prints `git worktree list --porcelain -z` of the checkout, nothing when no checkout is there.
export function locateScript(project) {
  const id = safeSegment(project);
  return [
    `root="\${TRANTOR_DEV_ROOT:-$HOME/development}"`,
    `[ -d "$root" ] || exit 0`,
    `checkout=""`,
    `if [ -d "$root/${id}/.git" ] || [ -f "$root/${id}/.git" ]; then checkout="$root/${id}"; fi`,
    `if [ -z "$checkout" ]; then`,
    `  for d in "$root"/*; do`,
    `    [ -e "$d/.git" ] || continue`,
    `    if grep -Fq '"id": "${id}"' "$d/.trantor/project.json" 2>/dev/null || grep -Fq '"id":"${id}"' "$d/.trantor/project.json" 2>/dev/null; then checkout="$d"; break; fi`,
    `  done`,
    `fi`,
    `[ -n "$checkout" ] || exit 0`,
    `git -C "$checkout" worktree list --porcelain -z`,
  ].join("\n");
}

// `git worktree list --porcelain -z`: every field ends with a NUL (a blank field ends each
// record), paths verbatim (spaces and all) because of -z.
export function parseWorktreeList(text) {
  const list = [];
  let entry = null;
  for (const token of String(text || "").split("\0")) {
    const line = token.replace(/\n$/, "");
    if (line.startsWith("worktree ")) { entry = { path: line.slice("worktree ".length) }; list.push(entry); }
    else if (entry && line.startsWith("branch ")) entry.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
  }
  return list;
}

// The path of the worktree checked out on `branch`, "" when none is listed.
export function seatWorktree(text, branch) {
  const found = parseWorktreeList(text).find(entry => entry.branch === branch);
  return found ? found.path : "";
}

// The commit the seat branch started from, read on that machine: the merge base of the seat
// branch and the checkout's HEAD. Safe even when the seat was quick and already committed — a
// probe of HEAD in the seat's own worktree would race it.
export function mergeBaseScript(worktree, branch) {
  const wt = shellQuote(worktree);
  return [
    `common=$(git -C ${wt} rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || exit 0`,
    `main=$(dirname "$common")`,
    `git -C "$main" merge-base '${branch}' HEAD 2>/dev/null || true`,
  ].join("\n");
}

export function commitProbe(worktree, branch, start) {
  // Two lines: the count of commits the branch gained since `start`, then the tip.
  return [
    `git -C ${shellQuote(worktree)} rev-list --count ${start}..'${branch}' 2>/dev/null || true`,
    `git -C ${shellQuote(worktree)} log --format=%H -n 1 '${branch}' 2>/dev/null || true`,
  ].join("\n");
}

// Anchored: seat names share prefixes (codex-2 vs codex-25), an unanchored pattern would match a
// sibling seat's runner and swear the seat is still alive.
const procProbe = seat => `pgrep -f 'crew-runner[.]mjs ${seat}( |$)' || true`;

export function cleanupScript(worktree, branch, start) {
  return [
    `wt=${shellQuote(worktree)}`,
    `common=$(git -C "$wt" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || exit 0`,
    `main=$(dirname "$common")`,
    `count=$(git -C "$wt" rev-list --count ${start}..'${branch}' 2>/dev/null || echo 0)`,
    `dirty=$(git -C "$wt" status --porcelain 2>/dev/null)`,
    `if [ "$count" = "1" ] && [ -z "$dirty" ]; then`,
    `  git -C "$main" worktree remove "$wt" && git -C "$main" branch -D '${branch}' && echo TRANTOR_CLEANED`,
    `else`,
    `  echo "TRANTOR_KEPT count=$count dirty=$(echo "$dirty" | wc -c | tr -d ' ')"`,
    `fi`,
  ].join("\n");
}

/// Run one machine test; every side effect arrives injected through `io`:
/// registry/checkout lookups, up/down, ssh(route, command, opts?), emit(line),
/// plus pause(ms), now(), signal? and limitMs?. The CLI wires the real ones in real.mjs.
export async function machineTest({ label, project, agent }, io) {
  const emit = io.emit;
  const now = io.now || Date.now;
  const pause = io.pause || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const limitMs = io.limitMs || LIMIT_MS;
  const deadline = now() + limitMs;
  const remaining = () => deadline - now();
  const result = { ok: false, commit: "", branch: "", stopped: false, reason: "", next: "" };
  const fail = (reason, next) => { result.reason = reason; result.next = next; };
  const finish = () => { emit(result); return result; };
  let seat = "";
  const emitState = (state, extra = {}) => emit({ state, machine: label, project, agent, seat, ...extra });
  let aborted = false;
  if (io.signal) {
    aborted = io.signal.aborted;
    if (!aborted) io.signal.addEventListener("abort", () => { aborted = true; }, { once: true });
  }

  const peerOnline = async () => {
    try { return (await io.peers(project)).some(row => row.session === `${seat}:${project}` && row.online); }
    catch { return true; } // an unreadable bus never proves absence
  };
  const waitFor = async (probe, timeoutMs, { exitOnAbort = false } = {}) => {
    const end = now() + timeoutMs;
    for (;;) {
      if (await probe()) return true;
      if ((exitOnAbort && aborted) || now() >= end) return false;
      await pause(1000);
    }
  };

  emitState("starting");

  // --- refusals, before anything starts ---
  if (!AGENTS.includes(agent)) {
    fail(`${agent || "(none)"} is not an agent a machine test can start`, `Use one of: ${AGENTS.join(", ")}.`);
    return finish();
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(String(label || ""))) {
    fail("give the machine label to test", "Pass one label from trantor machine list.");
    return finish();
  }
  const entry = await io.registry(label);
  const route = entry && String(entry.ssh || "").trim();
  if (!route) {
    fail(`${label} is not in the machine registry`, "Add it with trantor machine add, then run the test again.");
    return finish();
  }
  const checkout = await io.checkout(project);
  if (!checkout) {
    fail(`${project || "(none)"} is not a known project on this machine`, "Check the name or clone it into the projects folder first.");
    return finish();
  }

  // --- start the seat with the canned job; its name is whatever up claims (a name nobody held) ---
  // A census of who is on the bus before the start, so an abort mid-start can still name the seat
  // that appeared and stop it.
  let peersBefore = [];
  try { peersBefore = await io.peers(project); } catch { /* a census that fails only limits cleanup */ }
  const upResult = await io.up({ agent, label, project, checkout, job: JOB, timeoutMs: Math.max(30_000, remaining()) });
  const started = upResult.ok === true && !upResult.aborted && seatNameOk(upResult.seat);
  if (upResult.aborted) {
    // The start was ended by the caller's signal. Stop whatever seat came up: the name the start
    // already claimed, else a seat that appeared on that machine while the start ran.
    const named = String(upResult.seat || "").split(",")[0].trim();
    if (seatNameOk(named)) seat = named;
    else {
      try {
        const after = await io.peers(project);
        const novel = after.filter(row => row.online && !peersBefore.some(before => before.session === row.session));
        const onMachine = novel.find(row => !row.machine || row.machine === label);
        const persona = onMachine ? String(onMachine.session || "").split(":")[0] : "";
        if (seatNameOk(persona)) seat = persona;
      } catch { /* a census that fails leaves nothing to stop by name */ }
    }
    if (seat) {
      result.branch = `seat/${seat}`;
      fail("the test was interrupted", `Check ${label}; the seat was stopped.`);
    } else {
      fail("the test was interrupted", `The start was cancelled before it named a seat; check ${label} for a leftover seat and stop it with trantor down.`);
    }
  } else if (upResult.ok === true && !seatNameOk(upResult.seat)) {
    fail(`the start answer named no usable seat (${String(upResult.seat || "(none)")})`, `Run trantor down on ${label} and try again.`);
  } else if (!started) {
    const mapped = startFailure(upResult.reason);
    fail(mapped.reason, mapped.next);
  }
  if (started) {
    seat = String(upResult.seat).trim();
    result.branch = `seat/${seat}`;
  }

  // --- find the seat's worktree on that machine and the commit the branch started from, both
  // readable even when the seat was quick, then watch for exactly one new commit ---
  let worktree = "", start = "";
  if (started) {
    emitState("working");
    const found = await waitFor(async () => {
      try {
        const listed = await io.ssh(route, locateScript(project), { timeoutMs: 10_000 });
        const path = seatWorktree(listed, result.branch);
        if (!path) return false;
        const base = String(await io.ssh(route, mergeBaseScript(path, result.branch), { timeoutMs: 10_000 })).trim();
        if (!sha40(base)) return false;
        worktree = path;
        start = base;
        return true;
      } catch { return false; }
    }, WORKTREE_TIMEOUT_MS, { exitOnAbort: true });
    if (!found) {
      if (aborted) fail("the test was interrupted", `Check ${label}; the seat was stopped.`);
      else fail(`the seat started but its worktree never appeared on ${label}`, "Check the seat's log on that machine, then stop it with trantor down there.");
    }
  }

  // --- read the commit back over the saved route until the limit ---
  while (started && !result.reason && result.commit === "") {
    if (aborted) {
      fail("the test was interrupted", `Check ${label}; the seat was stopped.`);
      break;
    }
    if (now() >= deadline) {
      fail(`${agent} did not commit in time`, "Check the agent's output on that machine; the seat was stopped.");
      break;
    }
    try {
      const lines = String(await io.ssh(route, commitProbe(worktree, result.branch, start))).split("\n").map(line => line.trim());
      if (Number(lines[0] || 0) >= 1 && sha40(lines[1])) result.commit = lines[1];
    } catch { /* the worktree may not be readable yet; the limit bounds the waiting */ }
    if (!result.commit) await pause(COMMIT_POLL_MS);
  }

  // --- stopping: down in every case (the local trantor down finds the machine itself), then
  // prove bus-left and process-gone. After an abort the waits shrink to ABORT_BUDGET so the
  // verdict lands well inside the app's 60s kill window ---
  let downError = "";
  if (seat && (started || upResult.aborted || await peerOnline())) {
    const stop = await io.down(project, seat, aborted ? { timeoutMs: ABORT_BUDGET.downMs } : {});
    if (!stop.ok) downError = stop.reason || "the stop gave no reason";
  }
  const unknownAfterAbort = aborted && !started && !seat; // the start was cancelled before it named one
  let offBus = true, noProcess = true;
  if (!unknownAfterAbort) {
    offBus = await waitFor(async () => !(await peerOnline()), aborted ? ABORT_BUDGET.leaveMs : LEAVE_TIMEOUT_MS);
    noProcess = seat ? await waitFor(async () => {
      try { return (await io.ssh(route, procProbe(seat), { timeoutMs: aborted ? 4_000 : 30_000 })).trim() === ""; }
      catch { return false; }
    }, aborted ? ABORT_BUDGET.procMs : PROC_TIMEOUT_MS) : true;
  }
  result.stopped = !unknownAfterAbort && offBus && noProcess;

  // The branch and worktree of the test are removed when nothing but the test commit is on them —
  // except on an abort, where the seat stop is the priority and the verdict must land fast.
  let cleanup = "none";
  if (aborted && seat) cleanup = "skipped (interrupted)";
  else if (result.stopped && result.commit) {
    try {
      const out = await io.ssh(route, cleanupScript(worktree, result.branch, start));
      cleanup = out.includes("TRANTOR_CLEANED") ? "removed" : `kept (${String(out).trim()})`;
    } catch (error) { cleanup = `kept (${error.message})`; }
  }
  emitState("stopping", { stopped: result.stopped, cleanup });

  if (result.stopped && result.commit && !result.reason) result.ok = true;
  if (!result.stopped && !result.reason) {
    const alive = [!offBus ? "it is still on the bus" : "", !noProcess ? "its process is still running" : ""].filter(Boolean).join(" and ");
    fail(`the seat did not stop: ${alive}`, downError ? `the stop failed (${downError}); fix that and try again` : `Run trantor down ${seat} on ${label} and check its processes.`);
  }
  return finish();
}

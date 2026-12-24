#!/usr/bin/env node
// Opt-in baton close waits for takeover, validates the original tty, and aborts if it is working.
// Never force-kill a session. Args: <handoffFile> <originalWindowId> <originalTty>.
import { isMain } from "../lib/is-main.mjs";
import { readFileSync, existsSync, statSync } from "node:fs";
import { execSync } from "node:child_process";
import { subagentsActive } from "../hooks/lib/handoff.mjs";
import { helpersAtWork, processAtWork } from "../lib/helper-watch.mjs";
import { sessionProcesses } from "../lib/leader.mjs";

const [, , handoffFile, windowId, originalTty] = process.argv;
const POLL_MS = 1500, TIMEOUT_MS = 180_000;
// The original session counts as "still working" if its OWN transcript was written within this window
// (it's mid-turn / mid-tool-call) — we leave it alone rather than risk closing live work.
const ORIG_QUIET_MS = 12_000, SUBAGENT_ACTIVE_MS = 90_000;
// After consumption, allow the fresh session this long to produce its first turn.
// Close after the grace period even without a reply; the handoff is already loaded.
const ENGAGE_GRACE_MS = 45_000;

const handoff = () => { try { return JSON.parse(readFileSync(handoffFile, "utf8")); } catch { return null; } };
const consumed = () => handoff()?.consumed === true;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// True once the fresh session's transcript shows an assistant turn at/after the handoff was consumed —
// i.e. the new model has actually read the handoff and started driving (its recap reply). A brand-new
// session's transcript has no prior assistant turns, so the first one to appear IS the takeover.
export function freshEngaged(rec) {
  try {
    const tp = rec?.consumedBy?.transcript_path;
    if (!tp || !existsSync(tp)) return false;
    const consumedAt = Number(rec.consumedAt) || 0;
    const lines = readFileSync(tp, "utf8").split("\n");
    for (const ln of lines) {
      if (!ln) continue;
      let r; try { r = JSON.parse(ln); } catch { continue; }
      if (r?.type !== "assistant") continue;
      const ts = r.timestamp ? Math.floor(Date.parse(r.timestamp) / 1000) : 0;
      if (!consumedAt || !ts || ts >= consumedAt - 5) return true;
    }
    return false;
  } catch { return false; }
}

// Wait for genuine takeover (fresh assistant turn) with a bounded grace. Returns when engaged or grace
// elapsed. If the handoff carries no consumedBy transcript (older record), there's nothing to watch — a
// short settle and proceed, preserving prior behavior.
async function waitForTakeover() {
  const rec = handoff();
  if (!rec?.consumedBy?.transcript_path) { await sleep(2500); return; }
  const until = Date.now() + ENGAGE_GRACE_MS;
  while (Date.now() < until) {
    if (freshEngaged(handoff())) { await sleep(800); return; }  // small settle after the turn lands
    await sleep(POLL_MS);
  }
  process.stderr.write(`[trantor] baton-close: fresh session consumed but produced no turn within ${ENGAGE_GRACE_MS / 1000}s — closing anyway (handoff already injected)\n`);
}

// True if the ORIGINAL session is still doing real work — its own transcript was written very recently
// (mid-turn / mid-tool-call) or it has sub-agents running. We NEVER close a working session; if this is
// true at takeover time we abort and leave the window alive. Exported for headless regression testing.
export function originalStillWorking(rec, { quietMs = ORIG_QUIET_MS, subWithinMs = SUBAGENT_ACTIVE_MS } = {}) {
  try {
    const tp = rec?.transcript_path;
    if (!tp || !existsSync(tp)) return false;
    try { if (Date.now() - statSync(tp).mtimeMs < quietMs) return true; } catch {}
    // #17989: a helper silent in a long tool call still works; its transcript says so, its age does not.
    const [own] = sessionProcesses(rec.session_id);
    return subagentsActive(tp, subWithinMs) || (own ? processAtWork(own.pid, tp) : helpersAtWork(tp)).working.length > 0;
  } catch { return false; }
}

function ttyOfWindow(id) {
  try {
    return execSync(`osascript -e ${JSON.stringify(`tell application "Terminal" to get tty of selected tab of (first window whose id is ${id})`)}`,
      { encoding: "utf8", timeout: 3000 }).trim();
  } catch { return ""; }
}
function closeWindow(id, tty) {
  // re-validate: only close if the window is STILL on the original tty (never close a re-used/wrong window)
  const cur = ttyOfWindow(id);
  if (!cur || (originalTty && cur !== originalTty)) {
    process.stderr.write(`[trantor] baton-close: window ${id} tty changed (${cur} != ${originalTty}) — NOT closing\n`);
    return false;
  }
  try {
    // Gently ask the processes on that tty to exit (SIGTERM — never SIGKILL; we do not force-kill a
    // session). We only reach here once the original is confirmed idle (no in-flight work), so claude
    // exits cleanly. If something ignores SIGTERM the window close below still tidies up.
    const dev = (tty || cur).replace(/^\/dev\//, "");
    for (const pid of execSync(`ps -t ${dev} -o pid= 2>/dev/null || true`, { encoding: "utf8" }).trim().split("\n").filter(Boolean)) {
      try { execSync(`kill -TERM ${pid.trim()} 2>/dev/null || true`); } catch {}
    }
  } catch {}
  try { execSync(`osascript -e ${JSON.stringify(`tell application "Terminal" to close (first window whose id is ${id})`)}`, { timeout: 3000 }); return true; } catch { return false; }
}

// Only run the close watcher when executed directly — importing this file (tests) must not block.
const IS_MAIN = isMain(import.meta.url);

if (IS_MAIN) (async () => {
  if (!handoffFile || !windowId) process.exit(0);
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (consumed()) {
      await waitForTakeover(); // don't close until the fresh session has actually produced its recap turn
      // Final safety gate: never close a session that's still working. If the original is mid-turn or has
      // live sub-agents, abort and leave it alive — the user closes it when ready.
      if (originalStillWorking(handoff())) {
        process.stderr.write(`[trantor] baton-close: original session still working (recent activity / live sub-agents) — leaving it alive, NOT closing\n`);
        process.exit(0);
      }
      const ok = closeWindow(windowId, originalTty);
      process.stderr.write(`[trantor] baton-close: fresh session took over → original window ${windowId} ${ok ? "closed" : "left (validation/close failed)"}\n`);
      process.exit(0);
    }
    await sleep(POLL_MS);
  }
  process.stderr.write(`[trantor] baton-close: fresh session never confirmed within ${TIMEOUT_MS / 1000}s — leaving the original alive (safe)\n`);
  process.exit(0);
})();

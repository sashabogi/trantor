#!/usr/bin/env node
// trantor wake-message redelivery drill — a crashed turn must not EAT the message that woke it:
// the hub hands each message out exactly once, so delivery is the runner's job. A message is
// consumed only by a turn that exits 0, it survives a runner restart on disk, and it retries on
// its own backoff. Hermetic: mock hub + a fake CLI that fails on command, driving the REAL runner.
import http from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { drillEnv } from "../drill-env.mjs";
import { spawnRunner, killRunner } from "../lib/runner-process.mjs";
import { whileRunning, morePolls } from "../lib/drill-waits.mjs";
import { owes } from "../lib/seat-file.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`); cond ? pass++ : fail++; };
const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

console.log("# trantor wake-message redelivery drill");

// ---- mock hub: hand out ONE direct message, then stay silent forever ------------------
const sends = [];
let served = 0, serveMsg = true;
// The fixture cites a card and gives an instruction ON PURPOSE: since #6134 a direct message
// with neither batches into the next turn's context instead of waking the seat, which is
// exactly right for an ack and exactly wrong for the escalation this drill is about.
const MSG = { id: 7, from: "owner@laptop", to: "", text: "ESCALATION #4242: prod is down, fix it now", ts: Date.now() };
const hub = http.createServer((req, res) => {
  let buf = ""; req.on("data", c => (buf += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x"), P = u.pathname;
    const reply = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.method === "POST" && P === "/send") { try { sends.push(JSON.parse(buf)); } catch {} return reply({ ok: true }); }
    if (P === "/inbox") return reply({ messages: [], cursor: 0 });
    if (P === "/lessons") return reply({ lessons: [] });
    if (P === "/poll") {
      // exactly once — the hub's real contract. Anything the seat loses after this, it loses.
      if (served++ === 0 && serveMsg) return reply({ messages: [{ ...MSG, to: u.searchParams.get("session") }], cursor: 1 });
      return setTimeout(() => reply({ messages: [], cursor: 1 }), 250);
    }
    return reply({ ok: true });
  });
});
await new Promise(r => hub.listen(0, "127.0.0.1", r));
const HUB = `http://127.0.0.1:${hub.address().port}`;

// ---- harness: the REAL runner + a fake `codex` that fails the first N message turns ----
async function drill({ failTurns = 0, seedPending = null, noMsg = false, until, polls = 6, noBackoffOverride = false }) {
  sends.length = 0; served = 0; serveMsg = !noMsg;
  const work = mkdtempSync(join(tmpdir(), "tt-redeliver-"));
  const HOME = join(work, "home");
  const BUS = join(HOME, ".agent-bus");
  mkdirSync(BUS, { recursive: true });
  const fakebin = join(work, "bin"); mkdirSync(fakebin, { recursive: true });
  const LOGF = join(work, "turns.log"), CNTF = join(work, "count");
  const PROJ = "tt-redeliver";
  const PENDF = join(BUS, `pending-codex-${PROJ}.json`), OWEDF = join(work, "owed-at-retry");
  writeFileSync(join(fakebin, "codex"), `#!/bin/sh
P="$HOME/.agent-bus/turn-codex-${PROJ}.txt"
{ echo "===TURN==="; cat "$P"; } >> "${LOGF}"
if grep -q "NEW BUS MESSAGE" "$P"; then
  n=$(cat "${CNTF}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${CNTF}"
  if [ "$n" -gt 1 ] && grep -qF '"wake":[{' "${BUS}/seat-state-codex-${PROJ}.json" 2>/dev/null; then : > "${OWEDF}"; fi
  if [ "$n" -le ${failTurns} ]; then echo "API Error: 529 overloaded" >&2; exit 1; fi
fi
# #5481: a turn with NO output and exit 0 is now the Inception/Mercury failure shape — a real
# CLI always prints something, so the fixture must too or its success reads as empty-output.
# #7759: short output on an untouched worktree also reads HOLLOW now, so the success fixture
# answers past the substantive floor — this drill tests redelivery, not turn validity.
echo "the escalation was read and worked: the card moved, the fix landed in the worktree, and"
echo "the gate ran green, so this turn consumed the wake message and cleared the pending queue."
exit 0
`);
  chmodSync(join(fakebin, "codex"), 0o755);
  if (seedPending) writeFileSync(PENDF, JSON.stringify(seedPending));

  // TRANTOR_RETRY_MS shortens the backoff ladder so a drill exercises a real retry in seconds;
  // the noBackoffOverride case runs the production ladder instead.
  const runnerEnv = { ...drillEnv(), HOME, PATH: `${fakebin}:${process.env.PATH}`,
    RELAY_URL: HUB, RELAY_AGENT: "codex", RELAY_PROJECT: PROJ,
    CREW_KICKOFF: "say hi and end your turn" };
  if (!noBackoffOverride) runnerEnv.TRANTOR_RETRY_MS = "1200";
  const runner = spawnRunner(["bin/crew-runner.mjs", "codex", work], {
    cwd: process.cwd(), stdio: "ignore",
    env: runnerEnv,
  });
  const wakes = () => read(LOGF).split("===TURN===").filter(t => t.includes("NEW BUS MESSAGE"));
  await whileRunning(runner, () => until({ wakes: wakes().length, owed: owes(PENDF), said: text => sends.some(s => text.test(s.text || "")) }),
    "the outcome of the wake");
  // Each poll is held 250 ms, so six of them outlast the 1200 ms retry of a batch that is still owed.
  await morePolls(runner, () => served, polls);
  await killRunner(runner);
  const turns = read(LOGF).split("===TURN===").filter(t => t.trim());
  return { turns, wakeTurns: wakes(),
    sends: [...sends], sawPendingOnDisk: existsSync(OWEDF), pendingLeft: owes(PENDF), PENDF };
}

// ---- drill 1: one failed turn, then a good one. The message must survive the crash --------
// (#6289: was failTurns 2 — two consecutive exit-1s now PARK the seat, see drill 3, so the
// redelivery mechanics are proven with a single crash followed by a success.)
{
  const r = await drill({ failTurns: 1, until: r => r.wakes >= 2 && !r.owed && r.said(/recovered/) });
  ok("the wake message is delivered twice (1 crash + 1 success), not once",
    r.wakeTurns.length === 2, `got ${r.wakeTurns.length} wake turn(s)`);
  ok("the redelivery still carries the ORIGINAL message text",
    r.wakeTurns.every(t => t.includes("prod is down, fix it now")));
  ok("the hub only ever handed the message out ONCE (nothing re-fired it)", served >= 2 && r.wakeTurns.length > 1);
  ok("attempt 2 is labelled a REDELIVERY so the model doesn't redo finished work",
    r.wakeTurns.filter(t => t.includes("REDELIVERY")).length === 1,
    `${r.wakeTurns.filter(t => t.includes("REDELIVERY")).length} labelled`);
  ok("the undelivered batch is on disk while it is owed", r.sawPendingOnDisk);
  ok("the queue file is GONE once a turn finally exits 0", !r.pendingLeft);
  // Scoped to broadcasts: since #5684 the same state-change event ALSO goes direct to the
  // project orchestrator (direct = wake), so an unscoped count doubles.
  const held = r.sends.filter(s => s.to === "all" && /undelivered message/.test(s.text || ""));
  ok("the bus failure notice says how many messages the seat is holding",
    held.length === 1, `${held.length} notice(s): ${r.sends.map(s => s.text).join(" | ").slice(0, 220)}`);
  ok("recovery is announced once the batch finally lands",
    r.sends.some(s => /recovered/.test(s.text || "")));
}

// ---- drill 1b: PRODUCTION defaults — a failure must NOT retry instantly ----------------
// The bug this pins: an unset TRANTOR_RETRY_MS once became ladder [0] ("".split(",") numeric
// cast) and a failing seat retry-STORMED — 43 crashed turns in ~3 minutes on the first dsh seat.
// With the default 30s ladder, 40 polls (10s) after the failure must see exactly ONE delivery attempt.
{
  const r = await drill({ failTurns: 99, until: r => r.said(/retrying in/), polls: 40, noBackoffOverride: true });
  ok("with NO env override, a failed delivery does not retry within 10s (default ladder is 30s+)",
    r.wakeTurns.length === 1, `got ${r.wakeTurns.length} attempts in 10s`);
}

// ---- drill 2: a runner killed mid-outage still owes the message on restart -------------
{
  const r = await drill({ failTurns: 0, noMsg: true, until: r => r.wakes >= 1 && !r.owed,
    seedPending: { agent: "codex", project: "tt-redeliver", ts: Date.now(),
      wake: [{ from: "owner@laptop", to: "codex:tt-redeliver", text: "ESCALATION #4242: prod is down, fix it now" }], bcast: [] } });
  ok("a message left over from a killed runner is redelivered on the next boot",
    r.wakeTurns.length === 1, `got ${r.wakeTurns.length}`);
  ok("the restored message is the one that was owed",
    r.wakeTurns.some(t => t.includes("prod is down, fix it now")));
  ok("and it is cleared from disk once worked", !r.pendingLeft);
}

// ---- #6289 drill 3: two consecutive exit-1 turns PARK the seat — no third attempt ---------
// The 4.7h burn on claude seat #6270: an exit-1 turn rode the ladder forever — every rung re-sent
// the SAME contract as a full turn, the seat re-read and re-did the work, then died to the same
// error again. Two strikes and the ladder stops: the queue is kept; `trantor up` is the way back.
{
  const r = await drill({ failTurns: 99, until: r => r.said(/PARKED/) });
  ok("#6289: an exit-1 contract is attempted exactly TWICE — no third attempt",
    r.wakeTurns.length === 2, `got ${r.wakeTurns.length} attempt(s)`);
  const parks = r.sends.filter(s => /PARKED/.test(s.text || "") && s.to === "all");
  ok("#6289: the second consecutive exit-1 PARKS the seat, announced once",
    parks.length === 1, `${parks.length} park broadcast(s)`);
  ok("#6289: the park names the reason (api-error)",
    parks.length === 1 && /api-error/.test(parks[0].text || ""), parks[0] && String(parks[0].text).slice(0, 140));
  ok("#6289: the queue survives the park (a restart resumes it)", r.pendingLeft);
  ok("#6289: the assigner hears PARKED once, not a retry notice per attempt",
    r.sends.filter(s => /PARKED/.test(s.text || "") && s.to === "owner@laptop").length === 1);
  const retryNotices = r.sends.filter(s => /retrying in/.test(s.text || ""));
  ok("#6289: only the FIRST failure schedules a retry — the second parks instead",
    retryNotices.length === 1, `${retryNotices.length} retry notice(s)`);
}

hub.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

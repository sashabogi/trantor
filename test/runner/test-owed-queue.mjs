#!/usr/bin/env node
// #15362: one regression per cause an owed contract must end — done card, reassigned card, TTL, cancel —
// driving the REAL runner against a fake hub with an isolated HOME; a live entry is still redelivered.
import http from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { drillEnv } from "../drill-env.mjs";
import { spawnRunner, killRunner } from "../lib/runner-process.mjs";
import { whileRunning, morePolls } from "../lib/drill-waits.mjs";
import { cancelledOwedIds, owedDropReason, pruneOwedWake } from "../../lib/owed-queue.mjs";
import { owed, owes } from "../lib/seat-file.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`); cond ? pass++ : fail++; };
const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

console.log("# owed-queue pruning (#15362)");

const SEAT = "codex:tt-owed";
const NOW = Date.now();
const HOUR = 3600_000;
const msg = (id, card, ageMs, extra = {}) => ({ id, from: "owner@laptop", to: SEAT, text: `Contract #${card}: work card #${card}`, ts: NOW - ageMs, ...extra });

console.log("\n## verdicts");
{
  ok("card done after the contract: dropped",
    /done/.test(owedDropReason(msg(1, 10, HOUR), { id: 10, status: "done", updated: NOW - 60_000 }, { session: SEAT, nowMs: NOW })));
  ok("card done BEFORE the contract (a follow-up on a closed card): kept",
    owedDropReason(msg(1, 10, 60_000), { id: 10, status: "done", updated: NOW - HOUR }, { session: SEAT, nowMs: NOW }) === "");
  ok("card reassigned to another seat after the contract: dropped",
    /belongs to codex-9:tt-owed/.test(owedDropReason(msg(1, 10, HOUR), { id: 10, status: "doing", assignee: "codex-9:tt-owed", updated: NOW - 60_000 }, { session: SEAT, nowMs: NOW })));
  ok("card assigned to the contract's own sender (the orchestrator owns it): kept",
    owedDropReason(msg(1, 10, HOUR), { id: 10, status: "todo", assignee: "owner@laptop", updated: NOW - 60_000 }, { session: SEAT, nowMs: NOW }) === "");
  ok("entry past the 24h TTL: dropped even with no card",
    /expired after 25h/.test(owedDropReason(msg(1, 10, 25 * HOUR), null, { session: SEAT, nowMs: NOW })));
  ok("live contract on an open card of this seat: kept",
    owedDropReason(msg(1, 10, HOUR), { id: 10, status: "doing", assignee: SEAT, updated: NOW - 60_000 }, { session: SEAT, nowMs: NOW }) === "");
  const r = await pruneOwedWake([msg(1, 10, HOUR), msg(2, 11, HOUR)], { session: SEAT, nowMs: NOW, cardOf: async () => { throw new Error("hub down"); } });
  ok("unreadable hub keeps every entry", r.kept.length === 2 && r.dropped.length === 0);
  const owed = [msg(5, 10, HOUR)];
  ok("a cancel from the owed message's sender names it",
    cancelledOwedIds([{ id: 9, from: "owner@laptop", to: SEAT, re: 5, kind: "cancel", text: "cancel: superseded" }], owed, { session: SEAT }).has("5"));
  ok("a cancel from the orchestrator names it",
    cancelledOwedIds([{ id: 9, from: "host:tt-owed", to: SEAT, re: 5, kind: "cancel", text: "another seat has it" }], owed, { session: SEAT, orchestrator: "host:tt-owed" }).has("5"));
  ok("a cancel from a stranger is ignored",
    cancelledOwedIds([{ id: 9, from: "stranger", to: SEAT, re: 5, text: "cancel" }], owed, { session: SEAT }).size === 0);
  const says = (text, kind) => cancelledOwedIds([{ id: 9, from: "owner@laptop", to: SEAT, re: 5, text, kind }], owed, { session: SEAT }).size;
  ok("the one word alone, as clients without that kind send it, still cancels",
    ["cancel", "Cancel.", " drop\n"].every(text => says(text) === 1));
  ok("an order that only begins like a cancel cancels nothing",
    ["Cancel the timer on unmount too, everything else as written", "Drop the old index first", "cancel: the timer, on unmount"].every(text => says(text) === 0));
  ok("another kind with the word alone is not a cancel", says("cancel", "contract") === 0);
  const closed = { 10: { id: 10, status: "done", updated: NOW - 60_000 }, 11: { id: 11, status: "doing", assignee: SEAT, updated: NOW - 60_000 } };
  const keeps = async text => (await pruneOwedWake([{ ...msg(1, 10, HOUR), text }], { session: SEAT, nowMs: NOW, cardOf: async id => closed[id] })).kept.length === 1;
  ok("a card that is only mentioned ends nothing when it closes", await keeps("Now that #10 is nearly there, write the release note"));
  ok("a contract for two cards stays while one is open", await keeps("Contract #10: finish it, then #11"));
  ok("a contract for the closed card ends", !await keeps("contract: card #10, build it"));
  ok("a reply with re that is not a cancel is ignored",
    cancelledOwedIds([{ id: 9, from: "owner@laptop", to: SEAT, re: 5, text: "also check the gate" }], owed, { session: SEAT }).size === 0);
}

// ---- fake hub ---------------------------------------------------------------------------------
const sends = [];
let cards = new Map();
let pollQueue = [];
let polls = 0;
// A drill's reaction to a send, run inside the hub before the runner takes its next step.
let onSend = null;
const hub = http.createServer((req, res) => {
  let buf = ""; req.on("data", c => (buf += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x"), P = u.pathname;
    const reply = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.method === "POST" && P === "/send") {
      let s = null; try { s = JSON.parse(buf); } catch {}
      if (s) { sends.push(s); if (onSend) onSend(s); }
      return reply({ ok: true });
    }
    if (P === "/card") { const t = cards.get(Number(u.searchParams.get("id"))); return reply({ ok: true, task: t ? { ...t } : null }); }
    if (P === "/inbox") return reply({ messages: [], cursor: 0 });
    if (P === "/lessons") return reply({ lessons: [] });
    if (P === "/contracts") return reply({ contracts: [] });
    if (P === "/policy") return reply({ links: [], autonomy: { "*": 1 } });
    if (P === "/poll") {
      polls++;
      const next = pollQueue.shift();
      if (next) return reply({ messages: next, cursor: Math.max(...next.map(m => m.id)) });
      return setTimeout(() => reply({ messages: [], cursor: 0 }), 250);
    }
    return reply({ ok: true });
  });
});
await new Promise(r => hub.listen(0, "127.0.0.1", r));
const HUB = `http://127.0.0.1:${hub.address().port}`;

// The fake CLI fails every wake turn so an owed entry stays owed; a passing kickoff is harmless.
// #15748: a drill ends on what it EXPECTS to see, never on a clock — under load the runner's boot,
// turn and backoff all stretch, so a card closed on a timer was already closed at a slow boot's
// first prune. A settled drill then outlives one more retry rung: ten polls, each held 250 ms.
const RETRY_MS = 1500, LINGER_POLLS = 10;
const wakeTurnsIn = (log) => log.split("===TURN===").filter(t => t.includes("NEW BUS MESSAGE"));
const seen = (r) => `${r.wakeTurns.length} wake turn(s), ${r.sends.length} send(s)`;

async function drill({ seedPending, poll = [], settled, onSend: react = null, failWake = true }) {
  sends.length = 0; pollQueue = poll.slice(); polls = 0; onSend = react;
  const work = mkdtempSync(join(tmpdir(), "tt-owed-"));
  const HOME = join(work, "home");
  const BUS = join(HOME, ".agent-bus");
  mkdirSync(BUS, { recursive: true });
  const fakebin = join(work, "bin"); mkdirSync(fakebin, { recursive: true });
  const LOGF = join(work, "turns.log");
  const PROJ = "tt-owed";
  writeFileSync(join(fakebin, "codex"), `#!/bin/sh
P="$HOME/.agent-bus/turn-codex-${PROJ}.txt"
{ echo "===TURN==="; cat "$P"; } >> "${LOGF}"
if grep -q "NEW BUS MESSAGE" "$P" && [ "${failWake ? 1 : 0}" = 1 ]; then echo "API Error: 529 overloaded" >&2; exit 1; fi
echo "the turn read its message and finished the work it named: the card moved, the change landed"
echo "in the worktree and the gate ran green, so nothing about this delivery is still owed."
exit 0
`);
  chmodSync(join(fakebin, "codex"), 0o755);
  const PENDF = join(BUS, `pending-codex-${PROJ}.json`);
  if (seedPending) writeFileSync(PENDF, JSON.stringify(seedPending));
  const runner = spawnRunner(["bin/crew-runner.mjs", "codex", work], {
    cwd: process.cwd(), stdio: "ignore",
    env: { ...drillEnv(), HOME, PATH: `${fakebin}:${process.env.PATH}`, RELAY_URL: HUB, RELAY_AGENT: "codex",
      RELAY_PROJECT: PROJ, TRANTOR_RETRY_MS: String(RETRY_MS), CREW_KICKOFF: "say hi and end your turn" },
  });
  const view = { sends, wakeTurns: () => wakeTurnsIn(read(LOGF)) };
  const reached = await whileRunning(runner, () => settled(view), "the drill to settle", () => JSON.stringify(sends));
  // A redelivery that must NOT happen has now had the time and the loop iterations to happen.
  await morePolls(runner, () => polls, LINGER_POLLS);
  await killRunner(runner);
  const turns = read(LOGF).split("===TURN===").filter(t => t.trim());
  let pending = null;
  try { pending = owed(PENDF); } catch {}
  return { turns, wakeTurns: turns.filter(t => t.includes("NEW BUS MESSAGE")), sends: [...sends], pending, pendingLeft: owes(PENDF),
    reached };
}
const seed = (wake) => ({ persona: "codex", agent: "codex", project: "tt-owed", ts: Date.now(), cursor: 0, wake, bcast: [], seen: [] });
const notes = (r) => r.sends.filter(s => /dropped \d+ owed contract/.test(s.text || ""));

console.log("\n## restart: done / reassigned / expired entries are dropped, the live one is redelivered");
{
  const t = Date.now();
  cards = new Map([
    [101, { id: 101, status: "done", assignee: SEAT, updated: t - 60_000 }],
    [102, { id: 102, status: "doing", assignee: "codex-9:tt-owed", updated: t - 60_000 }],
    [103, { id: 103, status: "todo", assignee: SEAT, updated: t - 30 * HOUR }],
    [104, { id: 104, status: "doing", assignee: SEAT, updated: t - 60_000 }],
  ]);
  const wake = [
    { id: 21, from: "owner@laptop", to: SEAT, text: "Contract #101: finish card #101", ts: t - 2 * HOUR },
    { id: 22, from: "owner@laptop", to: SEAT, text: "Contract #102: finish card #102", ts: t - 2 * HOUR },
    { id: 23, from: "owner@laptop", to: SEAT, text: "Contract #103: finish card #103", ts: t - 30 * HOUR },
    { id: 24, from: "owner@laptop", to: SEAT, text: "Contract #104: LIVE-WORK card #104", ts: t - HOUR },
  ];
  const r = await drill({ seedPending: seed(wake), settled: v => v.wakeTurns().some(w => w.includes("LIVE-WORK"))
    && v.sends.some(s => /owed contract\(s\) on runner restart/.test(s.text || ""))
    && v.sends.some(s => /re-queued after runner restart/.test(s.text || "")) });
  const all = r.wakeTurns.join("\n");
  ok("#15748: the restart prune, its announcement and the live redelivery reached before the deadline", r.reached, seen(r));
  ok("the live contract is still redelivered", r.wakeTurns.length >= 1 && all.includes("LIVE-WORK"), `${r.wakeTurns.length} wake turn(s)`);
  ok("the done card's contract never reaches a turn", !all.includes("finish card #101"));
  ok("the reassigned card's contract never reaches a turn", !all.includes("finish card #102"));
  ok("the expired contract never reaches a turn", !all.includes("finish card #103"));
  const n = notes(r);
  ok("one bus line names all three drops with their reasons",
    n.length === 1 && /#21 \(card #101 is done\)/.test(n[0].text) && /#22 \(card #102 now belongs to codex-9:tt-owed\)/.test(n[0].text) && /#23 \(expired after 30h\)/.test(n[0].text),
    n.map(s => s.text).join(" | "));
  ok("the queue on disk keeps only the live contract", r.pending && r.pending.wake.length === 1 && r.pending.wake[0].id === 24,
    JSON.stringify(r.pending?.wake?.map(m => m.id)));
  ok("the restart announcement counts only what is still owed",
    r.sends.some(s => /1 owed message\(s\) re-queued after runner restart/.test(s.text || "")));
}

console.log("\n## drill: card goes done while its contract sits in backoff — the redelivery is dropped");
{
  const t = Date.now();
  cards = new Map([[201, { id: 201, status: "doing", assignee: SEAT, updated: t - HOUR }]]);
  const wake = [{ id: 31, from: "owner@laptop", to: SEAT, text: "Contract #201: BACKOFF-WORK card #201", ts: t - 60_000 }];
  // The card closes as its failed delivery enters backoff: on the notice the runner posts its sender
  // when it schedules the retry. The runner awaits that send, so the close is ordered before the
  // redelivery reads the card on any machine, however loaded (#15748).
  const r = await drill({ seedPending: seed(wake),
    onSend: s => { if (s.to === "owner@laptop" && s.re === 31 && /FAILED on .*retrying in/.test(s.text || ""))
      cards.set(201, { id: 201, status: "done", assignee: "owner@laptop", updated: Date.now() }); },
    settled: v => v.wakeTurns().length >= 1 && v.sends.some(s => /before redelivery/.test(s.text || "")) });
  ok("#15748: the failed delivery and the drop before redelivery reached before the deadline", r.reached, seen(r));
  ok("the first (failing) delivery happened", r.wakeTurns.length >= 1);
  ok("no redelivery after the card closed", r.reached && r.wakeTurns.length === 1, `${r.wakeTurns.length} wake turn(s)`);
  ok("the drop is reported before redelivery", notes(r).some(s => /before redelivery: #31 \(card #201 is done\)/.test(s.text)),
    notes(r).map(s => s.text).join(" | "));
  ok("the queue file no longer owes it", !r.pending || !(r.pending.wake || []).length);
}

console.log("\n## drill: the sender cancels an owed contract");
{
  const t = Date.now();
  cards = new Map([[301, { id: 301, status: "doing", assignee: SEAT, updated: t - HOUR }]]);
  const wake = [{ id: 41, from: "owner@laptop", to: SEAT, text: "Contract #301: CANCEL-ME card #301", ts: t - 60_000 }];
  const r = await drill({ seedPending: seed(wake),
    settled: v => v.sends.some(s => /on request: #41/.test(s.text || "")),
    poll: [[{ id: 42, from: "owner@laptop", to: SEAT, re: 41, kind: "cancel", text: "cancel: superseded by another card", ts: Date.now() }]] });
  ok("#15748: the cancel's drop reached before the deadline", r.reached, seen(r));
  ok("at most the first delivery ran before the cancel landed", r.wakeTurns.length <= 1, `${r.wakeTurns.length} wake turn(s)`);
  ok("the cancel itself buys no turn", !r.turns.some(t => t.includes("superseded by another card")));
  ok("the cancel is reported on the bus", notes(r).some(s => /on request: #41 \(cancelled by its sender\)/.test(s.text)),
    notes(r).map(s => s.text).join(" | "));
  ok("the queue file no longer owes it", !r.pending || !(r.pending.wake || []).length);
}

hub.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

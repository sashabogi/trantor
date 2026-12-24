#!/usr/bin/env node
// #7756 relay_ask drill — a seat whose contract omits a fact ASKS instead of inventing: the card
// blocks with the question as its note, the wake stays owed on disk (no failure/backoff/park,
// ledger row "asked"), and the answer (re = the ask's id) resumes the SAME session. Hermetic:
// mock hub + fake codex driving the REAL runner; short TRANTOR_RETRY_MS catches a regressed hold.
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, mkdirSync, existsSync, openSync } from "node:fs";
import { join } from "node:path";
import { askDuringTurn, askedVerdict } from "../../lib/turn-policy.mjs";
import { drillEnv, reapOnExit } from "../drill-env.mjs";
import { whileRunning, morePolls, stopRunner } from "../lib/drill-waits.mjs";
import { owed, owes } from "../lib/seat-file.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`); cond ? pass++ : fail++; };
const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
console.log("# trantor relay_ask drill (#7756)");

const oldAsk = { id: 1, ts: 99, kind: "ask", text: "old question" };
const currentAsk = { id: 2, ts: 101, kind: "ask", text: "first line\nsecond line", answered: true };
ok("#11230: stale asks do not excuse a new turn", askDuringTurn([oldAsk], 100) === null);
ok("#11230: an ask answered before exit is still delivery", askDuringTurn([oldAsk, currentAsk], 100) === currentAsk);
ok("#11230: the verdict includes only the question's first line", askedVerdict(currentAsk) === "asked: first line");
ok("#11230: ordinary bus chatter is not asking", askDuringTurn([{ ts: 101, text: "progress" }], 100) === null);

const PROJ = "tt-ask", SESSION = `codex:${PROJ}`, CARD = 4401;

// The mock hub keeps card and event records so the runner observes both delivery checks.
const ORCH = `orch:${PROJ}`;
const messages = [];
const events = [];
let eventSeq = 0;
let nextId = 1, polls = 0;
const served = new Set();
const card = { id: CARD, project: PROJ, status: "doing", notes: [] };
const hub = http.createServer((req, res) => {
  let buf = ""; req.on("data", c => (buf += c));
  req.on("end", async () => {
    const u = new URL(req.url, "http://x"), P = u.pathname;
    const reply = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.method === "POST" && P === "/send") {
      let msg; try { msg = JSON.parse(buf); } catch { return reply({ ok: false }); }
      msg = { id: nextId++, ts: Date.now(), ...msg };
      messages.push(msg);
      events.push({ id: ++eventSeq, ts: msg.ts, type: "message", project: msg.project || "", by: msg.from || "" });
      const refs = [...new Set((String(msg.text || "").match(/#(\d{1,7})(?![0-9])/g) || []).map(s => Number(s.slice(1))))];
      if (msg.kind === "ask" && refs[0] === CARD && card.status !== "blocked") {
        card.status = "blocked"; card.notes.push({ by: msg.from, text: msg.text });
        events.push({ id: ++eventSeq, ts: msg.ts, type: "moved", project: PROJ, by: msg.from || "" });
      } else if (msg.re) {
        const opened = messages.find(m => m.id === Number(msg.re) && m.kind === "ask");
        if (opened && card.status === "blocked") {
          card.status = "doing"; card.notes.push({ by: msg.from, text: `answered: ${msg.text}` });
          events.push({ id: ++eventSeq, ts: msg.ts, type: "moved", project: PROJ, by: msg.from || "" });
        }
      }
      return reply({ ok: true, id: msg.id });
    }
    if (P === "/events") {
      const since = Number(u.searchParams.get("since") || 0);
      const by = u.searchParams.get("by") || "";
      const out = events.filter(e => e.id > since && (!by || e.by === by));
      return reply({ events: out, cursor: out.length ? out[out.length - 1].id : since, latest: eventSeq });
    }
    if (P === "/card") return reply({ task: card });
    if (P === "/card-move") { card.status = "testing"; return reply({ ok: true }); }
    if (P === "/contracts") {
      const session = u.searchParams.get("session");
      const mine = messages.filter(m => m.from === session && m.to && m.to !== "all" && m.kind !== "status");
      const contracts = mine.map(m => ({
        id: m.id, to: m.to, kind: m.kind, text: m.text, ts: m.ts,
        answered: messages.some(r => r.kind !== "ask" && Number(r.re) === m.id),
        disposition: "waiting",
      }));
      return reply({ session, contracts, abandonedContracts: [], supersededContracts: [], ackContracts: [] });
    }
    if (P === "/peers") return reply({ peers: [{ session: ORCH, project: PROJ, kind: "orch" }] });
    if (P === "/inbox") return reply({ messages: messages.filter(m => m.to === u.searchParams.get("session")), cursor: 0 });
    if (P === "/lessons") return reply({ lessons: [] });
    if (P === "/policy") return reply({ links: [] });
    if (P === "/poll") {
      polls++;
      const session = u.searchParams.get("session");
      // exactly once, like the real hub — anything the seat loses after this, it loses.
      for (let i = 0; i < 5; i++) {
        const out = messages.filter(m => !served.has(m.id) && m.from !== session && (m.to === session || m.to === "all"));
        if (out.length) {
          for (const m of out) served.add(m.id);
          return reply({ messages: out, cursor: out[out.length - 1].id });
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return reply({ messages: [], cursor: nextId - 1 });
    }
    return reply({ ok: true });
  });
});
await new Promise(r => hub.listen(0, "127.0.0.1", r));
const HUB = `http://127.0.0.1:${hub.address().port}`;
const post = (body) => fetch(`${HUB}/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(r => r.json());

// ---- harness: the REAL runner + a fake `codex` that asks on the contract turn ---------------
mkdirSync(".agent-bus-out", { recursive: true });
const work = mkdtempSync(join(process.cwd(), ".agent-bus-out", "tt-ask-"));
const HOME = join(work, "home");
mkdirSync(join(HOME, ".agent-bus"), { recursive: true });
const fakebin = join(work, "bin"); mkdirSync(fakebin, { recursive: true });
const LOGF = join(work, "turns.log"), RUNLOG = join(work, "runner.log"), ASKJS = join(work, "ask.mjs");
const PENDF = join(HOME, ".agent-bus", `pending-codex-${PROJ}.json`);
const LEDGER = join(HOME, ".agent-bus", "logs", `codex-${PROJ}.jsonl`);
writeFileSync(ASKJS, `const [hub, from, to, text, kind = "ask"] = process.argv.slice(2);
const r = await fetch(hub + "/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from, to, kind, text }) });
const j = await r.json();
console.log("ask sent, id", j.id);
`);
// Ask-only turns print below the substantive floor and change no files.
// Only their bus questions can count as delivery.
writeFileSync(join(fakebin, "codex"), `#!/bin/sh
P="$HOME/.agent-bus/turn-codex-${PROJ}.txt"
{ echo "===TURN==="; echo "ARGV: $*"; cat "$P"; } >> "${LOGF}"
if grep -q "NEW BUS MESSAGE" "$P"; then
  if grep -q "SECOND ANSWER:" "$P"; then
    node --input-type=module -e 'await fetch("${HUB}/card-move", { method: "POST" })'

    echo "the answer landed — DEPLOY_TARGET is staging; writing it into the release config now and closing the contract out exactly as the assigner specified"
    exit 0
  fi
  if grep -q "ANSWER:" "$P"; then
    node "${ASKJS}" "${HUB}" "${SESSION}" "owner@laptop" "❓ ask on #${CARD}: which region?" "message"
    exit 0
  fi
  node "${ASKJS}" "${HUB}" "${SESSION}" "owner@laptop" "❓ ask on #${CARD}: which value should DEPLOY_TARGET get? The contract does not say."
  echo "codex-drill: asked the assigner instead of inventing a value"
  exit 0
fi
echo "codex-drill: turn done"
exit 0
`);
chmodSync(join(fakebin, "codex"), 0o755);
const out = openSync(RUNLOG, "w");
const startRunner = () => reapOnExit(spawn("node", ["bin/crew-runner.mjs", "codex", work], {
  cwd: process.cwd(), stdio: ["ignore", out, out],
  env: drillEnv({ HOME, PATH: `${fakebin}:${process.env.PATH}`,
    RELAY_URL: HUB, RELAY_AGENT: "codex", RELAY_PROJECT: PROJ,
    TRANTOR_RETRY_MS: "800",
    CREW_KICKOFF: "say hi and end your turn" }),
}));
const runner = startRunner();
const until = (check, what, seat = runner) => whileRunning(seat, check, what, () => read(RUNLOG).slice(-4000));
const morePollsOf = (count) => morePolls(runner, () => polls, count);   // an empty poll is held 500 ms
let runnerExit = null;
runner.on("exit", (c) => { runnerExit = c; });

const turns = () => read(LOGF).split("===TURN===").filter(t => t.trim());
const wakeTurns = () => turns().filter(t => t.includes("NEW BUS MESSAGE"));
const ledger = () => read(LEDGER).split("\n").filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

// ---- act 1: boot + kickoff ------------------------------------------------------------------
await until(() => turns().length >= 1, "the kickoff turn");
ok("boot: the kickoff turn ran", turns().length >= 1);

// ---- act 2: a contract with a missing value arrives; the seat asks --------------------------
await post({ from: "owner@laptop", to: SESSION,
  text: `CONTRACT for you on #${CARD}: set DEPLOY_TARGET in the release config and ship it. (This contract deliberately omits the value.)` });
const askMsg = await until(() => messages.find(m => m.kind === "ask"), "the ask");
ok("the seat asked its assigner (kind:ask reached the hub)", !!askMsg);
await until(() => read(RUNLOG).includes("holding the contract"), "the runner to hold the contract");
await morePollsOf(1);   // back at the bus: pending file persisted, ledger row written

// ---- the held state --------------------------------------------------------------------------
ok("#7756: the card reads BLOCKED", card.status === "blocked", `status=${card.status}`);
ok("#7756: the card's note IS the question",
  card.notes.some(n => n.by === SESSION && n.text.includes("which value should DEPLOY_TARGET get")),
  JSON.stringify(card.notes));
ok("#7756: the asking turn invented no value — its only direct bus write is the ask",
  !messages.some(m => m.from === SESSION && m.to !== "all" && m.kind !== "ask"));
{
  const pend = (owed(PENDF) || {});
  ok("#7756: the pending wake is still HELD on disk (not consumed by the clean exit)",
    Array.isArray(pend.wake) && pend.wake.length === 1 && pend.wake[0].text.includes(`#${CARD}`),
    JSON.stringify(owed(PENDF)).slice(0, 200));
  ok("#7756: the held queue names the ask it waits on (restart keeps holding)",
    pend.ask === askMsg?.id && pend.askTo === "owner@laptop", `ask=${pend.ask} askTo=${pend.askTo}`);
}
ok("#7756: the ledger row for the asking turn reads outcome \`asked\`, not \`completed\`",
  ledger().some(r => r.outcome === "asked"),
  ledger().map(r => r.outcome).join(","));
// Asking must count even when stdout and the worktree contain no work.
{
  const askRow = ledger().find(r => r.outcome === "asked");
  ok("#7756: the asking turn counted as BUS ACTIVITY, not EMPTY (under the floor, no worktree change)",
    !!askRow && askRow.emptyTurn === false,
    JSON.stringify(ledger().map(r => ({ outcome: r.outcome, emptyTurn: r.emptyTurn }))));
  ok("#7756: no EMPTY notice went out for the asking turn",
    !messages.some(m => String(m.text || "").includes("EMPTY turn") && m.from === SESSION));
}
ok("#7756: no park, no failure notice — the failure ladder never saw the ask",
  !messages.some(m => /PARKED|FAILED|retrying in/.test(String(m.text || "")) && m.from === SESSION),
  messages.filter(m => m.from === SESSION).map(m => m.text).join(" | ").slice(0, 200));
ok("#7756: no premature \`✅ done\` was reported for the asking turn",
  !messages.some(m => String(m.text || "").startsWith("✅ done")));

// The ladder is 800ms here: seven polls take over 3s = ~4 rungs on which a regressed hold WOULD redeliver.
await morePollsOf(7);
ok("#7756: the held wake is NEVER redelivered while the answer is owed",
  wakeTurns().length === 1, `got ${wakeTurns().length} wake turn(s)`);
ok("#7756: deliveryFails never bumped (no REDELIVERY label, no retry notice)",
  !turns().some(t => t.includes("REDELIVERY")));
ok("#7756: the runner is still alive and polling (a park would have exited or announced)",
  runnerExit === null);

// ---- act 3: the assigner answers (re = the ask's id); the seat resumes -----------------------
await post({ from: "owner@laptop", to: SESSION, re: askMsg.id, text: "ANSWER: DEPLOY_TARGET is staging." });
await until(() => wakeTurns().length >= 2, "the resumed turn");
await until(() => ledger().filter(r => r.outcome === "asked").length === 2, "the second asked row");
await morePollsOf(1);

const resumed = wakeTurns()[1] || "";
ok("#7756: the answer releases the hold — the seat resumes with the SAME session (resume --last)",
  resumed.includes("resume --last"), resumed.split("\n")[1] || "");
ok("#7756: the resumed turn reads the ORIGINAL contract re-attached above the answer",
  resumed.includes(`#${CARD}`) && resumed.includes("ANSWER: DEPLOY_TARGET is staging"));
ok("#7756: the resume is not labelled a redelivery (the ladder was never involved)",
  !resumed.includes("REDELIVERY"));
ok("#7756: the card is DOING again once the answer lands", card.status === "doing", `status=${card.status}`);
const secondAsk = messages.find(m => m.from === SESSION && m.text.includes("which region?"));
await morePollsOf(7);
const askedRows = ledger().filter(r => r.outcome === "asked");
ok("#11230: two card-bound ask-only turns read asked", askedRows.length === 2 && askedRows.every(r => r.card === CARD));
ok("#11230: both verdicts label the first line of the question", askedRows.every(r => r.verdict.startsWith("asked: ")));
ok("#11230: two asks never park or report no-delivery", !messages.some(m => /PARKED|no commit, card/.test(m.text)) && !ledger().some(r => r.outcome === "no-delivery"));
ok("#11230: the plain question-mark bus ask holds without retry", wakeTurns().length === 2 && owed(PENDF).ask === secondAsk?.id);
await post({ from: `other:${PROJ}`, to: SESSION, text: "I can help." });
const queued = await until(() => read(RUNLOG).includes(`holding for the answer to ask #${secondAsk.id}`), "the runner to keep holding");
ok("#17107: an unrelated seat cannot release a device hold", queued && wakeTurns().length === 2);
await post({ from: ORCH, to: SESSION, re: askMsg.id, text: "SECOND ANSWER: use us-east." });
await until(() => messages.some(m => String(m.text || "").startsWith("✅ done")), "the done notice");
await morePollsOf(1);
ok("#17107: the project orchestrator releases a device hold even on a different thread", wakeTurns().length === 3);
ok("#7756: the queue is cleared once the resumed turn delivers", !owes(PENDF));
ok("#7756: the assigner gets the done notice only after the REAL work turn",
  messages.some(m => String(m.text || "").startsWith("✅ done")));

await stopRunner(runner);

// The poll cursor has already passed the answer. Restart must inspect the saved queue.
card.status = "doing";
const contract = { id: nextId++, ts: Date.now(), from: ORCH, to: SESSION, text: `Contract #${CARD} awaiting clarification` };
const pending = { cursor: nextId, ask: nextId++, askTo: "owner@laptop", wake: [contract] };
writeFileSync(PENDF, JSON.stringify(pending));
const before = wakeTurns().length;
const waiting = startRunner();
const held = await until(() => read(RUNLOG).includes(`resuming a held ask (#${pending.ask})`), "the restarted runner to resume the hold", waiting);
ok("#17107: the original orchestrator contract predates the ask and cannot release it", held && owed(PENDF).ask === pending.ask);
await stopRunner(waiting);
const answer = { ...contract, id: nextId++, re: contract.id, text: `Contract #${CARD} SECOND ANSWER: use us-east.` };
writeFileSync(PENDF, JSON.stringify({ ...pending, cursor: answer.id, wake: [contract, answer] }));
const restarted = startRunner();
await until(() => wakeTurns().length > before && !owes(PENDF), "the answered turn after the restart", restarted);
ok("#17107: a saved orchestrator reply releases the hold on restart", wakeTurns()[before]?.includes(answer.text) && !owes(PENDF));
await stopRunner(restarted);

// Exercise the MCP tool against the same hub with a Capture ticket filed by a device.
const seat = `seat:${PROJ}`, sender = `lead:${PROJ}`;
Object.assign(card, { source: "capture", by: "owner@laptop", assignee: seat });
const client = new Client({ name: "crew-ask", version: "1" });
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["mcp.mjs"], stderr: "pipe",
    env: drillEnv({ HOME, RELAY_URL: HUB, RELAY_SESSION: seat, RELAY_PROJECT: PROJ, TRANTOR_SEAT: "1" }) }));
  const ask = async () => {
    const result = await client.callTool({ name: "relay_ask", arguments: { card: CARD, question: "Which region?" } });
    if (result.isError) throw new Error(result.content[0].text);
    return messages.at(-1);
  };
  await post({ from: card.by, to: seat, text: `Contract #${CARD}` });
  ok("#17107: Capture device cannot receive crew asks", (await ask()).to === ORCH);
  delete card.source;
  ok("#17107: even without Capture metadata the fallback is the orchestrator", (await ask()).to === ORCH);
  card.source = "capture";
  await post({ from: ORCH, to: seat, text: `Contract #${CARD} initial` });
  const latest = await post({ from: sender, to: seat, re: 123, text: `Approved. Contract #${CARD} build` });
  await post({ from: ORCH, to: seat, text: `Contract #${CARD}0 unrelated` });
  await post({ from: card.by, to: seat, text: `Contract #${CARD} update` });
  const routed = await ask();
  ok("#17107: Capture ask threads to the latest direct contract for this card", routed.to === sender && routed.re === latest.id);
} finally { await client.close(); }
hub.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

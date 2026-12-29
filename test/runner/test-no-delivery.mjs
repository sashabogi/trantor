#!/usr/bin/env node
// #10197 no-delivery drill — a card-bound turn reads done only on delivery: a NEW commit since turn
// start, or the card moved to testing/done; the example-project-e specimen is NO-DELIVERY; a failed hub read
// keeps today's label. #11551: a card already at testing/done at turn start is delivered — a
// redelivered contract never parks; persona codex-2 running codex delivers normally.
import http from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execSync } from "node:child_process";
import { drillEnv } from "../drill-env.mjs";
import { spawnRunner, killRunner } from "../lib/runner-process.mjs";
import { whileRunning, morePolls } from "../lib/drill-waits.mjs";
import { noDeliveryVerdict } from "../../lib/classify-failure.mjs";
import { owes } from "../lib/seat-file.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`); cond ? pass++ : fail++; };
const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

console.log("# trantor no-delivery drill (#10197)");

// ---- unit: the verdict string ------------------------------------------------------------------
{
  ok("#10197: noDeliveryVerdict names the card, the gap and the status",
    noDeliveryVerdict(10491, "todo") === "classified no-delivery because exit 0 with no new commit and card #10491 still todo",
    noDeliveryVerdict(10491, "todo"));
}

// ---- mock hub: one direct contract bound to card #10491, a card store, and a /card read --------
const CARD = 10491;
const sends = [];
let eventSeq = 0;
let handed = 0;
let polls = 0;
let cardFail = false;
let followup = false;
let blockedFollowup = false;
const cards = new Map([[CARD, { id: CARD, status: "todo" }]]);
const MSG = { id: 7, from: "owner@laptop", to: "", text: `contract: work card #${CARD} — run the tests and gate output`, ts: Date.now() };
const hub = http.createServer((req, res) => {
  let buf = ""; req.on("data", c => (buf += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x"), P = u.pathname;
    const reply = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.method === "POST" && P === "/send") {
      try { sends.push(JSON.parse(buf)); eventSeq++; } catch {}
      return reply({ ok: true, id: sends.length });
    }
    if (req.method === "POST" && P === "/card-move") {
      try {
        const body = JSON.parse(buf);
        const t = cards.get(Number(body.id));
        if (t) {
          t.status = String(body.status || "todo");
          if (body.note) (t.log ||= []).push({ ts: Date.now(), by: body.by, text: body.note });
        }
        eventSeq++;
      } catch {}
      return reply({ ok: true });
    }
    if (P === "/card") {
      if (cardFail) { res.writeHead(500, { "content-type": "text/plain" }); return res.end("nope"); }
      const id = Number(u.searchParams.get("id") || 0);
      const t = cards.get(id);
      return reply({ ok: true, task: t ? { ...t } : null });
    }
    if (P === "/events") {
      const since = Number(u.searchParams.get("since") || 0);
      return reply({ events: eventSeq > since ? [{ id: eventSeq, ts: Date.now(), type: "message", project: "", by: "owner@laptop" }] : [], cursor: eventSeq, latest: eventSeq });
    }
    if (P === "/contracts") return reply({ contracts: [] });
    if (P === "/inbox") return reply({ messages: [], cursor: 0 });
    if (P === "/lessons") return reply({ lessons: [] });
    if (P === "/policy") return reply({ links: [], autonomy: { "*": 1 } });
    if (P === "/poll") {
      polls++;
      if (handed === 0) { handed = 1; return reply({ messages: [{ ...MSG, to: u.searchParams.get("session") }], cursor: 1 }); }
      if (blockedFollowup && handed === 1 && sends.some(s => /✅ done on/.test(s.text || ""))) {
        handed++;
        return reply({ messages: [{ ...MSG, id: 8, to: u.searchParams.get("session"), text: `card #${CARD}: dependency update; add a new blocked note` }], cursor: 8 });
      }
      if (followup && handed === 1 && sends.some(s => /⚠ no commit, card/.test(s.text || ""))) {
        handed++;
        return reply({ messages: [{ ...MSG, id: 8, to: u.searchParams.get("session"),
          text: `card #${CARD}: second contract — commit the fix now` }], cursor: 8 });
      }
      return setTimeout(() => reply({ messages: [], cursor: 1 }), 250);
    }
    return reply({ ok: true });
  });
});
await new Promise(r => hub.listen(0, "127.0.0.1", r));
const HUB = `http://127.0.0.1:${hub.address().port}`;

// ---- harness: the REAL runner + a fake `codex`. example-project-e: exit 0, prose, touches NOTHING; commit:
// ships a git commit; movetesting: moves card #10491 to testing mid-turn; shipall: both;
// alreadytesting/alreadydone: the card STARTS at testing/done and the contract gets prose only.
// `persona` spawns codex-2 running the codex CLI (the #11551 split); a commit moves HEAD.
async function drill(mode, { failCard = false, persona = "codex", until } = {}) {
  sends.length = 0; eventSeq = 0; handed = 0; cardFail = failCard;
  followup = mode === "followup";
  blockedFollowup = mode === "blocked";
  const startStatus = mode === "alreadytesting" ? "testing" : mode === "alreadydone" ? "done"
    : mode === "staleblocked" ? "blocked" : "todo";
  cards.set(CARD, { id: CARD, status: startStatus,
    log: [{ ts: Date.now() - 60000, by: "codex:tt-nodelivery", text: "old dependency" }] });
  const root = mkdtempSync(join(tmpdir(), "tt-nodelivery-"));
  const HOME = join(root, "home");
  const REPO = join(root, "repo");
  const BUS = join(HOME, ".agent-bus");
  mkdirSync(BUS, { recursive: true });
  writeFileSync(join(BUS, "config.json"), JSON.stringify({ machineLabel: "fixture-host" }));
  mkdirSync(REPO, { recursive: true });
  const g = (args) => execSync(`git ${args}`, { cwd: REPO, stdio: "ignore" });
  g("init -q -b main");
  writeFileSync(join(REPO, "seed.txt"), "seed\n");
  g("add -A");
  g("-c user.name=d -c user.email=d@d commit -qm init");
  // This case tests the END-of-turn read, so an explicit base allows the turn to start.
  // Unavailable base notes are covered by test-card-base-alignment.
  MSG.text = `contract: work card #${CARD} — run the tests and gate output${failCard
    ? `\nbase: ${execSync("git rev-parse HEAD", { cwd: REPO, encoding: "utf8" }).trim()}` : ""}`;
  const fakebin = join(root, "bin"); mkdirSync(fakebin, { recursive: true });
  const LOGF = join(root, "turns.log"), CNTF = join(root, "count");
  const PROJ = "tt-nodelivery";
  writeFileSync(join(fakebin, "codex"), `#!/bin/sh
P="$HOME/.agent-bus/turn-${persona}-${PROJ}.txt"
{ echo "===TURN==="; cat "$P"; } >> "${LOGF}"
if grep -q "NEW BUS MESSAGE" "$P"; then
  n=$(cat "${CNTF}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${CNTF}"
  if [ "${mode}" = "commit" ] || [ "${mode}" = "shipall" ] || { [ "${mode}" = "followup" ] && [ "$n" -gt 1 ]; }; then
    echo "shipped $n" > "shipped-$n.txt"
    git add -A && git -c user.name=d -c user.email=d@d commit -qm "w$n"
  fi
  if [ "${mode}" = "movetesting" ] || [ "${mode}" = "shipall" ]; then
    node --input-type=module -e "await fetch(process.env.RELAY_URL + '/card-move', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project: '${PROJ}', id: ${CARD}, status: 'testing' }) })" || true
  fi
  if [ "${mode}" = "blocked" ]; then
    node --input-type=module -e "await fetch(process.env.RELAY_URL + '/card-move', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: ${CARD}, status: 'blocked', by: process.env.RELAY_SESSION, note: 'waiting for dependency $n' }) })"
  fi
  echo "The gate passed on eab5766: 92 wake-policy assertions green, slop-gate clean, and the"
  echo "worktree holds only the two committed files. Nothing else moved during the turn, so"
  echo "the contract is satisfied and the card can move to testing with the counts attached."
fi
echo "OpenAI Codex v2.3.4"
echo "--------"
echo "workdir: $PWD"
echo "model: drill-1"
echo "session: tt-1234"
echo "tokens used: 1,337"
exit 0
`);
  chmodSync(join(fakebin, "codex"), 0o755);
  const PENDF = join(BUS, `pending-${persona}-${PROJ}.json`);
  const JSONL = join(BUS, "logs", `${persona}-${PROJ}.jsonl`);   // telemetry is PERSONA-keyed (#11551)
  // HOME must go through drillEnv so AGENT_BUS_DIR follows this scenario, not the suite home.
  const runnerEnv = drillEnv({ HOME, RELAY_HOST_ID: "fixture-host", TRANTOR_NO_DESKTOP_NOTIFY: "1" });
  if (persona !== "codex") runnerEnv.CREW_PERSONA = persona;   // the #11551 label/persona split
  const runner = spawnRunner(["bin/crew-runner.mjs", "codex", REPO], {
    cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"],
    env: { ...runnerEnv, HOME, PATH: `${fakebin}:${process.env.PATH}`,
      RELAY_URL: HUB, RELAY_AGENT: "codex", RELAY_PROJECT: PROJ,
      TRANTOR_RETRY_MS: followup ? "60000" : "1200", CREW_KICKOFF: "say hi and end your turn" },
  });
  let runnerOutput = "";
  const capture = chunk => { runnerOutput = (runnerOutput + chunk).slice(-16000); };
  runner.stdout.on("data", capture);
  runner.stderr.on("data", capture);
  const observe = () => {
    const turns = read(LOGF).split("===TURN===").filter(t => t.trim());
    const rows = read(JSONL).split("\n").filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return {}; } });
    return {
      turns, wakeTurns: turns.filter(t => t.includes("NEW BUS MESSAGE")), rows, handed,
      sends: [...sends], pendingLeft: owes(PENDF),
      card: cards.get(CARD),
    };
  };
  const detail = () => {
    const r = observe();
    return `${mode}: ${JSON.stringify({ wakeTurns: r.wakeTurns.length, handed: r.handed, pendingLeft: r.pendingLeft, rows: directRows(r) })}\n${runnerOutput}`;
  };
  // #14794: each scenario names its terminal evidence. Six polls of 250 ms outlast the 1200 ms retry of an owed wake.
  try {
    await whileRunning(runner, () => until(observe()), "terminal evidence", detail);
    await morePolls(runner, () => polls, observe().pendingLeft ? 6 : 2, detail);
  } catch (error) {
    hub.close();
    throw error;
  } finally {
    await killRunner(runner);
  }
  return observe();
}

const directRows = r => r.rows.filter(x => /^direct message(?: \(redelivery\))?$/.test(x.trigger));
const completed = r => r.wakeTurns.length === 1 && !r.pendingLeft
  && r.sends.some(s => s.to === "owner@laptop" && /✅ done on/.test(s.text || ""))
  && directRows(r).length === 1 && directRows(r)[0].outcome === "completed";
const parkedNoDelivery = r => r.wakeTurns.length === 2 && r.pendingLeft
  && r.sends.some(s => s.to === "all" && /PARKED/.test(s.text || "") && /no-delivery/.test(s.text || ""))
  && directRows(r).length === 2 && directRows(r).every(x => x.outcome === "no-delivery");

// ---- drill 1: the example-project-e shape — exit 0, output, no commit, card still todo -> NO-DELIVERY -------
console.log("\n## the example-project-e shape is no-delivery");
{
  const r = await drill("example-project-e", { until: r => parkedNoDelivery(r) && r.handed === 1
    && r.sends.some(s => s.to === "owner@laptop" && /⚠ no commit, card #10491 still todo/.test(s.text || "")) });
  ok("#10197: the no-delivery contract is attempted exactly twice, then parked — no third attempt",
    r.wakeTurns.length === 2, `got ${r.wakeTurns.length} wake turn(s)`);
  ok("#10197: the hub handed the message out ONCE — the second attempt is the runner's own queue",
    r.handed === 1, `handed ${r.handed}`);
  const warns = r.sends.filter(s => s.to === "owner@laptop" && /⚠ no commit, card #10491 still todo/.test(s.text || ""));
  ok("#10197: the assigner hears '⚠ no commit, card #10491 still todo', once",
    warns.length === 1, `${warns.length} notice(s): ${warns.map(s => String(s.text).slice(0, 120)).join(" | ")}`);
  ok("#10197: no done receipt went out for a no-delivery turn",
    !r.sends.some(s => s.to === "owner@laptop" && /✅ done on/.test(s.text || "")));
  ok("#10197: the wake is NOT consumed — the queue file survives the park", r.pendingLeft);
  const parks = r.sends.filter(s => s.to === "all" && /PARKED/.test(s.text || ""));
  ok("#10197: the second no-delivery attempt PARKS the seat, naming no-delivery",
    parks.length === 1 && /no-delivery/.test(parks[0].text || ""),
    parks[0] && String(parks[0].text).slice(0, 140));
  const row = r.rows.find(x => x.trigger === "direct message");
  ok("#10197: the telemetry row binds the contract's card",
    row && row.card === CARD, JSON.stringify(row && { card: row.card }));
  ok("#10197: the ledger row reads outcome no-delivery",
    row && row.outcome === "no-delivery", JSON.stringify(row && { outcome: row.outcome, verdict: row.verdict }));
  ok("#10197: the verdict names the gap — no new commit, card still todo",
    row && /no-delivery/.test(row.verdict || "") && /still todo/.test(row.verdict || ""),
    row && row.verdict);
}

console.log("\n## a second contract on the same card wakes before the no-delivery retry");
{
  const r = await drill("followup", { until: r => {
    const wakes = directRows(r);
    return r.handed === 2 && r.wakeTurns.length === 2 && !r.pendingLeft && wakes.length === 2
      && wakes[0].outcome === "no-delivery" && wakes[1].outcome === "completed"
      && r.sends.some(s => s.to === "owner@laptop" && /✅ done on/.test(s.text || ""));
  } });
  const wakes = r.rows.filter(x => x.trigger === "direct message");
  ok("#10197: both same-card contracts get a turn before the 60s retry", r.handed === 2 && r.wakeTurns.length === 2);
  ok("#10197: first contract records no-delivery and second delivers",
    wakes.length === 2 && wakes[0].outcome === "no-delivery" && wakes[1].outcome === "completed"
    && wakes.every(x => x.card === CARD));
  ok("#10197: the second turn sees both the owed contract and the new instruction",
    r.wakeTurns[1]?.includes(MSG.text) && r.wakeTurns[1]?.includes("second contract — commit the fix now"));
  ok("#10197: follow-up delivery clears the owed queue", !r.pendingLeft);
  ok("#10197: no no-delivery park suppresses the follow-up", !r.sends.some(s => /PARKED/.test(s.text || "")));
}

// ---- drill 2: a committed turn reads done ------------------------------------------------------
console.log("\n## a new commit is delivery");
{
  const r = await drill("commit", { until: completed });
  ok("#10197: a turn that ships a commit completes and consumes the wake",
    r.wakeTurns.length === 1, `got ${r.wakeTurns.length} wake turn(s)`);
  ok("#10197: the assigner hears done", r.sends.some(s => s.to === "owner@laptop" && /✅ done on/.test(s.text || "")));
  ok("#10197: no no-delivery notice for a committing turn",
    !r.sends.some(s => /no commit, card/.test(s.text || "")));
  ok("#10197: the queue is cleared once the turn delivered", !r.pendingLeft);
  const row = r.rows.find(x => x.trigger === "direct message");
  ok("#10197: telemetry outcome completed", row && row.outcome === "completed", JSON.stringify(row && { outcome: row.outcome }));
}

// ---- drill 3: a card moved to testing reads done -----------------------------------------------
console.log("\n## a card move is delivery");
{
  const r = await drill("movetesting", { until: r => completed(r) && r.card?.status === "testing" });
  ok("#10197: the fake moved the card to testing", r.card && r.card.status === "testing", r.card && r.card.status);
  ok("#10197: a turn that moves its card to testing completes and consumes the wake",
    r.wakeTurns.length === 1, `got ${r.wakeTurns.length} wake turn(s)`);
  ok("#10197: the assigner hears done, not no-delivery",
    r.sends.some(s => s.to === "owner@laptop" && /✅ done on/.test(s.text || ""))
    && !r.sends.some(s => /no commit, card/.test(s.text || "")));
  ok("#10197: the queue is cleared", !r.pendingLeft);
  const row = r.rows.find(x => x.trigger === "direct message");
  ok("#10197: telemetry outcome completed", row && row.outcome === "completed", JSON.stringify(row && { outcome: row.outcome }));
}

// ---- drill 4: a failed hub read keeps today's label --------------------------------------------
console.log("\n## a failed hub read stands down");
{
  const r = await drill("example-project-e", { failCard: true, until: completed });
  ok("#10197: with /card failing the turn still reads done — never no-delivery on a dead read",
    r.wakeTurns.length === 1 && r.sends.some(s => s.to === "owner@laptop" && /✅ done on/.test(s.text || "")),
    `wakeTurns ${r.wakeTurns.length}`);
  ok("#10197: no no-delivery notice went out on a dead read",
    !r.sends.some(s => /no commit, card/.test(s.text || "")));
  ok("#10197: the queue is cleared (today's label = done)", !r.pendingLeft);
  const row = r.rows.find(x => x.trigger === "direct message");
  ok("#10197: telemetry outcome completed, not no-delivery",
    row && row.outcome === "completed", JSON.stringify(row && { outcome: row.outcome, verdict: row.verdict }));
}

console.log("\n## blocked transitions and renewed notes deliver and allow dependency wakes");
{
  const r = await drill("blocked", { until: r => r.handed === 2 && r.wakeTurns.length === 2
    && !r.pendingLeft && directRows(r).length === 2 && directRows(r).every(x => x.outcome === "blocked") });
  const rows = r.rows.filter(x => x.trigger === "direct message");
  ok("#11352: dependency message wakes the already-blocked seat", r.handed === 2 && r.wakeTurns.length === 2);
  ok("#11352: both blocked turns deliver with the note label", rows.length === 2
    && rows.every((row, i) => row.outcome === "blocked" && row.verdict === `blocked: waiting for dependency ${i + 1}`));
  ok("#11352: neither turn parks or leaves an owed queue", !r.pendingLeft && !r.sends.some(s => /PARKED|no commit, card/.test(s.text || "")));
}
{
  const r = await drill("staleblocked", { until: parkedNoDelivery });
  ok("#11352: an unchanged old blocked card still parks for no delivery",
    r.rows.some(row => row.outcome === "no-delivery") && r.sends.some(s => /PARKED/.test(s.text || "")));
}

// ---- drill 5 (#11551): persona codex-2 running the codex CLI — the label/persona split ---------
// The incident: fcaa7e2 shipped and #11546 reached testing in an EARLIER turn; the redelivered
// contract then got two exit-0 "no code changes" turns and the seat was PARKED for delivered work.
console.log("\n## #11551: a runner persona differing from the agent label delivers normally");
{
  const r = await drill("shipall", { persona: "codex-2", until: completed });
  ok("#11551: codex-2 running codex commits and moves its card with a single wake turn",
    r.wakeTurns.length === 1, `got ${r.wakeTurns.length} wake turn(s)`);
  ok("#11551: the assigner hears done, never 'no commit, card'",
    r.sends.some(s => s.to === "owner@laptop" && /✅ done on/.test(s.text || ""))
    && !r.sends.some(s => /no commit, card|PARKED/.test(s.text || "")));
  ok("#11551: the wake is consumed", !r.pendingLeft);
  const row = r.rows.find(x => x.trigger === "direct message");
  ok("#11551: telemetry outcome completed", row && row.outcome === "completed",
    JSON.stringify(row && { outcome: row.outcome, verdict: row.verdict }));
}

console.log("\n## #11551: a redelivered contract on an already-delivered card is not no-delivery");
{
  const r = await drill("alreadytesting", { persona: "codex-2", until: completed });
  ok("#11551: the card was at testing BEFORE the turn and the turn shipped nothing new",
    r.wakeTurns.length === 1, `got ${r.wakeTurns.length} wake turn(s)`);
  ok("#11551: the turn reads completed, not no-delivery",
    r.sends.some(s => s.to === "owner@laptop" && /✅ done on/.test(s.text || ""))
    && !r.sends.some(s => /no commit, card/.test(s.text || "")));
  ok("#11551: no park follows for already-shipped work", !r.sends.some(s => /PARKED/.test(s.text || "")));
  ok("#11551: the queue is cleared — the redelivery consumed the wake", !r.pendingLeft);
  const row = r.rows.find(x => x.trigger === "direct message");
  ok("#11551: telemetry outcome completed, not no-delivery", row && row.outcome === "completed",
    JSON.stringify(row && { outcome: row.outcome, verdict: row.verdict }));
}
{
  const r = await drill("alreadydone", { persona: "codex-2", until: completed });
  const row = r.rows.find(x => x.trigger === "direct message");
  ok("#11551: the same holds for a card already at done (the specimen's last turn read 'still done')",
    r.wakeTurns.length === 1 && row && row.outcome === "completed"
    && !r.sends.some(s => /no commit, card|PARKED/.test(s.text || "")),
    JSON.stringify({ wakeTurns: r.wakeTurns.length, outcome: row && row.outcome }));
}
hub.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

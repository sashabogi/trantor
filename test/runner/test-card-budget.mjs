#!/usr/bin/env node
// #11559 drills - the seat fleet's runaway context: (1) the OPENCODE_CONFIG_CONTENT compaction block
// builder (default, off, custom, invalid); (2) end-to-end: a card crossing
// TRANTOR_CARD_TOKEN_BUDGET alerts once, its further contracts buy no CLI turn, another card runs.
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, mkdirSync, existsSync, openSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execSync } from "node:child_process";
import { drillEnv } from "../drill-env.mjs";
import { whileRunning, morePolls, stopRunner } from "../lib/drill-waits.mjs";
import { ocCompactionContent, ocCompactionLogLine, reservedForContext } from "../../lib/seat-compaction.mjs";
import { contextWindow } from "../../lib/model-catalog.mjs";
let pass = 0, fail = 0;
const ok = (name, cond, extra) => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`); cond ? pass++ : fail++; };
const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
// Scratch under the repo's gitignored .agent-bus-out, not the shared tmpdir: a FAIL leaves the
// runner log and fixture world inspectable instead of auto-cleaned.
const SCRATCH = join(process.cwd(), ".agent-bus-out", "11559-fixtures");
mkdirSync(SCRATCH, { recursive: true });

console.log("# trantor card-budget + compaction drills (#11559)");

// ---- unit: the compaction content builder ------------------------------------------------------
{
  const d = JSON.parse(ocCompactionContent({}));
  ok("#11559: default arms the opencode compaction block", d.compaction && d.compaction.auto === true
    && d.compaction.prune === true && d.compaction.tail_turns === 4 && d.compaction.reserved === 64000
    && d.compaction.preserve_recent_tokens === 24000, ocCompactionContent({}));
  ok("#11559: TRANTOR_OC_COMPACTION=off injects nothing", ocCompactionContent({ TRANTOR_OC_COMPACTION: "off" }) === "");
  const c = JSON.parse(ocCompactionContent({ TRANTOR_OC_COMPACTION: '{"auto":true,"reserved":900000}' }));
  ok("#11559: custom JSON wraps as { compaction }", c.compaction && c.compaction.reserved === 900000 && c.compaction.auto === true);
  ok("#11559: invalid JSON injects nothing", ocCompactionContent({ TRANTOR_OC_COMPACTION: "{nope" }) === "");
  ok("#11559: a non-object JSON injects nothing", ocCompactionContent({ TRANTOR_OC_COMPACTION: "[1,2]" }) === "");
  // #11559 follow-up: opencode has NO absolute-threshold knob (trigger = window − reserved:
  // opencode.ai/config.json additionalProperties:false; calculateCeiling in core compaction.ts),
  // so reserved is sized from the model's catalog window: window − 100K, floored at 64K.
  ok("#11559: reservedForContext sizes window−100K with a 64K floor",
    reservedForContext(1_000_000) === 900_000 && reservedForContext(200_000) === 100_000
    && reservedForContext(164_000) === 64_000 && reservedForContext(100_000) === 64_000,
    JSON.stringify([1_000_000, 200_000, 164_000, 100_000].map(reservedForContext)));
  ok("#11559: reservedForContext rejects unknown/invalid windows",
    reservedForContext(undefined) === undefined && reservedForContext(0) === undefined
    && reservedForContext(NaN) === undefined);
  const mw = JSON.parse(ocCompactionContent({}, 1_000_000));
  ok("#11559: a 1M window arms reserved 900000 — auto-compact fires near 100K",
    mw.compaction.reserved === 900_000 && mw.compaction.auto === true && mw.compaction.tail_turns === 4,
    ocCompactionContent({}, 1_000_000));
  ok("#11559: small and unknown windows keep the 64K floor",
    JSON.parse(ocCompactionContent({}, 120_000)).compaction.reserved === 64_000
    && JSON.parse(ocCompactionContent({})).compaction.reserved === 64_000);
  const cw = JSON.parse(ocCompactionContent({ TRANTOR_OC_COMPACTION: '{"reserved":123}' }, 1_000_000));
  ok("#11559: custom TRANTOR_OC_COMPACTION wins verbatim even with a window", cw.compaction.reserved === 123);
  ok("#11559: the log line states the computed trigger",
    ocCompactionLogLine(1_000_000).includes("reserved=900000") && ocCompactionLogLine(1_000_000).includes("100000")
    && ocCompactionLogLine(undefined).includes("floor"), ocCompactionLogLine(1_000_000));
  ok("#11559: contextWindow reads the catalog entry, rejects uncatalogued/invalid",
    contextWindow("qwen/deepseek-v4-pro", { models: { "qwen/deepseek-v4-pro": { context: 1000000 } } }) === 1_000_000
    && contextWindow("nope", { models: {} }) === undefined
    && contextWindow("bad", { models: { bad: { context: 0 } } }) === undefined);
}

// ---- E2E: the budget pause, scoped to the card --------------------------------------------------
const CARDA = 9001, CARDB = 9002;
const sends = [];
let eventSeq = 0, handed = 0, polls = 0;
const cards = new Map([
  [CARDA, { id: CARDA, status: "doing", title: "long card" }],
  [CARDB, { id: CARDB, status: "todo", title: "other card" }],
]);
const hub = http.createServer((req, res) => {
  let buf = ""; req.on("data", c => (buf += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x"), P = u.pathname;
    const reply = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.method === "POST" && P === "/send") {
      try { sends.push(JSON.parse(buf)); eventSeq++; } catch {}
      return reply({ ok: true, id: sends.length });
    }
    if (P === "/card") {
      const t = cards.get(Number(u.searchParams.get("id") || 0));
      return reply({ ok: true, task: t ? { ...t } : null });
    }
    if (P === "/events") return reply({ events: [], cursor: eventSeq, latest: eventSeq });
    if (P === "/contracts") return reply({ contracts: [] });
    if (P === "/inbox") return reply({ messages: [], cursor: 0 });
    if (P === "/lessons") return reply({ lessons: [] });
    if (P === "/policy") return reply({ links: [], autonomy: { "*": 1 } });
    if (P === "/peers") return reply({ peers: [{ session: "orch-host:tt-budget", project: "tt-budget", kind: "orch", online: true, lastSeen: Date.now() }] });
    if (P === "/peer") return reply({ deliveredUpTo: 0 });
    if (P === "/poll") {
      polls++;
      const budgetAlerted = sends.some(s => /hit its token budget/.test(s.text || ""));
      if (handed === 0) { handed = 1; return reply({ messages: [{ id: 11, from: "owner@laptop", to: u.searchParams.get("session"), text: `contract: work card #${CARDA} for a long stretch`, ts: Date.now() }], cursor: 1 }); }
      if (handed === 1 && budgetAlerted) {
        handed = 2;
        return reply({ messages: [{ id: 12, from: "owner@laptop", to: u.searchParams.get("session"), text: `card #${CARDA}: one more step please`, ts: Date.now() }], cursor: 2 });
      }
      if (handed === 2 && budgetAlerted) {
        handed = 3;
        return reply({ messages: [{ id: 13, from: "owner@laptop", to: u.searchParams.get("session"), text: `contract: work card #${CARDB} instead`, ts: Date.now() }], cursor: 3 });
      }
      return setTimeout(() => reply({ messages: [], cursor: eventSeq }), 250);
    }
    return reply({ ok: true });
  });
});
await new Promise(r => hub.listen(0, "127.0.0.1", r));

{
  console.log("\n## a card past its token budget pauses, alerts once, and frees the next card");
  const root = mkdtempSync(join(SCRATCH, "tt-budget-"));
  const HOME = join(root, "home");
  const REPO = join(root, "repo");
  const BUS = join(HOME, ".agent-bus");
  mkdirSync(BUS, { recursive: true });
  mkdirSync(REPO, { recursive: true });
  mkdirSync(join(HOME, ".xdg"), { recursive: true });
  const g = (args) => execSync(`git ${args}`, { cwd: REPO, stdio: "ignore" });
  g("init -q -b main");
  writeFileSync(join(REPO, "seed.txt"), "seed\n");
  g("add -A");
  g("-c user.name=d -c user.email=d@d commit -qm init");
  const fakebin = join(root, "bin"); mkdirSync(fakebin, { recursive: true });
  const LOGF = join(root, "turns.log"), ENVF = join(root, "env-dump");
  const PROJ = "tt-budget";
  writeFileSync(join(fakebin, "codex"), `#!/bin/sh
P="$HOME/.agent-bus/turn-codex-${PROJ}.txt"
{ echo "===TURN==="; cat "$P"; } >> "${LOGF}"
echo "OpenAI Codex v2.3.4"
echo "tokens used: 5,000"
exit 0
`);
  writeFileSync(join(fakebin, "opencode"), `#!/bin/sh
env | grep '^OPENCODE_CONFIG_CONTENT=' > "${ENVF}" 2>/dev/null || true
: > "${ENVF}.done"
echo "tokens used: 1"
exit 0
`);
  chmodSync(join(fakebin, "codex"), 0o755);
  chmodSync(join(fakebin, "opencode"), 0o755);
  const HUBADDR = `http://127.0.0.1:${hub.address().port}`;
  const RUNLOG = openSync(join(root, "runner.log"), "a");
  const runner = spawn("node", ["bin/crew-runner.mjs", "codex", REPO], {
    cwd: process.cwd(), stdio: ["ignore", RUNLOG, RUNLOG],
    env: { ...drillEnv({ TRANTOR_NO_DESKTOP_NOTIFY: "1" }), HOME, XDG_DATA_HOME: join(HOME, ".xdg"),
      PATH: `${fakebin}:${process.env.PATH}`, RELAY_URL: HUBADDR, RELAY_AGENT: "codex", RELAY_PROJECT: PROJ,
      TRANTOR_CARD_TOKEN_BUDGET: "4000", TRANTOR_RETRY_MS: "1200", CREW_KICKOFF: "say hi and end your turn" },
  });
  const wakeTurns = () => read(LOGF).split("===TURN===").filter(t => t.includes("NEW BUS MESSAGE"));
  const alertsFor = (card) => sends.filter(s => String(s.text || "").includes(`#${card}`) && /hit its token budget/.test(s.text || ""));
  const runnerLog = () => read(join(root, "runner.log"));
  await whileRunning(runner, () => handed === 3 && wakeTurns().length >= 2 && alertsFor(CARDB).length >= 2,
    "both turns and card B's budget alerts", runnerLog);
  await morePolls(runner, () => polls, 6, runnerLog);
  await stopRunner(runner);
  const rlog = runnerLog();
  const turns = wakeTurns();
  // The fake burns 5,000 tokens on EVERY turn, so card B crossing its own budget on its first
  // (and only) turn is CORRECT — each card carries its own counter. Scope the assertions to
  // card A: one alert pair (assigner + the orchestrator row, parkSeat's dual-send pattern),
  // and the paused card's redelivery never minting a second pair.
  const budgetSendsA = alertsFor(CARDA);
  ok("#11559: exactly ONE budget alert reached the assigner for card A",
    budgetSendsA.filter(s => s.to === "owner@laptop").length === 1,
    JSON.stringify(budgetSendsA.map(s => ({ to: s.to, text: String(s.text).slice(0, 70) }))));
  ok("#11559: the orchestrator row also heard card A's alert once",
    budgetSendsA.filter(s => s.to !== "owner@laptop").length === 1,
    JSON.stringify(budgetSendsA.map(s => s.to)));
  ok("#11559: the alert names the card and both token numbers",
    budgetSendsA[0] && budgetSendsA[0].text.includes(`#${CARDA}`) && budgetSendsA[0].text.includes("5000") && budgetSendsA[0].text.includes("4000"),
    budgetSendsA[0] && budgetSendsA[0].text);
  // #15653: `trantor up codex` allocates a new seat and never released this one; the card move does.
  ok("#11559/#15653: the alert names the card move as the release", budgetSendsA[0] && /until the card moves/.test(budgetSendsA[0].text)
    && budgetSendsA[0].text.includes(`relay_task_move ${CARDA} doing`) && !/trantor up/.test(budgetSendsA[0].text), budgetSendsA[0] && budgetSendsA[0].text);
  ok("#11559: card A got exactly one turn — the second contract bought no CLI session; card B's did",
    turns.length === 2
    && turns[0].includes(`FRESH SESSION for card #${CARDA}`)
    && turns[1].includes(`FRESH SESSION for card #${CARDB}`),
    `turn markers: [${turns.map(t => (t.match(/FRESH SESSION for card #(\d+)/) || [])[1] || "?").join(", ")}]\n          runner log tail: ${rlog.split("\n").slice(-6).join(" | ")}`);
  ok("#11559: the paused card's redelivery never re-alerts", budgetSendsA.length === 2,
    `${budgetSendsA.length} card-A budget send(s)`);
}

console.log("\n## #11559: an opencode-family seat spawns with the compaction config injected");
{
  const root = mkdtempSync(join(SCRATCH, "tt-occompact-"));
  const HOME = join(root, "home");
  const REPO = join(root, "repo");
  mkdirSync(join(HOME, ".agent-bus"), { recursive: true });
  mkdirSync(join(HOME, ".xdg"), { recursive: true });
  mkdirSync(REPO, { recursive: true });
  const g = (args) => execSync(`git ${args}`, { cwd: REPO, stdio: "ignore" });
  g("init -q -b main");
  writeFileSync(join(REPO, "seed.txt"), "seed\n");
  g("add -A");
  g("-c user.name=d -c user.email=d@d commit -qm init");
  const fakebin = join(root, "bin"); mkdirSync(fakebin, { recursive: true });
  const ENVF = join(root, "env-dump");
  const PROJ = "tt-occompact";
  writeFileSync(join(fakebin, "opencode"), `#!/bin/sh
env | grep '^OPENCODE_CONFIG_CONTENT=' > "${ENVF}" 2>/dev/null || true
: > "${ENVF}.done"
echo "tokens used: 1"
exit 0
`);
  chmodSync(join(fakebin, "opencode"), 0o755);
  const runner = spawn("node", ["bin/crew-runner.mjs", "opencode", REPO], {
    cwd: process.cwd(), stdio: "ignore",
    env: { ...drillEnv({ TRANTOR_NO_DESKTOP_NOTIFY: "1" }), HOME, XDG_DATA_HOME: join(HOME, ".xdg"),
      PATH: `${fakebin}:${process.env.PATH}`, RELAY_URL: `http://127.0.0.1:${hub.address().port}`,
      RELAY_AGENT: "opencode", RELAY_PROJECT: PROJ, CREW_KICKOFF: "say hi and end your turn",
      // HERMETIC: a suite run from inside a crew seat inherits that seat's CREW_MODEL — pin the
      // no-model case explicitly, the floor default is what this block drills.
      CREW_MODEL: "" },
  });
  await whileRunning(runner, () => existsSync(`${ENVF}.done`), "the fake CLI to dump its environment");
  await stopRunner(runner);
  const dumped = read(ENVF);
  ok("#11559: the pinned seat's spawn carries OPENCODE_CONFIG_CONTENT with the compaction block",
    dumped.includes("OPENCODE_CONFIG_CONTENT=") && dumped.includes('"compaction"') && dumped.includes('"reserved":64000'),
    dumped.slice(0, 160));
}
console.log("\n## #11559 follow-up: the seat model's catalog window sizes the injected reserved (1M → compact near 100K)");
{
  const root = mkdtempSync(join(SCRATCH, "tt-ocwindow-"));
  const HOME = join(root, "home");
  const REPO = join(root, "repo");
  mkdirSync(join(HOME, ".agent-bus"), { recursive: true });
  mkdirSync(join(HOME, ".xdg"), { recursive: true });
  mkdirSync(REPO, { recursive: true });
  const g = (args) => execSync(`git ${args}`, { cwd: REPO, stdio: "ignore" });
  g("init -q -b main");
  writeFileSync(join(REPO, "seed.txt"), "seed\n");
  g("add -A");
  g("-c user.name=d -c user.email=d@d commit -qm init");
  const fakebin = join(root, "bin"); mkdirSync(fakebin, { recursive: true });
  const ENVF = join(root, "env-dump");
  const PROJ = "tt-ocwindow";
  writeFileSync(join(fakebin, "opencode"), `#!/bin/sh
env | grep '^OPENCODE_CONFIG_CONTENT=' > "${ENVF}" 2>/dev/null || true
: > "${ENVF}.done"
echo "tokens used: 1"
exit 0
`);
  chmodSync(join(fakebin, "opencode"), 0o755);
  const runner = spawn("node", ["bin/crew-runner.mjs", "opencode", REPO], {
    cwd: process.cwd(), stdio: "ignore",
    env: { ...drillEnv({ TRANTOR_NO_DESKTOP_NOTIFY: "1" }), HOME, XDG_DATA_HOME: join(HOME, ".xdg"),
      PATH: `${fakebin}:${process.env.PATH}`, RELAY_URL: `http://127.0.0.1:${hub.address().port}`,
      RELAY_AGENT: "opencode", RELAY_PROJECT: PROJ, CREW_KICKOFF: "say hi and end your turn",
      CREW_MODEL: "deepseek/deepseek-v4-pro" },
  });
  await whileRunning(runner, () => existsSync(`${ENVF}.done`), "the fake CLI to dump its environment");
  await stopRunner(runner);
  const dumped = read(ENVF);
  ok("#11559: CREW_MODEL 1M → the spawn's block carries reserved 900000 (compacts near 100K)",
    dumped.includes("OPENCODE_CONFIG_CONTENT=") && dumped.includes('"reserved":900000'),
    dumped.slice(0, 200) || "(env dump empty)");
}
hub.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

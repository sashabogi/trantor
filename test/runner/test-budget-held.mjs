#!/usr/bin/env node
// #15653 on the real runner against a fake hub (isolated HOME and project): a held contract earns one
// bus line, a re-move of the card releases the SAME seat, and the status row says held meanwhile.
import http from "node:http";
import { spawn, execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { drillEnv } from "../drill-env.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`); cond ? pass++ : fail++; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
const until = async (cond, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (cond()) return true; await sleep(100); } return cond(); };
const SCRATCH = join(process.cwd(), ".agent-bus-out", "15653-fixtures");
mkdirSync(SCRATCH, { recursive: true });

console.log("# budget-held seat is visible and releasable (#15653)");

const CARD = 9101, OWNER = "owner@laptop";
const sends = [], registers = [], events = [];
let eventSeq = 100, handed = 0;
const card = { id: CARD, status: "doing", title: "long card" };
const hub = http.createServer((req, res) => {
  let buf = ""; req.on("data", c => (buf += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x"), P = u.pathname;
    const reply = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    let body = {}; try { body = JSON.parse(buf || "{}"); } catch {}
    if (req.method === "POST" && P === "/send") { sends.push(body); return reply({ ok: true, id: sends.length }); }
    if (req.method === "POST" && P === "/register") { registers.push(body); return reply({ ok: true }); }
    if (req.method === "POST" && P === "/task/update") {
      events.push({ id: ++eventSeq, type: "updated", taskId: body.id, by: body.by || "", ts: Date.now() });
      return reply({ ok: true });
    }
    if (P === "/card") return reply({ ok: true, task: Number(u.searchParams.get("id")) === CARD ? { ...card } : null, events: events.slice(), messages: [] });
    if (P === "/events") return reply({ events: [], cursor: 0, latest: 0 });
    if (P === "/contracts") return reply({ contracts: [] });
    if (P === "/inbox") return reply({ messages: [], cursor: 0 });
    if (P === "/lessons") return reply({ lessons: [] });
    if (P === "/policy") return reply({ links: [], autonomy: { "*": 1 } });
    if (P === "/peers") return reply({ peers: [{ session: "orch-host:tt-held", project: "tt-held", kind: "orch", online: true, lastSeen: Date.now() }] });
    if (P === "/peer") return reply({ deliveredUpTo: 0 });
    if (P === "/poll") {
      const session = u.searchParams.get("session");
      const alerted = sends.some(s => /hit its token budget/.test(s.text || ""));
      if (handed === 0) { handed = 1; return reply({ messages: [{ id: 11, from: OWNER, to: session, text: `contract: work card #${CARD} for a long stretch`, ts: Date.now() }], cursor: 1 }); }
      if (handed === 1 && alerted) { handed = 2; return reply({ messages: [{ id: 12, from: OWNER, to: session, text: `card #${CARD}: next step please`, ts: Date.now() }], cursor: 2 }); }
      return setTimeout(() => reply({ messages: [], cursor: 2 }), 200);
    }
    return reply({ ok: true });
  });
});
await new Promise(r => hub.listen(0, "127.0.0.1", r));

const root = mkdtempSync(join(SCRATCH, "tt-held-"));
const HOME = join(root, "home"), REPO = join(root, "repo");
mkdirSync(join(HOME, ".agent-bus"), { recursive: true });
mkdirSync(join(HOME, ".xdg"), { recursive: true });
mkdirSync(REPO, { recursive: true });
const g = (args) => execSync(`git ${args}`, { cwd: REPO, stdio: "ignore" });
g("init -q -b main");
writeFileSync(join(REPO, "seed.txt"), "seed\n");
g("add -A");
g("-c user.name=d -c user.email=d@d commit -qm init");
const fakebin = join(root, "bin"); mkdirSync(fakebin, { recursive: true });
const LOGF = join(root, "turns.log"), PROJ = "tt-held";
writeFileSync(join(fakebin, "codex"), `#!/bin/sh
P="$HOME/.agent-bus/turn-codex-${PROJ}.txt"
{ echo "===TURN==="; cat "$P"; } >> "${LOGF}"
echo "OpenAI Codex v2.3.4"
echo "tokens used: 5,000"
exit 0
`);
chmodSync(join(fakebin, "codex"), 0o755);
const RUNLOG = openSync(join(root, "runner.log"), "a");
const runner = spawn("node", ["bin/crew-runner.mjs", "codex", REPO], {
  cwd: process.cwd(), stdio: ["ignore", RUNLOG, RUNLOG],
  env: { ...drillEnv({ HOME, TRANTOR_NO_DESKTOP_NOTIFY: "1" }), XDG_DATA_HOME: join(HOME, ".xdg"),
    PATH: `${fakebin}:${process.env.PATH}`, RELAY_URL: `http://127.0.0.1:${hub.address().port}`, RELAY_AGENT: "codex", RELAY_PROJECT: PROJ,
    TRANTOR_CARD_TOKEN_BUDGET: "4000", TRANTOR_RETRY_MS: "1200", TRANTOR_BUDGET_RETRY_MS: "1500", TRANTOR_BUDGET_PROBE_MS: "1000",
    CREW_KICKOFF: "say hi and end your turn", CREW_MODEL: "" },
});
const turns = () => read(LOGF).split("===TURN===").filter(t => t.includes("NEW BUS MESSAGE"));
const held = () => sends.filter(s => /is HELD/.test(s.text || ""));
try {
  await until(() => handed === 2, 20000);
  await until(() => held().length >= 2, 8000);
  await sleep(4500);   // three redeliveries of the same held batch at TRANTOR_BUDGET_RETRY_MS
  const rlog = read(join(root, "runner.log"));
  const burn = sends.find(s => /hit its token budget/.test(s.text || ""));
  ok("#15653 (0): the held contract reached the assigner as ONE bus line", held().filter(s => s.to === OWNER).length === 1,
    `${held().filter(s => s.to === OWNER).length} held line(s) to the assigner; runner log tail: ${rlog.split("\n").slice(-5).join(" | ")}`);
  ok("#15653 (0): the orchestrator row heard it once too", held().filter(s => s.to !== OWNER).length === 1, JSON.stringify(held().map(s => s.to)));
  ok("#15653 (0): redelivery of the same batch repeated the terminal line, not the bus line",
    (rlog.match(/queued — #9101 is over its token budget/g) || []).length >= 2, `${(rlog.match(/queued — #9101/g) || []).length} queued line(s)`);
  ok("#15653 (2): the notice names the card move as the release, never `trantor up`",
    held().every(s => s.text.includes(`relay_task_move ${CARD} doing`) && !/trantor up/.test(s.text))
    && burn && burn.text.includes(`relay_task_move ${CARD} doing`) && !/trantor up/.test(burn.text), held()[0]?.text);
  ok("#15653 (3): the seat's status row says held while it waits",
    registers.some(r => r.phase === "held" && /^held · #9101/.test(r.status || "")), JSON.stringify(registers.slice(-3).map(r => [r.phase, r.status])));
  ok("#15653: nothing ran for the held card before the move", turns().length === 1, `${turns().length} turn(s)`);

  // (1)+(2): the orchestrator re-moves the card to the status it already has. The hub records an
  // `updated` event carrying that status (hub/routes/cards.mjs); the card's status does not change.
  events.push({ id: ++eventSeq, type: "updated", status: "doing", taskId: CARD, by: OWNER, ts: Date.now() });
  const released = await until(() => turns().length === 2, 8000);
  const after = read(join(root, "runner.log"));
  ok("#15653 (1): re-moving the card to doing releases the pause and the next step runs",
    released && turns()[1].includes("next step please"), after.split("\n").slice(-5).join(" | "));
  const boots = (after.match(/long-polling the bus as /g) || []).length;
  ok("#15653 (2): the SAME seat took the turn (the one runner, never restarted, no new seat)",
    runner.exitCode === null && boots === 1, `exit ${runner.exitCode}, ${boots} boot line(s)`);
  ok("#15653 (1): the runner says the move lifted it", /#9101 moved \(now doing\) — token-budget pause lifted/.test(after));
} finally {
  runner.kill("SIGKILL");
  await sleep(150);
  hub.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

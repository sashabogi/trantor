#!/usr/bin/env node
// #14847 drill on the REAL runner (mock hub, fake CLI): no flag = full RULES + lessons and no `contract`
// key; TRANTOR_LEAN_CONTRACT = leanRules(...) and `contract: "lean"`; a list naming only the twin stays
// full; TRANTOR_SEAT_TIMEOUTS moves this seat's box and the cut row records the clocks.
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { drillEnv } from "../drill-env.mjs";
import { leanRules, seatRules } from "../../bin/crew-payload.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`); cond ? pass++ : fail++; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

console.log("# lean seat contract drill (#14847)");

const W = mkdtempSync(join(tmpdir(), "tt-lean-"));
const REPO = join(W, "work");
const git = (cwd, args) => execFileSync("git", ["-c", "user.name=drill", "-c", "user.email=drill@x", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
mkdirSync(REPO); git(REPO, ["init", "-q", "-b", "main"]);
writeFileSync(join(REPO, "a.txt"), "c0\n");
git(REPO, ["add", "a.txt"]); git(REPO, ["commit", "-q", "-m", "c0"]);

const LESSON = "Write to the EXACT filename in your contract; drill lesson 14847.";
let queued = [], served = 0;
const hub = http.createServer((req, res) => {
  let buf = ""; req.on("data", c => (buf += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x"), P = u.pathname;
    const reply = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (P === "/inbox") return reply({ messages: [], cursor: 0 });
    if (P === "/lessons") return reply({ lessons: [{ id: 1, scope: "global", text: LESSON }] });
    if (P === "/policy") return reply({ links: [], autonomy: { "*": 1 } });
    if (P === "/send") return reply({ ok: true, id: 1 });
    if (P === "/poll") {
      if (served++ === 0 && queued.length) {
        return reply({ messages: queued.map((m, i) => ({ id: i + 1, ts: Date.now(), to: u.searchParams.get("session"), from: "owner@laptop", ...m })), cursor: 1 });
      }
      return setTimeout(() => reply({ messages: [], cursor: 1 }), 250);
    }
    return reply({ ok: true });
  });
});
await new Promise(r => hub.listen(0, "127.0.0.1", r));
const HUB = `http://127.0.0.1:${hub.address().port}`;
const PROJ = "tt-lean";

async function drill(extraEnv, { slowCard = "" } = {}) {
  queued = [{ text: "contract: card #7101, build the thing" }]; served = 0;
  const HOME = join(W, `home-${Date.now()}`);
  mkdirSync(join(HOME, ".agent-bus"), { recursive: true });
  const fakebin = join(HOME, "bin"); mkdirSync(fakebin, { recursive: true });
  const LOGF = join(HOME, "turns.log");
  // The fake seat logs every prompt it is handed; on the slow arm it sits on the contract turn so
  // the box has to end it.
  writeFileSync(join(fakebin, "codex"), `#!/bin/sh
P="$HOME/.agent-bus/turn-codex-${PROJ}.txt"
{ echo "===TURN==="; cat "$P"; } >> "${LOGF}"
${slowCard ? `grep -q "${slowCard}" "$P" && grep -q "NEW BUS MESSAGE" "$P" && sleep 20` : ""}
echo "codex-drill: turn done"
exit 0
`);
  chmodSync(join(fakebin, "codex"), 0o755);
  const env = { ...drillEnv(), HOME, PATH: `${fakebin}:${process.env.PATH}`,
    RELAY_URL: HUB, RELAY_AGENT: "codex", RELAY_PROJECT: PROJ, CREW_KICKOFF: "say hi and end your turn", ...extraEnv };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  const runner = spawn("node", ["bin/crew-runner.mjs", "codex", REPO], { cwd: process.cwd(), stdio: "ignore", env });
  let turns = [], rows = [];
  // #17919: poll for the wake's persisted row, allowing slow machines up to 60s to start and finish.
  const deadline = Date.now() + 60000;
  while (true) {
    turns = read(LOGF).split("===TURN===").filter(t => t.trim());
    rows = read(join(HOME, ".agent-bus", "logs", `codex-${PROJ}.jsonl`)).split("\n").filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(r => r && r.turn);
    const wakeIndex = turns.findIndex(t => t.includes("NEW BUS MESSAGE"));
    if (wakeIndex >= 0 && rows.some(row => row.turn === wakeIndex + 1 && (!slowCard || row.cut === true))) break;
    if (Date.now() >= deadline) {
      ok("the wake turn and its expected row arrive within 60s", false, JSON.stringify({ turns: turns.length, rows }));
      break;
    }
    await sleep(100);
  }
  if (runner.exitCode === null && runner.signalCode === null) {
    const stopped = new Promise(resolve => runner.once("exit", resolve));
    runner.kill("SIGKILL"); await stopped;
  }
  return { turns, wake: turns.find(t => t.includes("NEW BUS MESSAGE")) || "", rows };
}

const TURN_DIR_RE = /working in (\S+)\. A runner/;
const OFF = { TRANTOR_LEAN_CONTRACT: undefined, TRANTOR_SEAT_TIMEOUTS: undefined };

console.log("\n## no flag: the full contract");
{
  const r = await drill(OFF);
  ok("the contract buys a wake turn", !!r.wake, `${r.turns.length} turn(s)`);
  const dir = r.wake.match(/build from (\S+) with absolute paths/)?.[1] || "";
  ok("the wake carries exactly the full seatRules(seat)", !!dir && r.wake.includes(seatRules({ session: "codex:tt-lean", turnDir: dir, proj: PROJ })), r.wake.slice(0, 300));
  ok("the wake carries the lessons block", r.wake.includes("LESSONS from previous crews") && r.wake.includes(LESSON));
  ok("no lean text", !r.wake.includes("Nothing else is decided for you"));
  ok("the turn rows carry no contract or clocks key", r.rows.length > 0 && r.rows.every(row => !("contract" in row) && !("clocks" in row)), JSON.stringify(r.rows.map(x => Object.keys(x))));
}

console.log("\n## TRANTOR_LEAN_CONTRACT=1: the lean contract");
{
  // CREW_KICKOFF unset so the runner's own KICKOFF (which embeds the seat rules) is what boots it.
  const r = await drill({ ...OFF, TRANTOR_LEAN_CONTRACT: "1", CREW_KICKOFF: undefined });
  ok("the contract buys a wake turn", !!r.wake, `${r.turns.length} turn(s)`);
  const dir = r.wake.match(TURN_DIR_RE)?.[1] || "";
  const expected = leanRules({ session: "codex:tt-lean", turnDir: dir, proj: PROJ });
  ok("the wake carries exactly leanRules(seat)", !!dir && r.wake.includes(expected), r.wake.slice(0, 400));
  ok("the full RULES are gone", !r.wake.includes("Rules: you are codex:tt-lean") && !r.wake.includes("Path discipline"));
  ok("the lessons block is gone", !r.wake.includes("LESSONS from previous crews") && !r.wake.includes(LESSON));
  ok("the task itself still rides: the wake text and the end-your-turn tail", r.wake.includes("contract: card #7101, build the thing") && r.wake.includes("Act on what's addressed to you, then end your turn."));
  ok("the kickoff turn is lean too", (r.turns[0] || "").includes("Nothing else is decided for you") && !(r.turns[0] || "").includes("Path discipline"));
  ok("every turn row says contract: lean", r.rows.length > 0 && r.rows.every(row => row.contract === "lean"), JSON.stringify(r.rows.map(x => x.contract)));
}

console.log("\n## a list naming only the twin leaves this seat on the full contract");
{
  const r = await drill({ ...OFF, TRANTOR_LEAN_CONTRACT: "codex-2,glm" });
  ok("this seat keeps the full RULES and the lessons", r.wake.includes("Path discipline") && r.wake.includes(LESSON) && !r.wake.includes("Nothing else is decided for you"), r.wake.slice(0, 200));
  ok("its rows carry no contract key", r.rows.length > 0 && r.rows.every(row => !("contract" in row)));
}

console.log("\n## TRANTOR_SEAT_TIMEOUTS moves this seat's box");
{
  const clocks = { turnMaxMs: 2000, ceilingMs: 2000 };
  const r = await drill({ ...OFF, TRANTOR_SEAT_TIMEOUTS: JSON.stringify({ codex: clocks }) }, { slowCard: "#7101" });
  // The fake seat sleeps 20s on the contract turn; only the per-seat 2s box can end it with a
  // duration under 10s (the default box is 20 minutes), regardless of the polling deadline.
  // The deadline is kept in whole seconds, so the box may end up to a second early.
  const cut = r.rows.find(row => row.cut === true && row.outcome === "cut");
  ok("the contract turn is cut at the per-seat 2s box, not the 20m default", !!cut && cut.duration_ms >= 1000 && cut.duration_ms < 10000, JSON.stringify(r.rows.map(x => ({ outcome: x.outcome, cut: x.cut, ms: x.duration_ms }))));
  ok("the row records the clocks it ran under", !!cut && cut.clocks?.turnMaxMs === 2000 && cut.clocks?.ceilingMs === 2000 && cut.clocks?.watchdogMs === 600000, JSON.stringify(cut?.clocks));
}

hub.close();
rmSync(W, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

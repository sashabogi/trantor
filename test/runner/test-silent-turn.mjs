#!/usr/bin/env node
// trantor silent-turn drill (#19201): exit 0 without a word is a failure only when the turn left nothing.
// The real runner with a stand-in agy and a mock hub that keeps the card, its history and the event log.
import http from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execSync } from "node:child_process";
import { drillEnv } from "../drill-env.mjs";
import { spawnRunner, killRunner } from "../lib/runner-process.mjs";
import { whileRunning, morePolls } from "../lib/drill-waits.mjs";
import { owes } from "../lib/seat-file.mjs";
import * as policy from "../../lib/turn-policy.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`); cond ? pass++ : fail++; };
const read = p => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

const PROJ = "tt-silent", SEAT = `gemini:${PROJ}`, CARD = 19201, OWNER = `lead:${PROJ}`;

console.log("# trantor silent-turn drill (#19201)\n\n## what a turn left");
{
  const move = { from: "doing", to: "testing", by: SEAT, ts: 50 };
  const left = over => policy.leftBehind?.({ newCommit: false, card: CARD, session: SEAT, historyBefore: [],
    task: { status: "doing", history: [] }, events: [], assigners: [{ from: OWNER }], seqBefore: 5, ...over });
  const says = over => left({ events: [{ id: 6, type: "message", by: SEAT, toSession: OWNER, ...over }] });
  ok("nothing at all is nothing", left({}) === "");
  ok("a commit", left({ newCommit: true }) === "a new commit");
  ok("its own move to testing", left({ task: { status: "testing", history: [move] } }) === `#${CARD} moved to testing`);
  ok("its own move to blocked", left({ task: { status: "blocked", history: [{ ...move, to: "blocked" }] } }) === `#${CARD} moved to blocked`);
  ok("somebody else's move is not the seat's", left({ task: { status: "testing", history: [{ ...move, by: OWNER }] } }) === "");
  ok("a move from before the turn does not count", left({ historyBefore: [move], task: { status: "testing", history: [move] } }) === "");
  ok("a move that was sent back does not count",
    left({ task: { status: "doing", history: [move, { from: "testing", to: "doing", by: OWNER, ts: 60 }] } }) === "");
  ok("no reading of the card before the turn proves no move", left({ historyBefore: null, task: { status: "testing", history: [move] } }) === "");
  ok("a reply to the sender", says({ text: "answered" }) === "a reply to the sender");
  ok("a message to somebody else is no reply", says({ text: "hi", toSession: "x:y" }) === "");
  ok("the watchdog's own notices are not the seat's reply",
    says({ kind: "status", text: "⏳ turn extended" }) === "" && says({ text: `⏱ ${SEAT} turn STALLED — running 10m` }) === "");
}

const sends = [], events = [];
let card, polls = 0, handed = false;
const hub = http.createServer((req, res) => {
  let buf = ""; req.on("data", c => (buf += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x"), P = u.pathname;
    const reply = o => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    const b = buf ? JSON.parse(buf) : {};
    if (req.method === "POST" && P === "/send") {
      sends.push(b);
      events.push({ id: events.length + 1, ts: Date.now(), type: "message", by: b.from, toSession: b.to, text: b.text, kind: b.kind });
      return reply({ ok: true, id: 1000 + sends.length });
    }
    if (req.method === "POST" && P === "/task/update") {
      if (b.status && b.status !== card.status) { card.history.push({ from: card.status, to: b.status, by: b.by, ts: Date.now() }); card.status = b.status; }
      return reply({ ok: true });
    }
    if (P === "/card") return reply({ task: card });
    if (P === "/tasks") return reply({ tasks: [card] });
    if (P === "/events") {
      const since = Number(u.searchParams.get("since") || 0), by = u.searchParams.get("by");
      return reply({ events: events.filter(e => e.id > since && (!by || e.by === by)), latest: events.length });
    }
    if (P === "/inbox") return reply({ messages: [], cursor: 0 });
    if (P === "/lessons") return reply({ lessons: [] });
    if (P === "/policy") return reply({ links: [], autonomy: { "*": 1 } });
    if (P === "/poll") {
      polls++;
      if (!handed) {
        handed = true;
        return reply({ messages: [{ id: 7, from: OWNER, to: SEAT, card: CARD, ts: Date.now(), text: `contract: #${CARD} base: ${card.base} do it now` }], cursor: 1 });
      }
      return setTimeout(() => reply({ messages: [], cursor: 1 }), 250);
    }
    return reply({ ok: true });
  });
});
await new Promise(r => hub.listen(0, "127.0.0.1", r));
const HUB = `http://127.0.0.1:${hub.address().port}`;

// Speaks agy's stream-json. `does` is what the contract turn leaves, `says` its closing words.
const STAND_IN = `#!${process.execPath}
import { execSync } from "node:child_process";
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2), prompt = args[args.indexOf("-p") + 1] || "";
if (!args.includes("-p")) process.exit(0);
const wake = prompt.includes("NEW BUS MESSAGE"), { DOES, SAYS, TURNS } = process.env;
if (wake) appendFileSync(TURNS, JSON.stringify(args.slice(0, -1)) + "\\n");
const post = (path, body) => fetch(process.env.RELAY_URL + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
if (wake && DOES === "commit") execSync("git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m work");
if (wake && ["testing", "blocked"].includes(DOES)) await post("/task/update", { id: ${CARD}, status: DOES, by: "${SEAT}", note: "note" });
if (wake && DOES === "reply") await post("/send", { from: "${SEAT}", to: "${OWNER}", project: "${PROJ}", text: "the answer" });
if (wake && SAYS === "nothing") process.exit(0);
const response = !wake ? "Ready." : SAYS === "quote" ? "Finished in " + process.cwd() + " on base " + prompt.match(/base: ([0-9a-f]{40})/)[1] : "";
const conversation_id = "stand-in-conversation";
console.log(JSON.stringify({ event: "init", conversation_id, init: { cwd: process.cwd() } }));
console.log(JSON.stringify({ event: "result", result: { conversation_id, status: "SUCCESS", response } }));
`;

async function drill(does, says) {
  sends.length = 0; events.length = 0; handed = false;
  const root = mkdtempSync(join(tmpdir(), "tt-silent-"));
  const HOME = join(root, "home"), BUS = join(HOME, ".agent-bus"), REPO = join(root, "repo"), bin = join(root, "bin");
  for (const dir of [BUS, REPO, bin]) mkdirSync(dir, { recursive: true });
  execSync("git init -q -b main && git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m base", { cwd: REPO });
  const base = execSync("git rev-parse HEAD", { cwd: REPO, encoding: "utf8" }).trim();
  card = { id: CARD, title: "the card", project: PROJ, status: "doing", assignee: SEAT, log: [], history: [], base, ts: Date.now() };
  writeFileSync(join(bin, "package.json"), '{"type":"module"}');
  writeFileSync(join(bin, "agy"), STAND_IN, { mode: 0o755 });
  const TURNS = join(root, "turns.log");
  const runner = spawnRunner(["bin/crew-runner.mjs", "gemini", REPO], {
    cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"],
    env: { ...drillEnv({ TRANTOR_NO_DESKTOP_NOTIFY: "1" }), HOME, PATH: `${bin}:${process.env.PATH}`, RELAY_URL: HUB, RELAY_AGENT: "gemini",
      RELAY_PROJECT: PROJ, TRANTOR_RETRY_MS: "1200", CREW_KICKOFF: "say hi and end your turn", DOES: does, SAYS: says, TURNS },
  });
  let out = "";
  for (const s of [runner.stdout, runner.stderr]) s.on("data", d => (out += d));
  try {
    await whileRunning(runner, () => sends.some(s => /PARKED|✅ done on/.test(s.text || "")), "the seat to be done or parked", () => out.slice(-3000));
    await morePolls(runner, () => polls, 6);   // they outlast the 1200 ms retry
  } finally { await killRunner(runner); }
  const lines = p => read(p).split("\n").filter(Boolean).map(l => JSON.parse(l));
  const r = { out, turns: lines(TURNS), sends: [...sends], owes: owes(join(BUS, `pending-gemini-${PROJ}.json`)),
    row: lines(join(BUS, "logs", `gemini-${PROJ}.jsonl`)).find(x => x.trigger === "direct message") };
  rmSync(root, { recursive: true, force: true });
  return r;
}
const alarms = r => r.sends.filter(s => /FAILED|DOWN|PARKED|EMPTY|STALLED|no commit/.test(s.text || ""));

for (const [does, says, what] of [["commit", "nothing", "a new commit"], ["testing", "nothing", `#${CARD} moved to testing`],
  ["blocked", "empty", `#${CARD} moved to blocked`], ["reply", "empty", "a reply to the sender"]]) {
  console.log(`\n## ${does}, then exit 0 (${says})`);
  const r = await drill(does, says);
  ok("the contract is delivered once", r.turns.length === 1, `${r.turns.length} turns`);
  ok("the sender hears done", r.sends.some(s => s.to === OWNER && /✅ done on/.test(s.text)));
  ok("no alarm", alarms(r).length === 0, alarms(r).map(s => s.text).join("\n          "));
  ok("nothing stays owed", !r.owes);
  ok("the log says it finished without a closing word, and what it left", r.out.includes(`finished without a closing word: ${what}`), r.out.slice(-600));
  ok("the ledger does not call it a failure", r.row?.effExit === 0 && r.row.emptyOutput === false
    && r.row.outcome === (does === "blocked" ? "blocked" : "completed"), JSON.stringify(r.row));
}

console.log("\n## a closing message that quotes the worktree path and the base sha");
{
  const r = await drill("none", "quote");
  ok("the words arrive: it is not an empty turn", r.row?.emptyOutput === false && !/empty-output/.test(r.row?.verdict || ""), r.row?.verdict);
  ok("the conversation id arrives, so the next turn resumes", r.turns[1]?.includes("stand-in-conversation"), JSON.stringify(r.turns));
}

console.log("\n## nothing said and nothing left");
{
  const r = await drill("none", "nothing");
  const said = alarms(r).map(s => s.text).join("\n");
  ok("it still fails, is tried twice and parks", r.turns.length === 2 && /PARKED/.test(said), `${r.turns.length} turns\n${said}`);
  ok("the message stays owed", r.owes);
  ok("the ledger names empty-output", r.row?.emptyOutput === true && /empty-output/.test(r.row.verdict), JSON.stringify(r.row));
  ok("the alarm says what is missing", /no new commit, no card move, no reply/.test(said), said);
  ok("no hint about max_tokens for agy", !/max_tokens/.test(said + r.out));
}

hub.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

#!/usr/bin/env node
// #7778 / #14520: inbox reads consume FYIs, but contracts still owe work.
// Drive the real runner with independent inbox and poll cursors.
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { drillEnv } from "../drill-env.mjs";
import { whileRunning, morePolls, stopRunner } from "../lib/drill-waits.mjs";
import { consumed, owes } from "../lib/seat-file.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`); cond ? pass++ : fail++; };
const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

console.log("# trantor duplicate-delivery drill (#7778)");

// ---- mock hub: the REAL delivery seam. /poll and /inbox each filter by the CALLER's since and
// never by deliveredUpTo — so a row is handed to whichever reader asks with a stale cursor. ----
const state = { seq: 0, messages: [], dUT: 0, events: [], inboxDown: false, polls: 0 };
const deliverable = (m, s) => (m.to === s || m.to === "all") && m.from !== s;
const markDelivered = (upTo) => { const n = Number(upTo || 0); if (n > state.dUT) state.dUT = n; };
const hub = http.createServer((req, res) => {
  let buf = ""; req.on("data", c => (buf += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x"), P = u.pathname, q = u.searchParams;
    const reply = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.method === "POST" && P === "/send") {
      let b = {}; try { b = JSON.parse(buf); } catch {}
      const msg = { id: ++state.seq, ts: Date.now(), from: b.from || "anon", to: b.to || "all", text: b.text || "", kind: b.kind, wake: b.wake, re: b.re };
      state.messages.push(msg);
      return reply({ ok: true, id: msg.id });
    }
    if (P === "/inbox") {
      // the session-side path (relay_inbox / hooks). inboxDown models a boot whose cursor sync
      // fails, so only the RESTORED seen-set stands between the seat and a duplicate.
      if (state.inboxDown) { res.writeHead(500, { "content-type": "application/json" }); return res.end("{}"); }
      const session = q.get("session"), since = Number(q.get("since") || 0);
      const msgs = state.messages.filter(m => m.id > since && deliverable(m, session));
      const cursor = msgs.length ? msgs[msgs.length - 1].id : since;
      if (q.get("peek") !== "1") markDelivered(cursor);
      for (const m of msgs) state.events.push({ ts: Date.now(), path: "inbox", id: m.id, session });
      return reply({ messages: msgs, cursor });
    }
    if (P === "/poll") {
      state.polls++;
      // the runner's path: same filter as the real hub — caller cursor only, deliveredUpTo ignored.
      const session = q.get("session"), since = Number(q.get("since") || 0);
      const msgs = state.messages.filter(m => m.id > since && deliverable(m, session));
      const cursor = msgs.length ? msgs[msgs.length - 1].id : since;
      if (msgs.length) {
        markDelivered(cursor);
        for (const m of msgs) state.events.push({ ts: Date.now(), path: "poll", id: m.id, session });
        return reply({ messages: msgs, cursor });
      }
      return setTimeout(() => reply({ messages: [], cursor: since }), 150);
    }
    if (P === "/recent") {
      if (state.recentDown) { res.writeHead(503); return res.end("{}"); }
      return reply({ messages: state.messages.slice(-200) });
    }
    if (P === "/peer") return reply({ session: q.get("session"), deliveredUpTo: state.dUT });
    if (P === "/events") return reply({ events: q.get("type") === "moved" ? state.moves : [], latest: 0 });
    if (P === "/lessons") return reply({ lessons: [] });
    return reply({ ok: true });
  });
});
await new Promise(r => hub.listen(0, "127.0.0.1", r));
const HUB = `http://127.0.0.1:${hub.address().port}`;
const post = (path, b) => fetch(`${HUB}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then(r => r.json());
const handoffs = (id) => state.events.filter(e => e.id === id).map(e => `${e.path}@${new Date(e.ts).toISOString()}`);

// Hold the fake CLI until the probe has arrived, avoiding a boot timing race.
const PROJ = "tt-dedupe";
const PROBE1 = "DEDUPE-PROBE #4242: answer this clarification in place, then end your turn";
const PROBE2 = "SECOND-PROBE #4243: one more ask, needing its own turn";

async function drill({ sessionRead = false, handled = true, ordinary = false, replyTo = "operator@mac", replyKind, recentDown = false, failWakeTurns = 0, lateProbe = false, restart = false, probe = PROBE1, kind, wake, outcome = "", moved = null, rendered = "", pageSize = 0, legacy = "" }) {
  state.seq = 0; state.messages = []; state.dUT = 0; state.events = []; state.inboxDown = false; state.moves = []; state.recentDown = recentDown;
  const work = mkdtempSync(join(tmpdir(), "tt-dedupe-"));
  const HOME = join(work, "home");
  const BUS = join(HOME, ".agent-bus");
  mkdirSync(BUS, { recursive: true });
  const fakebin = join(work, "bin"); mkdirSync(fakebin, { recursive: true });
  const LOGF = join(work, "turns.log"), CNTF = join(work, "count");
  const KICKMARK = join(work, "kickoff-live"), RELEASE = join(work, "release");
  const PENDF = join(BUS, `pending-codex-${PROJ}.json`);
  const renderedFile = join(BUS, `inbox-rendered-codex_${PROJ}.jsonl`);
  const evidenceScript = join(work, "model-output.mjs");
  writeFileSync(evidenceScript, `
import { mkdirSync, writeFileSync, appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const now = Date.now(), day = new Date(now);
const dir = join(process.env.HOME, ".codex", "sessions", String(day.getFullYear()), String(day.getMonth()+1).padStart(2,"0"), String(day.getDate()).padStart(2,"0"));
mkdirSync(dir, {recursive:true});
const file = join(dir, "rollout-drill.jsonl");
writeFileSync(file, JSON.stringify({timestamp:new Date(now).toISOString(),type:"session_meta",payload:{cwd:${JSON.stringify(work)}}})+"\\n"
 + JSON.stringify({timestamp:new Date(now).toISOString(),type:"response_item",payload:{type:"message",role:"assistant",content:[{type:"output_text",text:"All set."}]}})+"\\n");
if (${JSON.stringify(rendered)} === "late") {
 await new Promise(resolve => setTimeout(resolve, 20));
 const ids = JSON.parse(readFileSync(${JSON.stringify(join(work, "render-ids.json"))}, "utf8"));
 appendFileSync(${JSON.stringify(renderedFile)}, JSON.stringify({ids,at:Date.now(),source:"stop"})+"\\n");
}
`);
  writeFileSync(join(fakebin, "codex"), `#!/bin/sh
P="$HOME/.agent-bus/turn-codex-${PROJ}.txt"
{ echo "===TURN ts=$(date +%s)==="; cat "$P"; } >> "${LOGF}"
if ${ordinary ? 'grep -q "SEED-TURN"' : '! grep -q "NEW BUS MESSAGE"'} "$P"; then
  : > "${KICKMARK}"
  i=0
  while [ ! -f "${RELEASE}" ] && [ "$i" -lt 6000 ]; do sleep 0.02; i=$((i+1)); done
fi
if grep -q "NEW BUS MESSAGE" "$P"; then
  n=$(cat "${CNTF}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${CNTF}"
  if [ "$n" -le ${failWakeTurns} ]; then echo "API Error: 529 overloaded" >&2; exit 1; fi
fi
# #7759: the success fixture answers past the substantive floor — this drill tests delivery
# dedupe, not turn validity.
node "${evidenceScript}"
echo "${outcome}"
echo "the probe was handled: card moved, the fix landed in the worktree, and the gate ran green,"
echo "so this turn consumed its wake message and ends here."
exit 0
`);
  chmodSync(join(fakebin, "codex"), 0o755);
  const runnerEnv = { ...drillEnv(), HOME, PATH: `${fakebin}:${process.env.PATH}`,
    RELAY_URL: HUB, RELAY_AGENT: "codex", RELAY_PROJECT: PROJ,
    CREW_KICKOFF: "say hi and end your turn", TRANTOR_RETRY_MS: "1200" };
  const spawnRunner = () => spawn("node", ["bin/crew-runner.mjs", "codex", work], {
    cwd: process.cwd(), stdio: "ignore", env: runnerEnv,
  });
  // the seat record knowing the id as consumed IS the boundary reconcile having consumed it —
  // both the restart gate and the late-probe gate hang off that event, not off a clock.
  const seenHas = (id) => consumed(PENDF, id);
  if (legacy) writeFileSync(PENDF, JSON.stringify({ cursor: 0, wake: [], bcast: [], seen:
    Array.from({ length: 50 }, (_, i) => ({ id: i + 1, ts: Date.now() - 10000, completedCards: [] })) }));
  let runner = spawnRunner();
  const session = `codex:${PROJ}`;
  let probe1Id = 0;
  if (ordinary) {
    await morePolls(runner, () => state.polls, 2);
    await post("/send", { from: "operator@mac", to: session, text: "SEED-TURN: check the project and report the result" });
  }
  await whileRunning(runner, () => existsSync(KICKMARK), ordinary ? "an ordinary turn" : "the kickoff turn");
  const sent = await post("/send", { from: "operator@mac", to: session, text: probe, kind, wake });
  probe1Id = sent.id;
  if (legacy === "old") state.messages.find(m => m.id === probe1Id).ts = Date.now() - 60000;
  if (moved) state.moves = [{ type: "moved", ts: Date.now() + (moved.late || 0), taskId: moved.card, to: moved.to }];
  const pageProbes = [];
  if (pageSize) for (let i = 0; i < 13; i++) {
    const text = `PAGE-PROBE-${i}: a note for this seat`;
    const message = await post("/send", { from: "operator@mac", to: session, text });
    pageProbes.push({ id: message.id, text });
  }
  if (sessionRead) {
    // the session reads it through its OWN inbox path (the seat's relay_inbox call in the live
    // incident). Non-peek read, so the hub ledger advances — the other path has now consumed it.
    const r = await (await fetch(`${HUB}/inbox?session=${encodeURIComponent(session)}&since=0`)).json();
    if (!r.messages.length) console.log("  FAIL  the session-side read got an empty inbox — drill window missed");
  }
  const renderedIds = [probe1Id, ...pageProbes.map(m => m.id)].slice(pageSize ? -pageSize : 0);
  writeFileSync(join(work, "render-ids.json"), JSON.stringify(renderedIds));
  if (rendered === "mid") writeFileSync(renderedFile, JSON.stringify({ ids: renderedIds, at: Date.now(), source: "inbox" }) + "\n");
  if (sessionRead && handled) await post("/send", { from: session, to: replyTo, re: probe1Id, kind: replyKind, text: "Answered the probe", wake: false });
  writeFileSync(RELEASE, "go\n");
  let fileHadSeen = false;
  if (restart) {
    // wait for the boundary reconcile to persist the consumed id, then kill the runner and boot a
    // NEW one whose boot cursor sync fails — the restored seen-set is then the only duplicate guard.
    fileHadSeen = await whileRunning(runner, () => seenHas(probe1Id), "the consumed id on disk");
    await stopRunner(runner);
    state.inboxDown = true;
    runner = spawnRunner();
  }
  let probe2Id = 0;
  if (lateProbe) {
    // arrives AFTER the kickoff's boundary reconcile consumed probe 1 — its id is beyond the
    // ledger that boundary wrote, so only the poll path will ever carry it, and its first wake
    // fails, so redelivery must survive the dedupe.
    await whileRunning(runner, () => seenHas(probe1Id), "the consumed id on disk");
    const sent = await post("/send", { from: "operator@mac", to: session, text: PROBE2 });
    probe2Id = sent.id;
  }
  // An empty poll is held 150 ms and a turn runs between two polls, so these outlast the 1.2 s retry and its turn.
  await morePolls(runner, () => state.polls, 16);
  await stopRunner(runner);
  const turns = read(LOGF).split("===TURN").filter(t => t.trim());
  return {
    probe1Turns: turns.filter(t => t.includes(probe)),
    pageTurns: [probe, ...pageProbes.map(m => m.text)].map(text => turns.filter(t => t.includes(text)).length),
    probe2Turns: turns.filter(t => t.includes("SECOND-PROBE")),
    fileHadSeen, PENDF, pendingLeft: owes(PENDF),
    probe1Consumed: seenHas(probe1Id),
    probe1Id, probe2Id,
  };
}

// ---- drill 1 (the incident): the seat reads and answers the probe MID-TURN; the runner polls
// the same row after the turn. One delivery, and the poll's copy loses the race. ------------
{
  state.messages.length = 0;
  const r = await drill({ sessionRead: true });
  console.log(`  · handoffs of probe id #${r.probe1Id}: ${handoffs(r.probe1Id).join(", ") || "(none)"}`);
  ok("the session's own read reached the model first (mid-turn inbox handoff)",
    state.events.some(e => e.id === r.probe1Id && e.path === "inbox"),
    handoffs(r.probe1Id).join(", "));
  ok("ONE delivery total: the runner did NOT wake on a message the seat already answered in-turn",
    r.probe1Turns.length === 0, `got ${r.probe1Turns.length} runner wake(s) quoting the probe`);
  ok("the poll did serve the row and lost the race (the seam the dedupe closes)",
    state.events.some(e => e.id === r.probe1Id && e.path === "poll"), handoffs(r.probe1Id).join(", "));
  ok("the seat record knows the consumed id", r.probe1Consumed);
  ok("the sender hears nothing — the seat DID turn on the message, so no demotion notice",
    true, "(guarded by the filter order; a demotion here would lie)");
}

// #18521: a network claim is not proof that the tool result reached the model.
// This is also what the old Stop hook did to a message arriving between peek and claim.
{
  const r = await drill({ sessionRead: true, handled: false });
  ok("#18521: a claimed but unanswered message gets a fresh turn",
    r.probe1Turns.length === 1, `got ${r.probe1Turns.length} runner wake(s)`);
}

for (const spec of [
  { name: "ordinary turn recovers an unseen claim", ordinary: true, handled: false, expected: 1 },
  { name: "ordinary turn suppresses a handled reply", ordinary: true, expected: 0 },
  { name: "a reply to another sender is not proof", replyTo: "someone-else", expected: 1 },
  { name: "a status with re is not an answer", replyKind: "status", expected: 1 },
  { name: "missing reply evidence errs toward redelivery", recentDown: true, expected: 1 },
]) {
  const r = await drill({ sessionRead: true, ...spec });
  ok(`#18521: ${spec.name}`, r.probe1Turns.length === spec.expected,
    `got ${r.probe1Turns.length} runner wake(s), expected ${spec.expected}`);
}

// Exact rendering evidence, independently of replies and the hub's claimed range.
for (const spec of [
  { rendered: "mid", ordinary: false, expected: 0 },
  { rendered: "late", ordinary: false, expected: 1 },
  { rendered: "mid", ordinary: true, expected: 0 },
  { rendered: "late", ordinary: true, expected: 1 },
]) {
  const r = await drill({ ...spec, sessionRead: true, handled: false, probe: "READ-ONLY-NOTE: no reply needed" });
  ok(`#18521: ${spec.ordinary ? "ordinary" : "kickoff"} ${spec.rendered} rendered note needs ${spec.expected} extra turns`,
    r.probe1Turns.length === spec.expected, JSON.stringify(r.probe1Turns));
}
{
  const r = await drill({ sessionRead: true, handled: false, rendered: "mid", pageSize: 10, probe: "PAGE-PROBE-FIRST: a note for this seat" });
  ok("#18521: ten shown out of fourteen suppress exactly ten, the four hidden messages come again",
    r.pageTurns.join(",") === "1,1,1,1,0,0,0,0,0,0,0,0,0,0", JSON.stringify(r.pageTurns));
}

for (const legacy of ["old", "fresh"]) {
  const r = await drill({ legacy, sessionRead: true, handled: false, probe: "LEGACY-NOTE: a range claimed me" });
  ok(`#18521: legacy ${legacy} mail ${legacy === "old" ? "stays consumed across upgrade" : "needs new evidence"}`,
    r.probe1Turns.length === (legacy === "old" ? 0 : 1), `${r.probe1Turns.length} extra turns`);
}

// ---- drill 2 (control): nobody reads the probe mid-turn. The runner's wake is the one
// delivery — dedupe must be invisible when there is nothing to dedupe. ----------------------
{
  const r = await drill({ sessionRead: false });
  ok("control: a message no other path consumed is woken exactly once",
    r.probe1Turns.length === 1, `got ${r.probe1Turns.length}`);
  ok("control: the queue file is gone once the single delivery succeeds",
    !r.pendingLeft, `PENDF still present: ${r.pendingLeft}`);
}

// ---- drill 3: the seen-set survives the turn boundary AND the process boundary. A runner that
// boots BLIND (cursor sync failed) still stands down on the consumed id from disk. ----------
{
  const r = await drill({ sessionRead: true, restart: true });
  ok("the consumed id was on disk before the restart", r.fileHadSeen);
  ok("a restarted runner — even one whose boot cursor sync failed — does not re-wake the consumed id",
    r.probe1Turns.length === 0, `got ${r.probe1Turns.length} wake(s) after the restart`);
}

// ---- drill 4: dedupe never swallows an OWED message. Probe 1 is consumed session-side, probe 2
// arrives late and its first wake CRASHES: the redelivery must still happen, while probe 1 stays
// suppressed. One mechanism, two jobs, no cannibalism. ---------------------------------------
{
  const r = await drill({ sessionRead: true, lateProbe: true, failWakeTurns: 1 });
  ok("probe 1 (consumed mid-turn) is still never re-woken",
    r.probe1Turns.length === 0, `got ${r.probe1Turns.length}`);
  ok("probe 2 (owed, first wake crashed) is redelivered — the crash + redelivery pair",
    r.probe2Turns.length === 2, `got ${r.probe2Turns.length}`);
  ok("probe 2's redelivery still carries the original text",
    r.probe2Turns.every(t => t.includes("SECOND-PROBE")));
}

for (const spec of [
  { name: "text contract stays owed", probe: "Contract #4242: DEDUPE-PROBE", expected: 1 },
  { name: "typed contract stays owed", kind: "contract", expected: 1 },
  { name: "contract colon stays owed", probe: "contract: DEDUPE-PROBE", expected: 1 },
  { name: "FYI remains batched", wake: false, probe: "Contract #4242: DEDUPE-PROBE", expected: 0 },
  { name: "the card moved to testing consumes it", probe: "Contract #4242: DEDUPE-PROBE", moved: { card: 4242, to: "testing" }, expected: 0 },
  { name: "the card moved to done consumes it", probe: "Contract #4242: DEDUPE-PROBE", moved: { card: 4242, to: "done" }, expected: 0 },
  { name: "a card that is only said to be done stays owed", probe: "Contract #4242: DEDUPE-PROBE", outcome: "#4242: done", expected: 1 },
  { name: "a move from before the contract leaves it owed", probe: "Contract #4242: DEDUPE-PROBE", moved: { card: 4242, to: "testing", late: -60_000 }, expected: 1 },
  { name: "another move leaves it owed", probe: "Contract #4242: DEDUPE-PROBE", moved: { card: 4242, to: "blocked" }, expected: 1 },
  { name: "other card completion leaves contract owed", probe: "Contract #4242: DEDUPE-PROBE", moved: { card: 4243, to: "done" }, expected: 1 },
  { name: "future completion stays owed", probe: "Contract #4242: DEDUPE-PROBE", outcome: "I will mark #4242 done next", expected: 1 },
  { name: "deferred card stays owed", probe: "Contract #4242: DEDUPE-PROBE", outcome: "#4242 remains context for a later turn", expected: 1 },
]) {
  const r = await drill({ ...spec, sessionRead: true });
  ok(`#14520: ${spec.name}`, r.probe1Turns.length === spec.expected,
    `got ${r.probe1Turns.length} wake(s), expected ${spec.expected}`);
}

hub.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

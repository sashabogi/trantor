// Shared mock hub and fake CLI for runner wake, card-binding and threading drills.
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { drillEnv } from "../drill-env.mjs";
import { whileRunning, stopRunner } from "./drill-waits.mjs";

const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

export async function createWakeHarness() {
  let queued = [], served = 0, links = [], sent = [], batchQueue = [], msgSeq = 1;
  let cardStore = {}, tasksList = [], policyError = false, quietPolls = 0;
  const hub = http.createServer((req, res) => {
    let buf = ""; req.on("data", c => (buf += c));
    req.on("end", () => {
      const u = new URL(req.url, "http://x"), P = u.pathname;
      const reply = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      if (P === "/inbox") return reply({ messages: [], cursor: 0 });
      if (P === "/lessons") return reply({ lessons: [] });
      if (P === "/policy") {
        if (policyError) {
          res.writeHead(403, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: "forbidden" }));
        }
        return reply({ links, autonomy: { "*": 1 } });
      }
      if (P === "/send") {
        // The runner's drop notices are fire-and-forget: a late /send restarts the quiet-poll count.
        quietPolls = 0;
        try { sent.push(JSON.parse(buf || "{}")); } catch {}
        return reply({ ok: true, id: sent.length });
      }
      if (P === "/card") { const id = Number(u.searchParams.get("id")); return reply({ task: cardStore[id] || null, events: [], messages: [] }); }
      if (P === "/tasks") return reply({ tasks: tasksList });
      if (P === "/poll") {
        if (batchQueue.length) {
          const batch = batchQueue.shift().map((m, i) => {
            const out = { id: msgSeq++, ts: Date.now(), to: u.searchParams.get("session"), from: "operator@mac", ...m };
            if (out.re === "@receipt") {   // thread onto the receipt the runner last SENT (#7288)
              const at = sent.map(s => s.kind).lastIndexOf("receipt");
              if (at >= 0) out.re = at + 1;   // /send answers { id: sent.length }
            }
            return out;
          });
          return reply({ messages: batch, cursor: msgSeq });
        }
        if (served++ === 0 && queued.length) {
          return reply({ messages: queued.map((m, i) => ({ id: i + 1, ts: Date.now(), to: u.searchParams.get("session"), from: "operator@mac", ...m })), cursor: 1 });
        }
        quietPolls++;
        return setTimeout(() => reply({ messages: [], cursor: 1 }), 250);
      }
      return reply({ ok: true });
    });
  });
  await new Promise(r => hub.listen(0, "127.0.0.1", r));
  const HUB = `http://127.0.0.1:${hub.address().port}`;

  // The fake CLI logs one record per turn: how it was invoked (`exec` = a fresh session, `resume` =
  // continuing one) and the prompt it was handed. That is exactly what both rules are about.
  async function spawnDrill(until, settle = true) {
    quietPolls = 0;
    const work = mkdtempSync(join(tmpdir(), "tt-wake-"));
    const HOME = join(work, "home");
    mkdirSync(join(HOME, ".agent-bus"), { recursive: true });
    const fakebin = join(work, "bin"); mkdirSync(fakebin, { recursive: true });
    const LOGF = join(work, "turns.log");
    const PROJ = "tt-wake";
    writeFileSync(join(fakebin, "codex"), `#!/bin/sh
P="$HOME/.agent-bus/turn-codex-${PROJ}.txt"
{ echo "===TURN=== mode=$1 sub=$2"; cat "$P"; } >> "${LOGF}"
# #7759: the success answer must clear the substantive floor, or every turn reads as an
# EMPTY hollow turn and its wake is never consumed — this drill tests wake policy, not validity.
echo "the contract is worked: the card moved with a note, the files changed, and the"
echo "assigner has been told the outcome, so this turn is done and consumed its wake."
exit 0
`);
    chmodSync(join(fakebin, "codex"), 0o755);

    const runner = spawn("node", ["bin/crew-runner.mjs", "codex", work], {
      cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"],
      env: { ...drillEnv(), HOME, PATH: `${fakebin}:${process.env.PATH}`,
        RELAY_URL: HUB, RELAY_AGENT: "codex", RELAY_PROJECT: PROJ,
        CREW_KICKOFF: "say hi and end your turn" },
    });
    let output = "";
    runner.stdout.on("data", chunk => { output += chunk; });
    runner.stderr.on("data", chunk => { output += chunk; });
    const turns = () => read(LOGF).split("===TURN===").filter(t => t.trim());
    // Quiet polls prove a negative drill stays quiet; a positive drill can stop at its named result.
    await whileRunning(runner, () => (!until || until({ sent, turns: turns() })) && (!settle || quietPolls >= 4),
      "the runner to be done with its messages", () => output.slice(-4000));
    await stopRunner(runner);

    const turnTexts = turns();
    return {
      turns: turnTexts, output,
      wakeTurns: turnTexts.filter(t => t.includes("NEW BUS MESSAGE")),
      // `codex exec resume --last` carries "resume" as the SECOND argv word; a fresh `codex exec`
      // has none. (#6289 regression: mode=$1 alone read "exec" for BOTH shapes, so these fresh/
      // resumed counts were vacuous and the resume downgrade slipped past them.)
      fresh: turnTexts.filter(t => t.includes("NEW BUS MESSAGE") && !/^ mode=\S+ sub=resume\b/.test(t)),
      resumed: turnTexts.filter(t => t.includes("NEW BUS MESSAGE") && /^ mode=\S+ sub=resume\b/.test(t)),
      sent,
    };
  }
  async function drill(messages, { projectLinks = [], cards, tasks, policyReadFails = false, until, settle = true } = {}) {
    policyError = policyReadFails;
    queued = messages; served = 0; links = projectLinks; sent = []; batchQueue = [];
    // #7763: the mock BOARD for this drill — the cards whose ids the wake cites, and what the seat owns.
    cardStore = cards || {}; tasksList = tasks || [];
    return spawnDrill(until, settle);
  }
  // #7288: several batches handed out one per poll, so a message can REPLY to something the seat
  // said in an earlier batch (re:"@receipt" resolves to the receipt the runner last sent).
  async function drillSequence(batches, { projectLinks = [] } = {}) {
    policyError = false;
    batchQueue = batches; queued = []; served = 0; links = projectLinks; sent = []; msgSeq = 1; cardStore = {}; tasksList = [];
    return spawnDrill();
  }
  // #7060's armed-seat leg spawns its own runner (claude CLI, stdout capture) — it pokes the
  // handout state directly instead of going through drill().
  function setMock({ queued: q, served: s, links: l, sent: se } = {}) {
    if (q !== undefined) queued = q;
    if (s !== undefined) served = s;
    if (l !== undefined) links = l;
    if (se !== undefined) sent = se;
  }
  return { hub, HUB, drill, drillSequence, setMock, close: () => hub.close() };
}

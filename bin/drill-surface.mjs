#!/usr/bin/env node
// `trantor drill` — the §7 end-to-end SEAM drill.
// Runs the REAL components against each other on a throwaway project and asserts on evidence —
// transcript rows, herdr state, ledger files — never exit codes alone (unit-green/seams-red is the
// lesson). --keep keeps the world; TRANTOR_DRILL_RESULT/_APP/_WORLD override result path, app, scratch.

import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync, statSync, symlinkSync } from "node:fs";
import { join, basename, resolve } from "node:path";
import { homedir } from "node:os";
import { execFileSync, execSync, spawn } from "node:child_process";
import { createConnection } from "node:net";

import { pathToFileURL } from "node:url";
import { DrillReport } from "./drill-report.mjs";
import { sessionContext } from "../hooks/lib/api.mjs";
import { runAppDrills, crewWorkspaceDrill, checkSocketHome } from "./drill-seams.mjs";
import { shellQuote } from "./crew/core.mjs";

// One ownership map. Shared steps must finish before ANY card they cover can close.
export const CARD_STEPS = {
  6799: { steps: ["S0", "S1", "S2", "S3", "S4", "S5"], autoClose: false },
  6533: { steps: ["S6-ask"], autoClose: false, recipe: "run TRANTOR_ASK_DRILL=trantor on the installed app, answer from Chat, and confirm the terminal advances and the card closes" },
  6668: { steps: ["S6-handoff"], autoClose: true },
  6317: { steps: ["S6-key-post", "S6-key-throw"], autoClose: false, recipe: "run TRANTOR_KEY_DRILL=post and TRANTOR_KEY_DRILL=throw on the installed app and verify key dispatch and exception containment" },
  6667: { steps: ["S4b", "S7"], autoClose: true },
  // P9 (#6965): the Phase-1 handoff carries a WorkingState and it carries NO credit. Never
  // auto-closes — with the flag off the step SKIPs, and a skip must not be mistaken for proof.
  6965: { steps: ["S4c"], autoClose: false, recipe: "set TRANTOR_STATE_HANDOFF=1 on a dogfood card, run `trantor drill`, and read S4c: the carried state must show 0 credited paths" },
  6587: { steps: ["S8"], autoClose: false, recipe: "needs live duty probe: operator removes the trantor/trantor-duty link, DMs the idle orchestrator, and checks for a socket nudge within 3 minutes" },
  6481: { steps: ["S9"], autoClose: true },
  6483: { steps: ["S10"], autoClose: false, recipe: "operator checks Settings › About with the CLI below the app minimum, then restores the CLI" },
};

export function findHandoff(dir, project) {
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(`${project}-`) || !name.endsWith(".json")) continue;
    const file = join(dir, name);
    try {
      const record = JSON.parse(readFileSync(file, "utf8"));
      // relay_handoff can arrive before the hook ledger. Keep polling until states exist.
      if (Array.isArray(record?.states) && record.states.length) return file;
    } catch { /* A hook may still be writing this record; try it on the next poll. */ }
  }
  return null;
}

export async function main() {
if (process.argv.includes("--mac")) {
  const { runMacDrill } = await import("./drill-mac.mjs");
  return runMacDrill();
}
const KEEP = process.argv.includes("--keep");
const G = "\x1b[32m", Rd = "\x1b[31m", Y = "\x1b[33m", D = "\x1b[2m", R = "\x1b[0m";
let pass = 0, fail = 0, skip = 0;
const context = sessionContext();
const output = resolve(process.env.TRANTOR_DRILL_RESULT || join(process.env.AGENT_BUS_DIR || join(homedir(), ".agent-bus"), "drill-result.json"));
const report = new DrillReport(CARD_STEPS, output, context);
let currentStep = null;
const PASS = (s, ev = "") => { pass++; report.record(currentStep, "pass", s, ev); console.log(`  ${G}PASS${R}  ${s} [${report.cardsFor(currentStep).map(id => `#${id}`).join(", ")}]${ev ? `  ${D}${ev}${R}` : ""}`); };
const FAIL = (s, ev = "") => { fail++; report.record(currentStep, "fail", s, ev); console.log(`  ${Rd}FAIL${R}  ${s} [${report.cardsFor(currentStep).map(id => `#${id}`).join(", ")}]${ev ? `  ${D}${ev}${R}` : ""}`); };
const SKIP = (s, why) => { skip++; report.record(currentStep, "skip", s, why); console.log(`  ${Y}SKIP${R}  ${s}  ${D}${why}${R}`); };
const step = (n) => {
  if (currentStep) report.complete(currentStep);
  currentStep = n.split(" ")[0];
  console.log(`\n${n}`);
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function herdr(args, { json = true } = {}) {
  const out = execFileSync("herdr", args, { encoding: "utf8", timeout: 90_000 });
  return json ? JSON.parse(out) : out;
}

/** One request over herdr's socket — byte-identical to the app's transport (herdr.rs). */
function socketRequest(req, timeoutMs = 90_000) {
  const sockPath = join(homedir(), ".config", "herdr", "herdr.sock");
  return new Promise((resolve, reject) => {
    const s = createConnection(sockPath);
    const t = setTimeout(() => { s.destroy(); reject(new Error("socket timeout")); }, timeoutMs);
    let buf = "";
    s.on("connect", () => s.write(JSON.stringify(req) + "\n"));
    s.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) { clearTimeout(t); s.destroy(); resolve(buf.slice(0, nl)); }
    });
    s.on("error", (e) => { clearTimeout(t); reject(e); });
  });
}

async function waitFor(desc, fn, { timeoutMs = 60_000, everyMs = 1_000 } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(everyMs);
  }
  return null;
}

function transcriptDirFor(projDir) {
  return join(homedir(), ".claude", "projects", String(projDir).replace(/[/.]/g, "-"));
}
function newestJsonl(dir) {
  try {
    return readdirSync(dir).filter(f => f.endsWith(".jsonl"))
      .map(f => ({ f: join(dir, f), m: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m)[0]?.f || null;
  } catch { return null; }
}
function userTurnsContaining(file, needle) {
  const hits = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r?.type !== "user") continue;
    const c = r.message?.content;
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: JSONL content is a wire union of text or content blocks; this is its decode boundary.
    const t = typeof c === "string" ? c
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: Untrusted JSONL blocks must be objects with type=text before reading their text field.
      : Array.isArray(c) ? c.map(b => (b && typeof b === "object" && b.type === "text") ? b.text : "").join(" ") : "";
    if (t.includes(needle)) hits.push(t);
  }
  return hits;
}
function assistantSaid(file, needle) {
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r?.type !== "assistant") continue;
    for (const b of r.message?.content || []) {
      if (b && b.type === "text" && String(b.text).includes(needle)) return true;
    }
  }
  return false;
}


/** Start a Claude agent in a pane, answering the folder-trust dialog if it blocks startup
 *  (the P0b recovery: agent_not_ready keeps the name live; one enter accepts the fresh dir). */
async function startClaude(name, paneId) {
  // Run in the pane shell: herdr agent start restores the server's child-session flag.
  herdr(["pane", "run", paneId, "env -u CLAUDECODE -u CLAUDE_CODE_CHILD_SESSION claude"], { json: false });
  let trusted = false;
  const settled = await waitFor("startup", () => {
    const screen = herdr(["pane", "read", paneId], { json: false });
    if (!trusted && screen.includes("Yes, I trust this")) {
      // New Claude versions default to No. Answer ONLY this drill-owned folder dialog.
      const keys = /❯\s*No, exit/.test(screen) ? ["down", "enter"] : ["enter"];
      herdr(["pane", "send-keys", paneId, ...keys], { json: false });
      trusted = true;
    }
    try {
      const status = herdr(["agent", "get", paneId]).result?.agent?.agent_status;
      return status === "idle" ? status : null;
    } catch { return null; }
  }, { timeoutMs: 45000, everyMs: 1500 });
  return settled || "not-ready";
}

// ---------- S0 · version skew ----------
step("S0 · version skew (hooks vs CLI vs app)");
{
  const cli = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")).version;
  let plugin = "?";
  try {
    // The plugin cache keeps one directory per version; the newest is what sessions load.
    const cache = join(homedir(), ".claude", "plugins", "cache", "trantor", "trantor");
    plugin = readdirSync(cache).filter(v => /^\d+\.\d+\.\d+$/.test(v))
      .sort((a, b) => { const A = a.split(".").map(Number), B = b.split(".").map(Number); return (A[0]-B[0]) || (A[1]-B[1]) || (A[2]-B[2]); })
      .pop() || "?";
  } catch {}
  let app = "?";
  try { app = execSync('plutil -extract CFBundleShortVersionString raw "/Applications/Trantor.app/Contents/Info.plist"', { encoding: "utf8" }).trim(); } catch {}
  console.log(`  ${D}cli ${cli} · plugin ${plugin} · app ${app}${R}`);
  if (plugin === "?") {
    SKIP("hook/CLI version skew", "plugin hook version unreadable");
  } else if (plugin !== cli) {
    FAIL("hook/CLI version skew", `plugin ${plugin} vs CLI ${cli}`);
  } else {
    PASS("no hook/CLI version skew", `${cli}`);
  }
  globalThis.__skew = plugin !== "?" && plugin !== cli;
}

// ---------- world ----------
// NOT tmpdir(): macOS tmp is a /var symlink and Claude records the /private/var realpath,
// so the transcript-slug lookup would miss. A dot-dir under $HOME has no such alias.
const scratch = join(process.cwd(), ".agent-bus-out");
mkdirSync(scratch, { recursive: true });
const world = process.env.TRANTOR_DRILL_WORLD
  ? resolve(process.env.TRANTOR_DRILL_WORLD) : mkdtempSync(`${scratch}/`);
checkSocketHome(world);
const proj = join(world, context.project);
const bus = join(world, ".agent-bus");
mkdirSync(proj, { recursive: true });
mkdirSync(join(bus, "handoffs"), { recursive: true });
mkdirSync(join(world, ".config", "herdr"), { recursive: true });
symlinkSync(join(homedir(), ".config", "herdr", "herdr.sock"), join(world, ".config", "herdr", "herdr.sock"));
execFileSync("git", ["init", "-q"], { cwd: proj });
// The drill's handoff phase exercises the AUTO chain deliberately; the shipped default is ask.
writeFileSync(join(bus, "autonomy.json"), JSON.stringify({ version: 1, defaults: { baton: "auto" }, projects: {} }));
// Stop-input capture (#11495): the recap's guards judge the Stop hook's own stdin, and a red S4b
// leg used to carry none of it. Project-scoped hook, world-owned — every pane session's raw Stop
// input lands here, so a failing leg can be judged on what the hook ACTUALLY received.
const stopCaptures = join(world, "stop-input-captures");
mkdirSync(join(proj, ".claude"), { recursive: true });
mkdirSync(stopCaptures, { recursive: true });
writeFileSync(join(proj, ".claude", "settings.json"), JSON.stringify({
  hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: `sh -c 'cat > ${stopCaptures}/stop-$$.json'` }] }] },
}));
const projectName = basename(proj);
const tDir = transcriptDirFor(proj);

let ws = null, pane = null;
let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  if (KEEP) { console.log(`\n${D}--keep: world at ${world} · workspace ${ws?.workspace_id || "?"} left open${R}`); return; }
  try { if (pane) herdr(["agent", "prompt", pane, "/exit"], { json: true }); } catch {}
  try { if (ws) herdr(["workspace", "close", ws.workspace_id], { json: true }); } catch {}
  if (fail > 0) { console.log(`failed-run evidence retained at ${world}`); return; }
  try { rmSync(world, { recursive: true, force: true }); } catch {}
  // the pane's real claude wrote its transcript under ~/.claude/projects; it is the drill's too
  try { rmSync(tDir, { recursive: true, force: true }); } catch {}
};
process.on("exit", cleanup);
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
  if (currentStep) FAIL("drill interrupted", signal);
  cleanup();
  process.exit(signal === "SIGINT" ? 130 : 143);
});

try {
// ---------- S1 · cold start ----------
step("S1 · cold start: workspace, clean env, agent, transcript EXISTS");
try {
  const created = herdr(["workspace", "create", "--cwd", proj, "--label", "tt-drill"]);
  ws = { workspace_id: created.result.workspace.workspace_id };
  pane = created.result.root_pane.pane_id;
  writeFileSync(join(bus, "crew-windows.txt"), `${projectName}\therdrws\t__ws__\t${ws.workspace_id}\n${projectName}\torch\torchestrator\t${pane}\n`);
  PASS("throwaway herdr workspace", `${ws.workspace_id} pane ${pane}`);
  // The P0b trap, prevented at the source: a pane inheriting CLAUDE_CODE_CHILD_SESSION runs
  // Claude with transcript saving OFF — an invisible session. Every spawn path must clear it.
  herdr(["pane", "run", pane,
    // Heartbeat throttling is keyed by relay identity; never share the live orchestrator's stamp.
    `unset CLAUDECODE CLAUDE_CODE_CHILD_SESSION RELAY_AGENT TRANTOR_ORCH TRANTOR_SEAT; export RELAY_SESSION=drill-${process.pid}:${projectName} RELAY_PROJECT=${projectName} AGENT_BUS_DIR=${bus} RELAY_URL=http://127.0.0.1:1 ` +
    `TRANTOR_NO_SCROOGE=1 TRANTOR_NO_HANDOFF_SPAWN=1 TRANTOR_NO_BALANCE_CHECK=1 ` +
    `RELAY_CONTEXT_WARN_FRAC=0.000001 RELAY_STOP_TIMEOUT_MS=300 RELAY_CONTEXT_WINDOW=1000000; echo ENV-READY`], { json: false });
  await sleep(1500);
  const st = await startClaude("drill", pane);
  if (st === "idle") PASS("claude starts and settles idle (trust dialog auto-answered if shown)");
  else FAIL("claude starts and settles idle", String(st));
} catch (e) {
  FAIL("S1 world setup", String(e.message || e).slice(0, 160));
  console.log(`\n${Rd}cannot continue without S1${R}`);
  throw e;
}

// ---------- S2 · transport ----------
step("S2 · transport: whole multiline message through the app's exact socket call");
const MARK = `drill-${Date.now() % 100000}`;
{
  const text = `-leading dash line for ${MARK}.\nSecond line with /tmp/fake.png mid-sentence.\nReply with exactly ${MARK}-OK and nothing else.`;
  const raw = await socketRequest({ id: "trantor:agent.prompt", method: "agent.prompt", params: { target: pane, text } });
  const resp = JSON.parse(raw);
  if (resp.result?.type === "agent_prompted") PASS("agent.prompt accepted (no keystrokes involved)");
  else FAIL("agent.prompt accepted", raw.slice(0, 120));

  const tfile = await waitFor("transcript exists", () => newestJsonl(tDir), { timeoutMs: 10_000, everyMs: 500 });
  if (tfile) PASS("transcript EXISTS within seconds (CLAUDE_CODE_CHILD_SESSION trap absent)", basename(tfile));
  else FAIL("transcript EXISTS within seconds — invisible-session trap?");

  if (tfile) {
    const replied = await waitFor("reply", () => assistantSaid(tfile, `${MARK}-OK`) || null, { timeoutMs: 120_000, everyMs: 2_000 });
    const turns = userTurnsContaining(tfile, MARK);
    if (turns.length === 1 && turns[0].includes("\n") && turns[0].startsWith("-leading"))
      PASS("ONE user turn, newlines intact, dash-leading text unmangled");
    else FAIL("ONE whole user turn", `turns=${turns.length}`);
    if (replied) PASS("the reply came back");
    else FAIL("the reply came back");
  }
}

// ---------- S3 · identity ----------
step("S3 · identity: the pane itself names the session (Phase 2)");
let predecessorSid = null;
{
  const got = herdr(["agent", "get", pane]);
  const as = got.result?.agent?.agent_session;
  const tfile = newestJsonl(tDir);
  predecessorSid = as?.kind === "id" ? as.value : null;
  if (predecessorSid && tfile && basename(tfile) === `${predecessorSid}.jsonl`)
    PASS("pane report matches the live transcript", predecessorSid.slice(0, 8));
  else if (!as) FAIL("pane reports its session — is the herdr claude integration installed?");
  else FAIL("pane report matches the live transcript", `${as?.value?.slice(0, 8)} vs ${tfile && basename(tfile).slice(0, 8)}`);
}

// ---------- S4 · the handoff machine ----------
step("S4 · handoff machine: warn → arm → fire → WRITTEN → successor claims → RECAPPED");
{
  // The heartbeat is PostToolUse: only a REAL tool call can arm the baton. Models sometimes answer
  // without the tool (observed: roughly one prompt round in three skips it — prompt fragility, not
  // a seam), so ask, verify tool use in the transcript, and re-ask up to twice.
  let handoffFile = null;
  for (let attempt = 1; attempt <= 3 && !handoffFile; attempt++) {
    const raw = await socketRequest({ id: "trantor:agent.prompt", method: "agent.prompt", params: {
      target: pane, text: `You MUST call the Bash tool now and run exactly: pwd — do not answer without calling it. Then reply with just DONE-S4-${attempt}.` } });
    if (JSON.parse(raw).result?.type !== "agent_prompted") { FAIL("S4 prompt accepted", raw.slice(0, 100)); break; }
    handoffFile = await waitFor("handoff written", () => findHandoff(join(bus, "handoffs"), projectName), { timeoutMs: 120_000, everyMs: 2_000 });
    if (!handoffFile) console.log(`  ${D}attempt ${attempt}: no handoff yet — re-asking with the tool requirement${R}`);
  }
  if (!handoffFile) {
    FAIL("the armed baton fired and WROTE a handoff at the turn boundary");
  } else {
    const rec = JSON.parse(readFileSync(handoffFile, "utf8"));
    const states = (rec.states || []).map(s => s.state);
    if (states[0] === "written") PASS("§5 ledger opens with WRITTEN", `${basename(handoffFile)}`);
    else FAIL("§5 ledger opens with WRITTEN", states.join(","));

    // Successor: end the predecessor, start fresh in the SAME pane — the claim is sessionstart's.
    try { herdr(["agent", "prompt", pane, "/exit"]); } catch {}
    await sleep(4000);
    const st2 = await startClaude("drill2", pane);
    if (st2 !== "idle") FAIL("successor claude starts", String(st2));
    const claimed = await waitFor("claimed on ledger", () => {
      try {
        const r = JSON.parse(readFileSync(handoffFile, "utf8"));
        return (r.states || []).some(s => s.state === "claimed") ? r : null;
      } catch { return null; }
    }, { timeoutMs: 60_000, everyMs: 2_000 });
    if (claimed) PASS("successor CLAIMED it (sessionstart, on the ledger)", `by ${claimed.states.find(s => s.state === "claimed")?.by?.slice(0, 8)}`);
    else FAIL("successor CLAIMED it");

    const stamp = () => {
      try { return readdirSync(join(bus, "handoffs")).find(f => /^recap-pending-[^.]+\.json$/.test(f)); } catch { return null; }
    };
    if (stamp()) PASS("recap net armed (pending stamp exists)");
    else FAIL("recap net armed (pending stamp exists)");

    // Since #11223 the recap is EARNED: recapHandoff stays null until the successor has actually
    // opened every readFirst path the stamp carries (#11487). The drill proves both directions, and
    // it seeds one real throwaway file into READ FIRST and drops stamp entries whose files do not
    // exist — fixture shaping, not gate shaping (an LLM summary on a scratch world may name ghosts).
    const stampFile = stamp();
    if (!stampFile) {
      SKIP("recap legs", "no pending stamp to exercise — the armed-leg FAIL above already carries this");
    } else {
      const handoffsDir = join(bus, "handoffs");
      const seedPath = join(proj, "drill-read-first.md");
      writeFileSync(seedPath, "# drill read-first seed\nThrowaway file the surface drill's successor must actually open before its recap counts.\n");
      let readFirstNow = [];
      try {
        const sp = join(handoffsDir, stampFile);
        const s = JSON.parse(readFileSync(sp, "utf8"));
        s.readFirst = [...new Set([...(s.readFirst || []).filter(p => existsSync(p)), seedPath])];
        writeFileSync(sp, JSON.stringify(s, null, 2));
        readFirstNow = s.readFirst;
      } catch {}
      const recappedYet = () => {
        try { return JSON.parse(readFileSync(handoffFile, "utf8")).states.some(x => x.state === "recapped"); } catch { return false; }
      };

      // NEGATIVE leg: a successor that only replies has its stop BLOCKED with the missed list
      // (stop-inbox) and the stamp is KEPT — no reads, no recap. The block reason is observable in
      // the successor transcript (a user row) and on the pane screen; the row persists, so a recap
      // that lands later via the coached reads still shows the block happened first.
      const MARKER = "Read these handoff files before recapping";
      const blockSeen = () => {
        const f = newestJsonl(tDir);
        if (f && userTurnsContaining(f, MARKER).length) return "transcript row";
        try { if (herdr(["pane", "read", pane], { json: false }).includes(MARKER)) return "pane screen"; } catch {}
        return null;
      };
      const raw2 = await socketRequest({ id: "trantor:agent.prompt", method: "agent.prompt", params: {
        target: pane, text: "Say only: ACK-S4" } });
      if (JSON.parse(raw2).result?.type !== "agent_prompted") FAIL("successor prompt accepted", raw2.slice(0, 100));
      await waitFor("reply-only stop blocked", () => (recappedYet() ? null : blockSeen()), { timeoutMs: 60_000, everyMs: 2_000 });
      if (blockSeen()) PASS("negative leg: the reply-only stop was blocked and the stamp kept",
        recappedYet() ? "recap landed only after the coached reads" : "no recap while the stamp holds");
      else if (recappedYet()) FAIL("negative leg: the reply-only stop was blocked and the stamp kept", "recapped with no block row — reads were not demanded");
      else FAIL("negative leg: the reply-only stop was blocked and the stamp kept", `stamp ${stamp() ? "present" : "gone"}; no block row within 60s`);

      // POSITIVE leg: the successor opens every readFirst path, and only then the recap lands and
      // the stamp clears — the state chain this step exists to see is written→claimed→recapped.
      const raw3 = await socketRequest({ id: "trantor:agent.prompt", method: "agent.prompt", params: {
        target: pane, text: readFirstNow.length
          ? `Use your Read tool on every one of these files now: ${readFirstNow.join(", ")}. Then reply with just: ACK-S4`
          : "Reply with just: ACK-S4" } });
      if (JSON.parse(raw3).result?.type !== "agent_prompted") FAIL("successor prompt accepted", raw3.slice(0, 100));
      const recapped = await waitFor("recapped", () => {
        try {
          const r = JSON.parse(readFileSync(handoffFile, "utf8"));
          return (r.states || []).some(s => s.state === "recapped") && !stamp() ? r : null;
        } catch { return null; }
      }, { timeoutMs: 120_000, everyMs: 2_000 });
      if (recapped) PASS("first Stop recorded RECAPPED and cleared the net", recapped.states.map(s => s.state).join("→"));
      else FAIL("first Stop recorded RECAPPED and cleared the net", stamp() ? "stamp still present" : "no recapped state");
    }

    // ---------- S4c · the handoff carries a WorkingState, and it carries NO CREDIT ----------
    // Rides S4's machine on purpose: a REAL handoff, written by the real Stop path, claimed by a
    // real successor (#6965). Load-bearing: every carried path must be verified:false, or the
    // handoff launders unverified work across a session boundary; flag off → SKIP, not a red.
    const carried = (() => {
      try { return JSON.parse(readFileSync(handoffFile, "utf8")).state ?? null; }
      catch { return null; }
    })();
    if (!carried) {
      SKIP("S4c · handoff carries WorkingState",
        "TRANTOR_STATE_HANDOFF is off — no state block on the record, and the prose path is unchanged. Turn the flag on for a dogfood card to exercise this.");
    } else {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: `carried` is JSON.parse of a handoff record read off disk — an untrusted I/O boundary, and this is its decode. A record written by an older schema, or a truncated write, can put anything in `files`; Object.keys on a non-object would throw and turn a real drill run into a crash rather than a verdict.
      const files = (carried.files && typeof carried.files === "object") ? carried.files : {};
      const paths = Object.keys(files);
      const credited = paths.filter(p => files[p]?.verified === true);
      if (credited.length === 0) {
        PASS("S4c · the carried state grants NO credit (every path verified:false)",
          `${paths.length} path(s), 0 credited`);
      } else {
        FAIL("S4c · the carried state grants NO credit (every path verified:false)",
          `CREDITED: ${credited.join(", ")} — the handoff is laundering unverified work`);
      }
      // verify is a harness field; a derived state must not arrive claiming a gate ran either.
      const v = carried.verify || {};
      if (v.tested === true) FAIL("S4c · the carried state claims no gate ran", `verify.tested=true cmd=${v.cmd || "?"}`);
      else PASS("S4c · the carried state claims no gate ran", `verify.tested=${v.tested ?? "absent"}`);

      if (carried.schema_version) PASS("S4c · the carried state is schema-stamped", `v${carried.schema_version}`);
      else FAIL("S4c · the carried state is schema-stamped", "no schema_version on the record");
    }
  }
}

if (globalThis.__skew && fail > 0) {
  console.log(`  ${Y}NOTE${R}  S4 runs the INSTALLED plugin's hooks — with the skew above, ledger/recap failures are expected until the newer CLI is published and \`claude plugin update trantor@trantor\` runs.`);
}

// ---------- S4b · the --baton pane leg (#5643) ----------
// The CLI-side replacement chain: a MANUAL handoff on disk, then bin/baton-pane.mjs replaces the pane's
// session in place — idle gate, graceful end, reopen, kickoff — and the successor claims AND recaps with
// no human prompt (reopen stays in this drill's herdr world; routing itself is drilled hermetically in test-handoff.mjs).
step("S4b · --baton pane leg: the driver replaces the session in place, kickoff recaps it");
{
  let st0 = null;
  try { st0 = herdr(["agent", "get", pane]).result?.agent?.agent_status || null; } catch {}
  if (!st0) {
    SKIP("--baton pane leg", "no live agent in the pane (S4 did not leave a successor)");
  } else {
    let hf = null;
    try {
      const wh = execFileSync(process.execPath, [join(import.meta.dirname, "write-handoff.mjs")], {
        input: "# handoff\nS4b: the pane leg drill — recap me.", encoding: "utf8", timeout: 30_000,
        env: { ...process.env, RELAY_PROJECT: projectName, RELAY_SESSION: "", RELAY_AGENT: "", TRANTOR_ORCH: "", RELAY_URL: "http://127.0.0.1:1", CLAUDE_PROJECT_DIR: proj, AGENT_BUS_DIR: bus, TRANTOR_NO_HANDOFF_SPAWN: "1", TRANTOR_NO_BATON_SPAWN: "1" },
      });
      hf = /handoff saved: (\S+\.json)/.exec(wh)?.[1] || null;
    } catch (e) { FAIL("S4b manual handoff written", String(e.message || e).slice(0, 120)); }
    if (hf) {
      PASS("manual handoff written for the pane to carry", basename(hf));
      const child = spawn(process.execPath, [join(import.meta.dirname, "baton-pane.mjs"),
        "--project", proj, "--handoff", hf, "--pane", pane], {
        env: { ...process.env, HOME: world, TRANTOR_DEV_ROOT: world, RELAY_PROJECT: projectName, RELAY_SESSION: "", RELAY_AGENT: "", TRANTOR_ORCH: "", RELAY_URL: "http://127.0.0.1:1", AGENT_BUS_DIR: bus, TRANTOR_BATON_IDLE_DEADLINE_S: "90",
          TRANTOR_BATON_REOPEN: `${shellQuote(process.execPath)} ${shellQuote(join(import.meta.dirname, "cli.mjs"))} open ${shellQuote(projectName)}` },
        stdio: "ignore",
      });
      const exited = new Promise(res => child.on("exit", c => res(c)));
      // Environment noise, not the leg: a fresh session may block on the trust dialog; answer it
      // the way startClaude does so the kickoff has someone to land on.
      const watcher = (async () => {
        for (let i = 0; i < 40; i++) {
          await sleep(3000);
          try {
            const g = herdr(["agent", "get", pane]);
            const st = g.result?.agent?.agent_status;
            if (st === "blocked") herdr(["agent", "send-keys", pane, "enter"]);
            if (st === "idle") break;
          } catch {}
        }
      })();
      let timer;
      const code = await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => resolve("timeout"), 180_000); })]);
      clearTimeout(timer);
      if (code === "timeout") child.kill("SIGTERM");
      await watcher;
      if (code === 0) PASS("driver ran the whole chain (idle gate → graceful end → reopen → kickoff)");
      else FAIL("driver ran the whole chain", `exit ${code} — see ${join(bus, "logs")}/baton-pane-*.log`);
      // The recap resolves handoffDir() from the SUCCESSOR's env, and the reopen is spawned through
      // the herdr daemon — capture that env while the process is alive, so a red leg carries its cause (#11495).
      try {
        const pi = herdr(["pane", "process-info", "--pane", pane]).result?.process_info;
        const procs = Array.isArray(pi?.foreground_processes) ? pi.foreground_processes : [];
        const cl = procs.find(p => /claude/i.test([p.name, p.argv0, p.cmdline, ...(p.argv || [])].filter(Boolean).join(" ")));
        const pid = cl?.pid ?? cl?.process_id ?? null;
        const line = pid ? String(execSync(`ps eww -p ${Number(pid)} 2>/dev/null | tail -1`)) : "";
        const picked = line.split(/\s+/).filter(v => /^(AGENT_BUS_DIR|RELAY_DATA_DIR|HOME|CLAUDE_PROJECT_DIR|TRANTOR_ORCH)=/.test(v)).join(" ");
        writeFileSync(join(bus, "s4b-successor-env.txt"), `pid=${pid}\n${picked}\n`);
      } catch {}
      const rec = await waitFor("S4b claimed+recapped", () => {
        try {
          const r = JSON.parse(readFileSync(hf, "utf8"));
          const s = (r.states || []).map(x => x.state);
          return s.includes("claimed") && s.includes("recapped") ? r : null;
        } catch { return null; }
      }, { timeoutMs: 120_000, everyMs: 2_000 });
      if (rec) PASS("successor claimed AND recapped — kicked off by the driver, no human prompt",
        rec.states.map(s => s.state).join("→"));
      else {
        let states = "unreadable";
        try { states = JSON.parse(readFileSync(hf, "utf8")).states?.map(s => s.state).join(",") || "none"; } catch {}
        let why = "";
        try {
          const record = JSON.parse(readFileSync(hf, "utf8"));
          const sid = record.claim?.session_id;
          const cap = readdirSync(stopCaptures).map(f => join(stopCaptures, f))
            .map(f => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } })
            .filter(i => i?.session_id === sid).at(-1);
          if (cap) {
            why = `; stop-input: transcript_path ${cap.transcript_path === record.claim?.transcript_path ? "MATCHES the claim" : `DIFFERS from the claim (${cap.transcript_path})`}, stop_hook_active=${cap.stop_hook_active}`;
          } else why = "; no stop-input capture for the successor sid";
        } catch {}
        FAIL("successor claimed AND recapped without a human prompt", states + why);
      }
    }
  }
}

// ---------- S5 · takeover ----------
step("S5 · takeover from a Terminal session");
SKIP("takeover chain", "needs an interactive Terminal-window session; proven live 2026-08-28 (0.18.13 drill) — automate in drill v2");

} catch (error) {
  FAIL("seam interrupted", error.message);
}

const run = async (name, fn) => {
  step(name);
  try { PASS(name, await fn()); } catch (error) { FAIL(name, error.message); }
};
step("S6-ask · app AskUserQuestion");
SKIP("app AskUserQuestion", CARD_STEPS[6533].recipe);
await runAppDrills({ world, proj, project: projectName, run });
for (const mode of ["post", "throw"]) {
  step(`S6-key-${mode} · app key dispatch`);
  SKIP("app key dispatch", CARD_STEPS[6317].recipe);
}
await run("S7 · reopen-race", async () => {
  // S4b records the production driver log plus successor claim. A rerun cannot reuse an old log.
  const logs = readdirSync(join(bus, "logs")).filter(name => name.startsWith("baton-pane-"));
  const trace = logs.map(name => readFileSync(join(bus, "logs", name), "utf8")).join("\n");
  const handoff = /armed: .*handoff=(\S+)/.exec(trace)?.[1];
  const record = handoff && JSON.parse(readFileSync(join(bus, "handoffs", handoff), "utf8"));
  const ended = /^(\S+) ended pid /m.exec(trace)?.[1];
  const reopened = /^(\S+) reopen starting via:/m.exec(trace)?.[1];
  const elapsed = Date.parse(reopened) - Date.parse(ended);
  if (!record?.states?.some(row => row.state === "claimed") || !trace.includes("reopen result: status=0")
      || !trace.includes("agent drop dropped") || !Number.isFinite(elapsed) || elapsed < 0 || elapsed > 1000)
    throw new Error(`no complete sub-second end/drop/reopen/claim proof; elapsed=${elapsed}; ${trace.trim().slice(-700)}`);
  return `${handoff} claimed; reopen after ${elapsed}ms; ${trace.trim().split("\n").join("; ")}`;
});
step("S8 · duty wake-chain");
SKIP("duty wake-chain", CARD_STEPS[6587].recipe);
await run("S9 · crew workspace ownership", () => crewWorkspaceDrill({ proj, workspace: ws?.workspace_id }));
step("S10 · provider CLI source");
SKIP("provider CLI source", CARD_STEPS[6483].recipe);
if (currentStep) report.complete(currentStep);
if (!await report.closePassed()) fail++;
console.log(`\nresult: ${output}`);
console.log(JSON.stringify(report.results(), null, 2));
cleanup();
// ---------- verdict ----------
process.exitCode = fail === 0 ? report.exitCode() : 1;
console.log(`\n${process.exitCode === 0 ? G + "DRILL GREEN" : Rd + "DRILL RED"}${R} — ${pass} passed, ${fail} failed, ${skip} skipped`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}

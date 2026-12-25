#!/usr/bin/env node
// #15450: the standing rules survive long sessions. One block (at most 1,500 characters) shared with the
// orchestrator brief, re-injected at every start including compaction and every Nth prompt; the handoff
// block is capped; two warn-only PreToolUse reminders. Every hook skips sub-agent input, never prints a
// decision, and answers fast even when the hub hangs.
import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { STANDING_RULES_MAX, CREW_ORDER_RULE, standingRules, standingRulesBlock } from "../../lib/standing-rules.mjs";
import { orchestratorBrief } from "../../lib/dispatcher/preflight.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !detail ? "" : `  (${detail})`}`); cond ? pass++ : fail++; };

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const hookPath = (name) => join(ROOT, "hooks", name);
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "trantor-rules-")));
const proj = `rules-probe-${process.pid}`;
const projDir = join(scratch, proj);
mkdirSync(projDir, { recursive: true });
const busDir = join(scratch, "bus");
mkdirSync(busDir, { recursive: true });

const baseEnv = (extra = {}) => ({ ...drillEnv(), AGENT_BUS_DIR: busDir, RELAY_DATA_DIR: busDir, CLAUDE_PROJECT_DIR: projDir,
  RELAY_PROJECT: proj, RELAY_SESSION: `probe:${proj}`, TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_NO_BALANCE_CHECK: "1", ...extra });
// async spawn: the fake capacity hub lives in this process, so a sync spawn would starve it
function run(hook, input, extra = {}) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [hookPath(hook)], { cwd: ROOT, env: baseEnv(extra) });
    let stdout = "", stderr = "";
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    child.on("close", status => resolve({ status, stdout, stderr, ms: Date.now() - t0 }));
    child.stdin.end(JSON.stringify(input));
  });
}
const ctxOf = (r) => { try { return JSON.parse(r.stdout || "{}")?.hookSpecificOutput?.additionalContext || ""; } catch { return ""; } };
const noDecision = (r) => !/permissionDecision|"decision"|"continue"|"block"/.test(r.stdout || "");
const ORCH = { TRANTOR_ORCH: proj };

console.log("# standing rules block (one source)");
ok(`rules text is at most ${STANDING_RULES_MAX} characters`, standingRules().length <= STANDING_RULES_MAX, String(standingRules().length));
ok("rendered block is at most 1,500 characters", standingRulesBlock(proj).length <= STANDING_RULES_MAX, String(standingRulesBlock(proj).length));
const ruleCount = standingRules().split("\n").length;
ok("8-10 rules", ruleCount >= 8 && ruleCount <= 10, String(ruleCount));
ok("orchestratorBrief carries the shared crew rule", orchestratorBrief().includes(CREW_ORDER_RULE));
ok("the rules carry the same crew rule", standingRules().includes(CREW_ORDER_RULE));
ok("rule 2 says every coding agent runs as a seat",
  standingRules().split("\n")[1].startsWith("2. Every coding agent runs as a Trantor seat, never directly."));
ok("the brief for harnesses without the hook sends heavy jobs through trantor run", orchestratorBrief().split("trantor run [--get").length === 2);
for (const must of ["trantor capacity", "trantor run", "Verify from the commit", "verified at <sha>", "worker limit", "relay_inbox"])
  ok(`rules name: ${must}`, standingRules().includes(must));

ok("only the orchestrator merges and closes; no secrets on the bus", /only you merge and close/.test(standingRules()) && /No keys or tokens in messages, cards or commits/.test(standingRules()));
ok("the brief can leave the rules to the hook", !orchestratorBrief({ rules: false }).includes(CREW_ORDER_RULE));

console.log("# UserPromptSubmit: every Nth prompt, never more than once per N");
{
  const sid = "sess-every";
  const seen = [];
  for (let i = 1; i <= 7; i++) {
    const r = await run("standing-rules.mjs", { hook_event_name: "UserPromptSubmit", session_id: sid, cwd: projDir, prompt: `p${i}` }, { ...ORCH, TRANTOR_STANDING_RULES_EVERY: "3" });
    seen.push(ctxOf(r).includes("<trantor-standing-rules") ? i : 0);
    if (i === 3) {
      ok("injection names the UserPromptSubmit event", JSON.parse(r.stdout).hookSpecificOutput.hookEventName === "UserPromptSubmit");
      ok("injection carries no decision", noDecision(r));
      ok("injection answers fast", r.ms < 1500, `${r.ms}ms`);
    }
  }
  ok("injects on prompts 3 and 6 only (N=3)", seen.filter(Boolean).join(",") === "3,6", seen.join(","));
  const dflt = [];
  for (let i = 1; i <= 12; i++) dflt.push(ctxOf(await run("standing-rules.mjs", { session_id: "sess-default", cwd: projDir }, ORCH)).includes("<trantor-standing-rules"));
  ok("default N is 12", dflt.lastIndexOf(true) === 11 && dflt.filter(Boolean).length === 1);
  const sub = await run("standing-rules.mjs", { session_id: "sess-sub", agent_id: "agent-1", cwd: projDir }, { ...ORCH, TRANTOR_STANDING_RULES_EVERY: "1" });
  ok("sub-agent input (agent_id) is ignored", sub.stdout === "{}" && !existsSync(join(busDir, "standing-rules", "sess-sub.json")));
  const plain = await run("standing-rules.mjs", { session_id: "sess-plain", cwd: projDir }, { TRANTOR_STANDING_RULES_EVERY: "1" });
  ok("a non-orchestrator session gets nothing", plain.stdout === "{}");
  const forced = await run("standing-rules.mjs", { session_id: "sess-forced", cwd: projDir }, { TRANTOR_STANDING_RULES: "1", TRANTOR_STANDING_RULES_EVERY: "1" });
  ok("TRANTOR_STANDING_RULES=1 opts any session in", ctxOf(forced).includes("<trantor-standing-rules"));
  const off = await run("standing-rules.mjs", { session_id: "sess-off", cwd: projDir }, { ...ORCH, TRANTOR_STANDING_RULES: "0", TRANTOR_STANDING_RULES_EVERY: "1" });
  ok("TRANTOR_STANDING_RULES=0 turns it off for the orchestrator", off.stdout === "{}");
  const junk = await new Promise(resolve => {
    const c = spawn(process.execPath, [hookPath("standing-rules.mjs")], { cwd: ROOT, env: baseEnv(ORCH) });
    let out = ""; c.stdout.on("data", d => { out += d; }); c.on("close", s => resolve({ s, out })); c.stdin.end("not json");
  });
  ok("garbage input fails open", junk.s === 0 && junk.out === "{}");
}

console.log("# SessionStart: rules after every start, compaction included; handoff capped");
const hubDir = join(scratch, "hub");
mkdirSync(hubDir, { recursive: true });
const hub = await startTestHub({ dir: hubDir, env: { RELAY_HOST: "127.0.0.1" } });
try {
  const runStart = (source, sid, extra = {}) => spawnSync(process.execPath, [hookPath("sessionstart.mjs")], {
    input: JSON.stringify({ source, session_id: sid, cwd: projDir }), encoding: "utf8", timeout: 20000, cwd: ROOT,
    env: baseEnv({ RELAY_URL: hub.base, ...extra }) });
  const startCtx = (r) => { try { return JSON.parse(r.stdout).hookSpecificOutput.additionalContext || ""; } catch { return ""; } };

  writeFileSync(join(busDir, "standing-rules", "sess-compact.json"), JSON.stringify({ sinceInject: 9 }));
  for (const source of ["startup", "compact", "resume", "clear"]) {
    const r = runStart(source, "sess-compact", ORCH);
    const ctx = startCtx(r);
    ok(`${source}: orchestrator gets the standing rules`, ctx.includes("<trantor-standing-rules"), r.stderr.slice(-300));
    ok(`${source}: the rules are the last block`, ctx.trimEnd().endsWith("</trantor-standing-rules>"));
    ok(`${source}: start prints its character count`, /start context \d+ chars/.test(r.stderr));
  }
  // #17855: the same rule used to reach one start in three blocks, each in other words.
  const full = startCtx(runStart("startup", "sess-once", ORCH));
  const count = (text) => full.split(text).length - 1;
  ok("a start says the crew order once", count(CREW_ORDER_RULE) === 1, String(count(CREW_ORDER_RULE)));
  for (const once of ["relay_inbox", "badge and cwd", "verified at <sha>", "One card per contract", "operator’s Inbox"])
    ok(`a start says "${once}" once`, count(once) === 1, String(count(once)));
  const instructions = ["trantor-orchestrator-role", "trantor-dispatch-brief", "trantor-standing-rules"]
    .reduce((sum, tag) => sum + (full.match(new RegExp(`<${tag}[\\s\\S]*?</${tag}>`))?.[0].length || 0), 0);
  ok("a start's instructions stay under 3,500 characters", instructions > 0 && instructions < 3500, String(instructions));
  const off = startCtx(runStart("startup", "sess-rules-off", { ...ORCH, TRANTOR_STANDING_RULES: "0" }));
  ok("with the rules block off, the brief still carries the rules once", off.split(CREW_ORDER_RULE).length === 2 && !off.includes("<trantor-standing-rules"));
  ok("a start restarts the prompt counter", JSON.parse(readFileSync(join(busDir, "standing-rules", "sess-compact.json"), "utf8")).sinceInject === 0);
  const seat = startCtx(runStart("compact", "sess-seat"));
  ok("a non-orchestrator start gets no standing rules", !seat.includes("<trantor-standing-rules"));

  // A 53 KB handoff, the size the permit orchestrator started under.
  const hdir = join(busDir, "handoffs");
  mkdirSync(hdir, { recursive: true });
  const stamp = Math.floor(Date.now() / 1000);
  const big = (label) => Array.from({ length: 600 }, (_, i) => `${label} line ${i} ${"x".repeat(60)}`).join("\n");
  writeFileSync(join(hdir, `${proj}-${stamp}.json`), JSON.stringify({ id: `${proj}-${stamp}`, project: proj, machine: "probe", trigger: "auto",
    stamp, session_id: "old-sess", summary: big("summary"), gitStatus: big("M file"), verifyGates: [] }));
  const capped = runStart("compact", "sess-handoff", ORCH);
  const cctx = startCtx(capped);
  const m = /handoff (\d+)→(\d+)/.exec(capped.stderr);
  ok("handoff shown on compaction", cctx.includes("<trantor-handoff "));
  ok("raw handoff block measured above the cap", m && Number(m[1]) > 40000, m?.[0]);
  ok("injected handoff block is at most 12,000 characters", m && Number(m[2]) <= 12000, m?.[0]);
  ok("capped block keeps its closing tag and names the full record", /handoff capped at 12000 of \d+ chars — full record: /.test(cctx) && cctx.includes("</trantor-handoff>"));
  ok("rules still come last after a capped handoff", cctx.trimEnd().endsWith("</trantor-standing-rules>"));
  const role = cctx.indexOf("<trantor-orchestrator-role"), rules = cctx.indexOf("<trantor-standing-rules");
  ok("orchestrator role and rules both survive the handoff", role >= 0 && rules > role);
  const total = /start context (\d+) chars/.exec(capped.stderr);
  console.log(`  measured: start context ${total?.[1]} chars with ${m?.[0]}`);
} finally {
  await hub.stop?.();
}

console.log("# PreToolUse Agent: crew first while seats with quota are free");
let capacityReply = null, hang = false;
const capacityHub = createServer((req, res) => {
  if (hang) return;   // never answers
  if (req.url.startsWith("/capacity")) { res.writeHead(capacityReply ? 200 : 404, { "content-type": "application/json" }); res.end(JSON.stringify(capacityReply || { code: "dispatch_unavailable" })); return; }
  res.writeHead(404); res.end("{}");
});
await new Promise(r => capacityHub.listen(0, "127.0.0.1", r));
const capUrl = `http://127.0.0.1:${capacityHub.address().port}`;
const now = Date.now();
const win = (remaining) => ({ id: "w", accountId: "acct", kind: "quota", unit: "quotaMillionths", startsAtMs: null, resetsAtMs: null, capacity: 100,
  remaining: { value: remaining, observedAtMs: now, receivedAtMs: now, source: "t", status: "ok", reason: null, sourceRevision: null }, accountedThroughEvent: null, reserve: 0, heldLiability: 0, dailyTimeZone: null });
const seat = (id, extra = {}) => ({ id, agent: id, project: proj, machine: "m", accountId: "acct-ok", harness: "codex", model: "gpt-x", busy: false, lastBeatMs: now - 1000, lastTurnMs: null, ...extra });
capacityReply = { schemaVersion: 1, snapshotId: "s1", snapshot: { asOfMs: now,
  accounts: [{ id: "acct-ok", windows: [win(50)] }, { id: "acct-empty", windows: [win(0)] }],
  seats: [seat("codex-9"), seat("kimi-10", { harness: "kimi", model: null }), seat("codex-busy", { busy: true }), seat("codex-out", { accountId: "acct-empty" }),
    seat("codex-dead", { lastBeatMs: now - 3600_000 }), seat("other-proj", { project: "elsewhere" })] } };
const agentCall = (extra = {}) => ({ hook_event_name: "PreToolUse", tool_name: "Agent", session_id: "sess-agent", cwd: projDir, tool_input: { subagent_type: "general-purpose", prompt: "build card 1" }, ...extra });
const capEnv = (extra = {}) => ({ ...ORCH, RELAY_URL: capUrl, TRANTOR_CREW_FIRST_HUB_MS: "1000", TRANTOR_CREW_FIRST_WATCHDOG_MS: "3000", ...extra });
try {
  const r = await run("crew-first.mjs", agentCall(), capEnv());
  const ctx = ctxOf(r);
  ok("free seats with quota are named", ctx.includes("codex-9") && ctx.includes("kimi-10"), r.stdout);
  ok("busy, out-of-quota, silent and other-project seats are not", !/codex-busy|codex-out|codex-dead|other-proj/.test(ctx));
  ok("the reminder carries the crew rule", ctx.includes(CREW_ORDER_RULE) && ctx.includes("2 crew seat(s)"));
  ok("the reminder is context, never a decision", noDecision(r) && JSON.parse(r.stdout).hookSpecificOutput.hookEventName === "PreToolUse");
  ok("Task (older harness name) gets it too", ctxOf(await run("crew-first.mjs", agentCall({ tool_name: "Task" }), capEnv({ AGENT_BUS_DIR: join(scratch, "bus-task"), RELAY_DATA_DIR: join(scratch, "bus-task") }))).includes("codex-9"));
  ok("sub-agent input (agent_id) is ignored", (await run("crew-first.mjs", agentCall({ agent_id: "a1" }), capEnv())).stdout === "{}");
  ok("read-only helpers (Explore) are ignored", (await run("crew-first.mjs", agentCall({ tool_input: { subagent_type: "Explore" } }), capEnv())).stdout === "{}");
  ok("a non-orchestrator session is ignored", (await run("crew-first.mjs", agentCall(), { RELAY_URL: capUrl })).stdout === "{}");

  // Hub down: the cache the first call wrote is fresh, so it answers from it, labelled.
  const fromCache = await run("crew-first.mjs", agentCall(), capEnv({ RELAY_URL: "http://127.0.0.1:9" }));
  ok("hub down: a fresh cached view is used and labelled", ctxOf(fromCache).includes("cached capacity view"));

  const emptyBus = (name) => ({ AGENT_BUS_DIR: join(scratch, name), RELAY_DATA_DIR: join(scratch, name) });
  const down = await run("crew-first.mjs", agentCall(), capEnv({ RELAY_URL: "http://127.0.0.1:9", ...emptyBus("bus-down") }));
  ok("hub down, no cache: says nothing", down.status === 0 && down.stdout === "{}");
  hang = true;
  const hung = await run("crew-first.mjs", agentCall(), { ...ORCH, RELAY_URL: capUrl, ...emptyBus("bus-hang") });
  ok("hub hangs: fails open with {} on the default 180 ms watchdog", hung.status === 0 && hung.stdout === "{}");
  ok("hub hangs: answered well inside the hook timeout", hung.ms < 1000, `${hung.ms}ms`);
  console.log(`  measured: crew-first against a hung hub answered in ${hung.ms}ms (node start included)`);
  hang = false;
  capacityReply.snapshot.seats = [seat("codex-busy", { busy: true })];
  ok("no free seat: says nothing", (await run("crew-first.mjs", agentCall(), capEnv(emptyBus("bus-none")))).stdout === "{}");
} finally {
  capacityHub.close();
}

console.log("# PreToolUse Bash: test runners without bounds");
const bash = (command, extra = {}) => run("bounded-tests.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "s", cwd: projDir, tool_input: { command, ...extra } });
const warns = async (command, extra) => ctxOf(await bash(command, extra));
ok("vitest with no worker limit is reminded", (await warns("npx vitest run")).includes("vitest starts with no worker limit"));
ok("jest via pnpm with no worker limit is reminded", (await warns("cd app && pnpm jest src")).includes("jest starts with no worker limit"));
ok("playwright test in the background with neither is reminded of both", (await warns("CI=1 npx playwright test", { run_in_background: true })).includes("no worker limit and no timeout"));
ok("a trailing & counts as background", (await warns("npx vitest run --maxWorkers=2 &")).includes("no timeout"));
ok("vitest --maxWorkers=2 in the foreground is quiet", (await bash("npx vitest run --maxWorkers=2")).stdout === "{}");
ok("jest --runInBand behind timeout in the background is quiet", (await bash("timeout 600 npx jest --runInBand", { run_in_background: true })).stdout === "{}");
ok("playwright --workers=2 with a tool timeout in the background is quiet", (await bash("npx playwright test --workers=2", { run_in_background: true, timeout: 600000 })).stdout === "{}");
ok("playwright install is not a test run", (await bash("npx playwright install")).stdout === "{}");
ok("a command that only mentions vitest is quiet", (await bash("echo vitest && grep -r jest .")).stdout === "{}");
const subBash = await run("bounded-tests.mjs", { tool_name: "Bash", agent_id: "a1", tool_input: { command: "npx vitest run" } });
ok("sub-agent input (agent_id) is ignored", subBash.stdout === "{}");
const warned = await bash("npx vitest run");
ok("the reminder is context, never a decision", noDecision(warned));
ok("the reminder answers fast", warned.ms < 1000, `${warned.ms}ms`);

console.log("# hooks.json registration");
const hooks = JSON.parse(readFileSync(join(ROOT, "hooks", "hooks.json"), "utf8")).hooks;
const find = (event, script) => (hooks[event] || []).flatMap(g => g.hooks.map(h => ({ ...h, matcher: g.matcher }))).find(h => h.command.includes(`hooks/${script}`));
const reg = { UserPromptSubmit: "standing-rules.mjs", PreToolUse: ["crew-first.mjs"] };
for (const [event, scripts] of Object.entries(reg)) for (const script of [scripts].flat()) {
  const h = find(event, script);
  ok(`${event} ${script} registered with a short timeout`, !!h && h.timeout > 0 && h.timeout <= 10);
}
ok("crew-first matches Task|Agent", find("PreToolUse", "crew-first.mjs")?.matcher === "Task|Agent");
ok("bounded-tests matches Bash", find("PreToolUse", "bounded-tests.mjs")?.matcher === "Bash");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

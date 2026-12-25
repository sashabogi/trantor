#!/usr/bin/env node
// Terminal-to-pane takeover shares the app's idle gate, graceful end, adoption and open path.
// Refuse ambiguous or active sessions; report the resume command if opening the pane fails.
import { readdirSync, statSync, existsSync } from "node:fs";
import { basename, join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { resolveProject, localCheckoutFor, devRootFor, readOrchSession } from "../lib/project.mjs";
import { folderSessions } from "../lib/outside-sessions.mjs";
import { herdrBin } from "./herdr-agent.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const JSON_OUT = flag("--json");
const stages = [];
const say = (s) => { stages.push(s); if (!JSON_OUT) console.log(s); };
const out = (ok, extra = {}) => {
  if (JSON_OUT) console.log(JSON.stringify({ ok, stages, ...extra }));
  process.exit(ok ? 0 : 2);
};

// The idle gate: a transcript written this recently means the session is MID-TURN, and ending it
// would eat in-flight work. Overridable for drills and deliberate --force.
export const IDLE_GATE_SEC = Number(process.env.TRANTOR_TAKEOVER_IDLE_SEC || 15);

/** The decision table, pure so it can be drilled without processes (test-takeover.mjs). */
export function decide({ terminalPids, candidates, sessionFlag, force, idleGateSec = IDLE_GATE_SEC }) {
  if (!terminalPids.length) return { action: "open", reason: "no terminal session — plain open (start or reopen the pane)" };
  if (terminalPids.length > 1) {
    return { action: "refuse", reason: `${terminalPids.length} claude sessions run in this directory (pids ${terminalPids.join(", ")}) — close the extras first; a takeover must know which conversation it is adopting` };
  }
  if (!candidates.length) return { action: "refuse", reason: "a claude runs here but no transcript has been written in the last hour — nothing safe to adopt" };
  const chosen = sessionFlag ? candidates.find(c => c.id === sessionFlag) : candidates[0];
  if (sessionFlag && !chosen) return { action: "refuse", reason: `${sessionFlag} is not among the recent transcripts here` };
  if (!sessionFlag && candidates.length > 1) {
    const list = candidates.slice(0, 4).map(c => `${c.id} (${c.ageSec}s ago)`).join(" · ");
    return { action: "refuse", reason: `two live conversations here — pick one with --session <id>: ${list}` };
  }
  if (chosen.ageSec < idleGateSec && !force) {
    return { action: "refuse", reason: `looks MID-TURN (transcript written ${chosen.ageSec}s ago, gate ${idleGateSec}s) — wait for the turn to finish, or --force` };
  }
  return { action: "takeover", sid: chosen.id, pid: terminalPids[0] };
}

// ---- inventory (process + filesystem truth only) ----------------------------------------------
const busDir = () => process.env.AGENT_BUS_DIR || process.env.RELAY_DATA_DIR || join(homedir(), ".agent-bus");

/** The claude processes of this folder outside Trantor's panes, and what runs in the project's own pane. */
function inventory(dir, project) {
  const { outside, inPane } = folderSessions(dir, project, { statePath: join(busDir(), "crew-windows.txt"), bus: busDir() });
  return { terminalPids: outside.filter(one => one.agent === "claude").map(one => one.pid), pane: inPane.find(one => one.kind === "orch") ?? null };
}

function recentCandidates(dir) {
  const slug = dir.replace(/[/.]/g, "-");
  const tdir = join(process.env.TRANTOR_CLAUDE_DIR || join(homedir(), ".claude", "projects"), slug);
  if (!existsSync(tdir)) return [];
  const now = Date.now();
  return readdirSync(tdir).filter(f => f.endsWith(".jsonl"))
    .map(f => { const st = statSync(join(tdir, f)); return { id: f.replace(/\.jsonl$/, ""), ageSec: Math.round((now - st.mtimeMs) / 1000) }; })
    .filter(c => c.ageSec < 3600)
    .sort((a, b) => a.ageSec - b.ageSec);
}

function paneStatus(pane) {
  try {
    const out = execFileSync(herdrBin() || "herdr", ["agent", "list"], { encoding: "utf8", timeout: 6000 });
    return JSON.parse(out.slice(out.search(/[[{]/))).result.agents.find(one => one.pane_id === pane)?.agent_status ?? "";
  } catch { return ""; }
}

// The pane's session makes way for the adopted one, so it has to be a claude that waits.
function paneRefusal(pane, sid, candidates) {
  if (!pane) return "";
  if (pane.agent !== "claude") return `${pane.agent} runs in the project's pane ${pane.pane} — end it first`;
  if (flag("--force")) return "";
  const status = paneStatus(pane.pane);
  const written = candidates.find(one => one.id === sid)?.ageSec;
  if (["idle", "done"].includes(status) && !(written < IDLE_GATE_SEC)) return "";
  return `the session in the project's pane is busy (${status || "herdr does not say what it does"}) — wait for its turn to finish, or --force`;
}

// `open` can refuse for reasons of its own, such as this shell's badge: ask before anything is ended.
function openRefusal(project, dir) {
  const asked = spawnSync(process.execPath, [join(HERE, "crew.mjs"), "open", project, "--check"], { cwd: dir, encoding: "utf8", timeout: 60000 });
  return asked.status === 0 ? "" : (asked.stderr || "open refused").trim().slice(0, 300);
}

function endProcess(pid) {
  try { process.kill(pid, "SIGTERM"); } catch {}
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); spawnSync("sleep", ["0.3"]); } catch { return say("session ended cleanly"); }
  }
  try { process.kill(pid, "SIGKILL"); } catch {}
  say("did not exit in 8s — killed");
}

function takeOver(project, dir, d, pane, paneSid, candidates) {
  const refused = openRefusal(project, dir) || paneRefusal(pane, paneSid, candidates);
  if (refused) { say(`nothing was ended: ${refused}`); out(false, { reason: refused }); }
  say(`ending Terminal session pid ${d.pid} (idle ${IDLE_GATE_SEC}s gate passed)`);
  endProcess(d.pid);
  if (pane) {
    say(`ending the idle session in pane ${pane.pane}, pid ${pane.pid}${paneSid ? ` (claude --resume ${paneSid} brings it back)` : ""}`);
    endProcess(pane.pid);
  }
  const adopt = spawnSync(process.execPath, [join(HERE, "adopt.mjs"), project, "--session", d.sid], { encoding: "utf8", timeout: 20000 });
  if (adopt.status !== 0) { say(`adopt failed: ${(adopt.stderr || adopt.stdout || "").trim().slice(0, 200)}`); out(false, { reason: "adopt-failed", sid: d.sid }); }
  say(`adopted ${d.sid} as ${project}'s orchestrator thread`);
}

function host(project, dir, sid) {
  const open = spawnSync(process.execPath, [join(HERE, "crew.mjs"), "open", project], { cwd: dir, encoding: "utf8", timeout: 120000 });
  if (open.status !== 0) {
    say(`open failed: ${(open.stderr || "").trim().slice(0, 200)}`);
    if (sid) say(`the conversation is safe on disk — recover by hand: claude --resume ${sid}`);
    out(false, { reason: "open-failed", sid: sid || null });
  }
  say(`pane hosted: ${(open.stdout || "").trim().split("\n").pop()}`);
  out(true, { sid: sid || null });
}

function run() {
  const project = args.find(a => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--session")
    || resolveProject(process.cwd());
  // By the project's id, so a renamed directory still answers (#6724).
  const dir = localCheckoutFor(project);
  if (!dir) { say(`no local checkout for ${project} (looked in ${devRootFor()})`); out(false, { reason: "no-checkout" }); }
  const { terminalPids, pane } = inventory(dir, project);
  const recent = recentCandidates(dir), paneSid = pane ? readOrchSession(project) : "";
  // The pane's own conversation is not one to choose from.
  const candidates = recent.filter(one => opt("--session") || one.id !== paneSid);
  const d = decide({ terminalPids, candidates, sessionFlag: opt("--session"), force: flag("--force") });
  if (flag("--dry-run")) { say(`dry-run: ${d.action}${d.reason ? ` — ${d.reason}` : ""}${d.sid ? ` (sid ${d.sid}, pid ${d.pid})` : ""}`); out(true, { decision: d }); }
  if (d.action === "refuse") { say(d.reason); out(false, { reason: d.reason }); }
  if (d.action === "takeover") takeOver(project, dir, d, pane, paneSid, recent);
  host(project, dir, d.sid);
}

// Keep resolution and lifecycle actions behind the entrypoint guard so imports are inert.
if (process.argv[1] && basename(process.argv[1]) === "takeover.mjs") run();

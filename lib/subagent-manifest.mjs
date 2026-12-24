// trantor sub-agent manifest — a READ-TIME projection of a session's sub-agents from on-disk transcripts
// (meta.json, the parent jsonl, each agent jsonl, a disk reconcile), so a successor can re-derive it.
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, dirname, basename, relative } from "node:path";
import { homedir } from "node:os";
import { asString } from "./decode.mjs";
import { helperState, parentFacts, settleHelper } from "./transcript-turn.mjs";

const EDIT_TOOLS = /^(Write|Edit|MultiEdit|NotebookEdit)$/;

function parseLines(path) {
  let raw; try { raw = readFileSync(path, "utf8"); } catch { return []; }
  const out = [];
  for (const ln of raw.split("\n")) { if (!ln) continue; try { out.push(JSON.parse(ln)); } catch { out.push({ type: "torn" }); } }
  return out;
}

// Resolve a bare session id to its transcript path by scanning ~/.claude/projects/*/<sid>.jsonl.
export function resolveTranscriptForSid(sid) {
  if (!sid) return "";
  const base = join(homedir(), ".claude", "projects");
  try {
    for (const proj of readdirSync(base)) {
      const p = join(base, proj, `${sid}.jsonl`);
      if (existsSync(p)) return p;
    }
  } catch {}
  return "";
}

// Walk subagents/ (recursing into workflows/<wf>/) collecting every *.meta.json paired with its
// .jsonl. `workflow` is the workflow id when the agent lives under workflows/<wf>/, else null.
export function collectMetas(subdir) {
  const out = [];
  const walk = (dir, workflow) => {
    let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { walk(p, e.name === "workflows" ? workflow : e.name); continue; }
      if (!e.name.endsWith(".meta.json")) continue;
      let meta; try { meta = JSON.parse(readFileSync(p, "utf8")); } catch { continue; }
      out.push({ ...meta, agentId: e.name.replace(/^agent-|\.meta\.json$/g, ""), jsonlPath: p.replace(/\.meta\.json$/, ".jsonl"), workflow: workflow || null });
    }
  };
  walk(subdir, null);
  return out;
}

function shortPath(absPath, projectRoot) {
  try {
    if (projectRoot && absPath.startsWith(projectRoot)) return relative(projectRoot, absPath) || absPath;
  } catch {}
  return absPath.split("/").slice(-4).join("/");
}

// Does the file the agent wrote still survive intact? agentBytes = the size the agent last wrote.
// suspect = the file is gone, or shrank far below what the agent wrote (clobbered, e.g. by a kill).
function reconcileFile(absPath, agentBytes, projectRoot) {
  let onDiskNow = null, suspect = false;
  try {
    if (existsSync(absPath)) {
      onDiskNow = statSync(absPath).size;
      if (agentBytes > 200 && onDiskNow < Math.min(agentBytes * 0.5, agentBytes - 200)) suspect = true;
    } else {
      onDiskNow = 0;
      suspect = agentBytes > 200; // the agent wrote real content but the file is gone
    }
  } catch {}
  return { path: shortPath(absPath, projectRoot), agentBytes, onDiskNow, suspect };
}

function analyzeAgent(meta, facts, projectRoot, sinceMs) {
  const wrote = new Map(); // absPath → last-write byte length
  let lastMs = 0, launchMs = 0, result = "";
  const rows = parseLines(meta.jsonlPath);
  for (const r of rows) {
    const ts = r.timestamp ? Date.parse(r.timestamp) || 0 : 0;
    if (!launchMs && ts) launchMs = ts; // jsonl is append-ordered: first timestamped line = launch
    if (ts > lastMs) lastMs = ts;
    const c = r?.message?.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b?.type === "tool_use" && EDIT_TOOLS.test(b.name) && b.input?.file_path) {
        const content = b.input.content ?? b.input.new_string ?? "";
        wrote.set(b.input.file_path, content.length); // last write to a path wins
      }
      if (b?.type === "text") { const text = asString(b.text)?.trim(); if (text) result = text; }
    }
  }
  // #17989: the helper's own transcript says whether it works, waits or is done; a launch answer does not.
  // #10007: one last heard from before the session's CURRENT process started died with the old one: stale.
  const own = settleHelper(helperState(rows), meta, facts);
  let status = own.state;
  if (status === "working" || status === "waiting") {
    if (!launchMs) { try { launchMs = statSync(meta.jsonlPath).birthtimeMs || 0; } catch {} }
    if (sinceMs != null && (lastMs || launchMs) < sinceMs) status = "stale";
  }
  return {
    name: meta.name || basename(meta.jsonlPath).replace(/\.jsonl$/, ""),
    agentType: meta.agentType || "",
    task: meta.description || "",
    workflow: meta.workflow || null,
    status,
    waitingFor: status === "waiting" ? own.reason : "",
    worktree: meta.worktreePath || "",
    launchMs: launchMs || null,
    wrote: [...wrote.entries()].map(([p, n]) => reconcileFile(p, n, projectRoot)),
    lastActivity: lastMs ? new Date(lastMs).toISOString() : null,
    lastActivityMs: lastMs,
    transcript: meta.jsonlPath,
    result: result.slice(0, 400),
  };
}

// Derive the full manifest for a session from its parent transcript path. projectRoot shortens
// displayed file paths. sinceMs (epoch ms, #10007) marks agents launched before it "stale" instead
// of "in-flight" — pass the session process's start when the answer feeds a LIVE claim (ACTIVE
// NOW), never for a handoff record. Returns { sessionId, subagents[], counts }.
export function deriveSubagentManifest(parentTranscript, { projectRoot, sinceMs } = {}) {
  const out = { sessionId: "", subagents: [], counts: { total: 0, completed: 0, inFlight: 0, waiting: 0, stopped: 0, stale: 0, suspectFiles: 0 } };
  try {
    if (!parentTranscript || !existsSync(parentTranscript)) return out;
    const sid = basename(parentTranscript).replace(/\.jsonl$/i, "");
    out.sessionId = sid;
    const subdir = join(dirname(parentTranscript), sid, "subagents");
    if (!existsSync(subdir)) return out;

    const facts = parentFacts(parseLines(parentTranscript));

    const metas = collectMetas(subdir);
    out.subagents = metas.map((m) => analyzeAgent(m, facts, projectRoot, sinceMs))
      .sort((a, b) => (a.lastActivityMs || 0) - (b.lastActivityMs || 0));

    out.counts.total = out.subagents.length;
    out.counts.completed = out.subagents.filter((s) => s.status === "completed").length;
    out.counts.inFlight = out.subagents.filter((s) => s.status === "working").length;
    out.counts.waiting = out.subagents.filter((s) => s.status === "waiting").length;
    out.counts.stopped = out.subagents.filter((s) => s.status === "stopped").length;
    out.counts.stale = out.subagents.filter((s) => s.status === "stale").length;
    out.counts.suspectFiles = out.subagents.reduce((n, s) => n + s.wrote.filter((w) => w.suspect).length, 0);
  } catch {}
  return out;
}

const BADGES = {
  completed: "✅ completed",
  waiting: "⏳ waiting: its turn is over, but it is not done",
  stopped: "⛔ stopped before it finished",
  stale: "⏸  never returned, and launched before the current session process — stale",
  working: "🛑 WORKING, no final answer yet",
};

// Human-readable rendering (the `trantor agents` output, and the handoff snapshot block).
export function formatSubagentManifest(m, { heading = true } = {}) {
  if (!m || !m.subagents.length) return "No sub-agents found for this session.";
  const L = [];
  if (heading) {
    L.push(`Sub-agent manifest — ${m.counts.total} agents (${m.counts.completed} completed, ${m.counts.inFlight} working, ${m.counts.waiting || 0} waiting)`);
    if (m.counts.suspectFiles) {
      L.push(`⚠️  ${m.counts.suspectFiles} file(s) an agent wrote look CLOBBERED on disk (gone or far smaller than written) — RECOVER from the agent's transcript before assuming the work was never done.`);
    }
  }
  for (const s of m.subagents) {
    const badge = BADGES[s.status] || BADGES.working;
    L.push("");
    L.push(`• ${s.name}  [${s.agentType}]${s.workflow ? ` · wf:${s.workflow}` : ""}  ${badge}`);
    if (s.task) L.push(`    task: ${s.task}`);
    if (s.wrote.length) {
      for (const w of s.wrote) {
        const size = w.onDiskNow != null ? (w.onDiskNow === 0 && w.suspect ? "MISSING" : `${w.onDiskNow}B on disk`) : "?";
        const flag = w.suspect ? `   ⚠️ SUSPECT — agent wrote ${w.agentBytes}B, recover from transcript` : "";
        L.push(`    wrote: ${w.path} (${size})${flag}`);
      }
    } else {
      L.push(`    wrote: (no file edits)`);
    }
    L.push(`    transcript: ${s.transcript}`);
  }
  L.push("");
  L.push(`Read any agent's transcript for its full reasoning/sourcing before trusting OR discarding its work.`);
  return L.join("\n");
}

// Every helper of one process, read from all conversations it had (#17989). After /clear Claude Code writes a running
// helper on in the new session's folder and tells its end there; the first copy stays as it was.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { backgroundWork, helperState, messagesToLead, parentFacts, settleHelper } from "./transcript-turn.mjs";
import { followTranscript } from "./transcript-follow.mjs";

const timeOf = row => Date.parse(row?.timestamp || "") || 0;

/** The rows of several copies in order of time. The order within one copy stays, and a row two copies share counts once. */
export function joinRows(copies) {
  if (copies.length === 1) return copies[0];
  const seen = new Set();
  return copies.flatMap(rows => {
    let at = 0;
    return rows.filter(row => !row.uuid || (!seen.has(row.uuid) && seen.add(row.uuid))).map(row => ({ row, at: at = Math.max(at, timeOf(row)) }));
  }).sort((a, b) => a.at - b.at).map(({ row }) => row);
}

// A workflow is a helper too: between two of its agents nothing else shows that it still runs.
function workflows(rows, parents) {
  const { open, done } = backgroundWork(rows);
  const whereSaid = ms => (parents.find(parent => parent.rows.some(row => timeOf(row) === ms)) || parents.at(-1)).path;
  const helper = (work, own) => ({ agentId: `workflow-${work.toolUseId}`, name: `workflow ${work.what}`, task: "", worktree: "", transcript: whereSaid(own.lastMs), nested: false, messages: [], reason: "", finalId: "", text: "", ...own });
  return [...open.filter(work => work.kind === "Workflow").map(work => helper(work, { lastMs: work.ts, state: "working" })),
    ...done.filter(work => work.kind === "Workflow").map(work => helper(work, { lastMs: work.endedAt,
      ...(work.status === "completed" ? { state: "completed", finalId: "end", text: work.text } : { state: "stopped", reason: work.status }) }))];
}

/** agentId to { meta, copies }: a copy may lack its description, and a description may stand without a copy. */
function agentsIn(paths) {
  const agents = new Map();
  for (const path of paths) {
    const folder = join(dirname(path), basename(path).replace(/\.jsonl$/i, ""), "subagents");
    let names = [];
    try { names = readdirSync(folder, { recursive: true }); } catch { /* it had no helpers */ }
    for (const name of names) {
      const [, agentId, kind] = /^agent-(.+?)\.(meta\.json|jsonl)$/.exec(basename(name)) || [];
      if (!agentId) continue;
      const agent = agents.get(agentId) || { agentId, meta: null, copies: [] };
      agents.set(agentId, agent);
      if (kind === "jsonl") agent.copies.push(join(folder, name));
      else try { agent.meta = { ...agent.meta, ...JSON.parse(readFileSync(join(folder, name), "utf8")) }; agent.path ||= join(folder, name.replace(/meta\.json$/, "jsonl")); } catch { /* half written */ }
    }
  }
  return [...agents.values()].filter(agent => agent.meta);
}

/**
 * Every helper of a process. Throws when none of its transcripts can be read.
 * commands lists the shell commands the process runs now. Without it nobody knows whether one is over.
 */
export function helperReader(transcripts, commands = null) {
  const follows = new Map(), known = new Map();
  const rowsOf = path => { if (!follows.has(path)) follows.set(path, followTranscript(path)); return follows.get(path)(); };

  function own({ agentId, copies }) {
    if (!copies.length) return { ...helperState([]), messages: [] };
    const stamp = copies.map(path => { const { size, mtimeMs } = statSync(path); return `${path}:${size}:${mtimeMs}`; }).join();
    const before = known.get(agentId);
    // Work in the background can run out of time without a new row.
    if (before?.stamp === stamp && before.value.reason !== "background") return before.value;
    const read = copies.map(path => ({ path, rows: rowsOf(path) })), rows = joinRows(read.map(copy => copy.rows));
    const lastOf = copy => Math.max(0, ...copy.rows.slice(-20).map(timeOf));
    const value = { ...helperState(rows), messages: messagesToLead(rows), transcript: read.reduce((a, b) => (lastOf(b) > lastOf(a) ? b : a)).path };
    known.set(agentId, { stamp, value });
    return value;
  }

  return () => {
    const paths = (transcripts instanceof Function ? transcripts() : [transcripts].flat()).filter(path => path && existsSync(path));
    if (!paths.length) throw new Error("no transcript of this session on disk");
    const parents = paths.map(path => ({ path, rows: rowsOf(path) }));
    const rows = joinRows(parents.map(parent => parent.rows)), facts = parentFacts(rows);
    let running;
    // A helper can end while its command runs on, and then never hears of its end. The process list knows.
    const heard = helper => (helper.state === "waiting" && helper.onlyCommands && commands && !(running ??= commands()).length ? { ...helper, state: "completed", reason: "" } : helper);
    const agents = agentsIn(paths).map(agent => ({
      agentId: agent.agentId, name: agent.meta.name || agent.agentId, task: agent.meta.description || "", worktree: agent.meta.worktreePath || "",
      transcript: agent.path, nested: Number(agent.meta.spawnDepth) > 1, ...heard(settleHelper(own(agent), { ...agent.meta, agentId: agent.agentId }, facts)) }));
    return [...agents, ...workflows(rows, parents)];
  };
}

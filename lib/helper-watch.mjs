// Follows the helpers of a session that handed over, and ends that session when the last one is done (#17989).
import { existsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { collectMetas } from "./subagent-manifest.mjs";
import { backgroundWork, helperState, messagesToLead, parentFacts, settleHelper } from "./transcript-turn.mjs";
import { followTranscript } from "./transcript-follow.mjs";
import { boundReport, commandsReport, finishedReport, messageReport, nobodyReport, stoppedReport } from "./helper-reports.mjs";

import { moveFrom, STATES } from "./helper-states.mjs";

export const HOURS = 3600 * 1000;

// A workflow is a helper too: between two of its agents nothing else shows that it still runs.
function workflows(rows, transcript) {
  const { open, done } = backgroundWork(rows);
  const helper = (work, own) => ({ agentId: `workflow-${work.toolUseId}`, name: `workflow ${work.what}`, task: "", worktree: "", transcript, nested: false, messages: [], reason: "", finalId: "", text: "", lastMs: work.ts, ...own });
  return [...open.filter(work => work.kind === "Workflow").map(work => helper(work, { state: "working" })),
    ...done.filter(work => work.kind === "Workflow").map(work => helper(work, { lastMs: work.endedAt,
      ...(work.status === "completed" ? { state: "completed", finalId: "end", text: work.text } : { state: "stopped", reason: work.status }) }))];
}

/** Every helper of a process, over all conversations it had. Throws when none of their transcripts can be read. */
export function helperReader(transcripts) {
  const readers = new Map();
  return () => {
    const paths = (transcripts instanceof Function ? transcripts() : [transcripts].flat()).filter(path => path && existsSync(path));
    if (!paths.length) throw new Error("no transcript of this session on disk");
    for (const path of paths) if (!readers.has(path)) readers.set(path, conversationReader(path));
    return paths.flatMap(path => readers.get(path)());
  };
}

function conversationReader(transcript) {
  const folder = join(dirname(transcript), basename(transcript).replace(/\.jsonl$/i, ""), "subagents");
  const parent = followTranscript(transcript), helpers = new Map();
  function own(path) {
    if (!existsSync(path)) return { ...helperState([]), messages: [] };
    const { size, mtimeMs } = statSync(path);
    const known = helpers.get(path) || { rows: followTranscript(path) };
    helpers.set(path, known);
    // Work in the background can run out of time without a new row.
    if (known.stamp !== `${size}:${mtimeMs}` || known.value.reason === "background") {
      const rows = known.rows();
      known.stamp = `${size}:${mtimeMs}`;
      known.value = { ...helperState(rows), messages: messagesToLead(rows) };
    }
    return known.value;
  }
  return () => {
    const rows = parent();
    const facts = parentFacts(rows);
    const agents = (existsSync(folder) ? collectMetas(folder) : []).map(meta => ({
      agentId: meta.agentId, name: meta.name || meta.agentId, task: meta.description || "", worktree: meta.worktreePath || "",
      transcript: meta.jsonlPath, nested: Number(meta.spawnDepth) > 1, ...settleHelper(own(meta.jsonlPath), meta, facts) }));
    return [...agents, ...workflows(rows, transcript)];
  };
}

const interrupted = helper => helper.state === "waiting" && helper.reason === "interrupted";
/** Its last sign of life is from before the process started: a restart cut it off. */
export const cutOff = (helper, bornAt) => !!bornAt && helper.state !== "completed" && helper.lastMs > 0 && helper.lastMs < bornAt;
/** The session must stay open for this one. */
export const holdsSession = helper => helper.state === "working" || (helper.state === "waiting" && !interrupted(helper));
const brokeOff = helper => helper.state === "stopped" || interrupted(helper);
const spoke = helper => !brokeOff(helper) && !!helper.finalId && !!helper.text;

/** known is false when nothing on disk can say whether helpers work. */
export function helpersAtWork(transcripts, bornAt = 0) {
  try {
    const all = helperReader(transcripts)();
    return { known: true, all, working: all.filter(helper => holdsSession(helper) && !cutOff(helper, bornAt)) };
  } catch { return { known: false, all: [], working: [] }; }
}

/** One look per call to step(); io does everything that touches a process, the hub or a pane. */
export function createHelperWatch(io, { quietMs = 30_000, maxMs = 12 * HOURS, takeoverMs = 300_000 } = {}) {
  let busyAt = io.now();
  const last = new Map();

  // A last word counts once it has stood for two looks: a hook can still send the helper back to work.
  const settled = helper => {
    const word = `${helper.state}:${helper.finalId}:${helper.lastMs}`, same = last.get(helper.agentId) === word;
    last.set(helper.agentId, word);
    return same;
  };

  async function tell(host, report, mark) {
    if (!(await io.send(report)).ok) return false;
    mark(host);
    io.save(host);
    return true;
  }

  // Oldest first, and the last word only after every message before it.
  async function handOverReports(host, helper, alive) {
    for (const message of helper.messages.filter(one => one.ts >= host.handoffAt && !host.passed.includes(one.id))) {
      if (!await tell(host, messageReport(helper, message, host), h => { h.passed.push(message.id); })) return 1;
    }
    if (helper.nested || !spoke(helper) || host.reported[helper.agentId] === helper.finalId) return 0;
    const ready = settled(helper) || !alive;
    return ready && await tell(host, finishedReport(helper, host), h => { h.reported[helper.agentId] = helper.finalId; }) ? 0 : 1;
  }

  async function reportStopped(host, helpers, alive) {
    const news = helpers.filter(helper => !helper.nested && host.stopped[helper.agentId] !== helper.lastMs);
    const fresh = news.filter(helper => settled(helper) || !alive);
    if (fresh.length && !await tell(host, stoppedReport(fresh, host, alive ? "" : "The previous session's process is gone."),
      h => { for (const helper of fresh) h.stopped[helper.agentId] = helper.lastMs; })) return 1;
    return news.length - fresh.length;
  }

  // At the bound the orchestrator is told once. Nothing is ended for being slow.
  async function stayOpen(host, holding) {
    if (io.now() - host.since > maxMs && !host.boundTold) {
      await tell(host, boundReport(holding, host, Math.round(maxMs / HOURS)), h => { h.boundTold = true; });
    }
    return "wait";
  }

  const look = () => { try { return io.helpers(); } catch { return null; } };

  const noBody = (host, alive) => nobodyReport(host, alive ? "Its pane is open; look at what it waits for." : "The old session's process is gone too, so nobody leads.");
  const acts = {
    takenOver: host => io.takenOver(host),
    async giveBack(host) {
      await io.giveBack(host);
      await io.send(noBody(host, true));
      await io.tellOperator(noBody(host, true));
    },
    tellNobodyLeads: host => io.tellOperator(noBody(host, false)),
  };

  /** Before a successor leads, and after the lead came back: the table decides, nothing is reported or ended. */
  async function wait(host, alive) {
    busyAt = io.now();
    const age = io.now() - host.since;
    const move = moveFrom(host.state, { alive, successor: io.successor(host), late: age >= (io.opening(host) ? 2 * takeoverMs : takeoverMs), bound: age >= maxMs });
    if (!move) { io.waiting(host); return "wait"; }
    const next = { ...host, state: move.to };
    if (move.to === "ended") { io.drop(host); return "stop"; }
    if (io.save(next) === false) return "stop";
    await acts[move.does](next);
    return "wait";
  }

  async function step() {
    const host = io.load();
    if (!host || host.state === "ended") return "stop";
    const alive = io.alive(host);
    if (!STATES[host.state].reports) return wait(host, alive);
    io.leading(host);
    const helpers = look() ?? (alive ? null : host.helpers);
    if (!helpers) { busyAt = io.now(); return stayOpen(host, host.helpers); }
    const lost = helper => holdsSession(helper) && (!alive || cutOff(helper, host.bornAt));
    const holding = helpers.filter(helper => holdsSession(helper) && !lost(helper));
    let open = 0;
    for (const helper of helpers) open += await handOverReports(host, helper, alive);
    open += await reportStopped(host, helpers.filter(helper => brokeOff(helper) || (lost(helper) && !spoke(helper))), alive);
    // Where no report can ever be sent the successor was told so at the start; it is not waited for.
    if (host.reports?.ok === false) open = 0;
    // The process is gone and the hub has taken nothing for hours: the transcripts are all there is.
    if (!alive && io.now() - host.since > maxMs) open = 0;
    if (open || holding.length) {
      busyAt = io.now();
      await io.present(`holding ${holding.length} helper(s) of the previous session`);
      return stayOpen(host, holding);
    }
    if (alive && (io.now() - busyAt < quietMs || io.turn(host) !== "ended")) return stayOpen(host, []);
    return finish(host, alive, lost);
  }

  async function finish(host, alive, lost) {
    // Look once more: a helper can be sent back to work between the first look and the end.
    const again = look();
    if (alive && (!again || again.some(helper => holdsSession(helper) && !lost(helper)))) return "wait";
    const commands = alive ? io.commands(host) : [];
    if (commands.length) {
      busyAt = io.now();
      if (!host.commandsTold) await tell(host, commandsReport(commands, host), h => { h.commandsTold = true; });
      return stayOpen(host, []);
    }
    if (!await io.end(host, alive)) return stayOpen(host, []);
    io.save({ ...host, state: moveFrom(host.state, { alive, over: true }).to, endedAt: io.now() });
    return "stop";
  }
  return { step };
}

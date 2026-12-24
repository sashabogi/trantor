// Follows the helpers of a session that handed over, and ends that session when the last one is done (#17989).
import { existsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { collectMetas } from "./subagent-manifest.mjs";
import { helperState, parentFacts, parseRows, readHelperState, settleHelper } from "./transcript-turn.mjs";
import { boundReport, finishedReport, stoppedReport } from "./helper-reports.mjs";

export const HOURS = 3600 * 1000;

/** Every helper of a session with its state now. Throws when the parent transcript cannot be read. */
export function helperReader(transcript) {
  const folder = join(dirname(transcript), basename(transcript).replace(/\.jsonl$/i, ""), "subagents");
  const seen = new Map();
  const cached = (path, read) => {
    const { size, mtimeMs } = statSync(path);
    const stamp = `${size}:${mtimeMs}`;
    if (seen.get(path)?.stamp !== stamp) seen.set(path, { stamp, value: read(path) });
    return seen.get(path).value;
  };
  return () => {
    statSync(transcript);
    if (!existsSync(folder)) return [];
    const facts = cached(transcript, path => parentFacts(parseRows(path)));
    return collectMetas(folder).map(meta => {
      const own = existsSync(meta.jsonlPath) ? cached(meta.jsonlPath, readHelperState) : helperState([]);
      return { agentId: meta.agentId, name: meta.name || meta.agentId, task: meta.description || "", worktree: meta.worktreePath || "",
        transcript: meta.jsonlPath, nested: Number(meta.spawnDepth) > 1 || !!meta.workflow, ...settleHelper(own, meta, facts) };
    });
  };
}

const interrupted = helper => helper.state === "waiting" && helper.reason === "interrupted";
/** Its last sign of life is from before the process started: a restart cut it off. */
export const cutOff = (helper, bornAt) => !!bornAt && helper.state !== "completed" && helper.lastMs > 0 && helper.lastMs < bornAt;
/** The session must stay open for this one. */
export const holdsSession = helper => helper.state === "working" || (helper.state === "waiting" && !interrupted(helper));
const brokeOff = helper => helper.state === "stopped" || interrupted(helper);
const spoke = helper => !!helper.finalId && !!helper.text;

/** known is false when nothing on disk can say whether helpers work. */
export function helpersAtWork(transcript, bornAt = 0) {
  try {
    const all = helperReader(transcript)();
    return { known: true, all, working: all.filter(helper => holdsSession(helper) && !cutOff(helper, bornAt)) };
  } catch { return { known: false, all: [], working: [] }; }
}

/** One look per call to step(); io does everything that touches a process, the hub or a pane. */
export function createHelperWatch(io, { quietMs = 30_000, maxMs = 12 * HOURS } = {}) {
  let busyAt = io.now();
  const last = new Map();

  // A last word counts once it has stood for two looks: a hook can still send the helper back to work.
  const settled = helper => {
    const same = last.get(helper.agentId) === helper.finalId;
    last.set(helper.agentId, helper.finalId);
    return same;
  };

  async function tell(host, report, mark) {
    if (!(await io.send(report)).ok) return false;
    mark(host);
    io.save(host);
    return true;
  }

  async function handOverReports(host, helpers, alive) {
    let open = 0;
    for (const helper of helpers.filter(helper => !helper.nested && spoke(helper) && host.reported[helper.agentId] !== helper.finalId)) {
      const ready = settled(helper) || !alive;
      if (!ready || !await tell(host, finishedReport(helper, host), h => { h.reported[helper.agentId] = helper.finalId; })) open++;
    }
    return open;
  }

  async function reportStopped(host, helpers, why) {
    const fresh = helpers.filter(helper => !helper.nested && host.stopped[helper.agentId] !== helper.lastMs);
    if (!fresh.length) return 0;
    return await tell(host, stoppedReport(fresh, host, why), h => { for (const helper of fresh) h.stopped[helper.agentId] = helper.lastMs; }) ? 0 : 1;
  }

  // At the bound the orchestrator is told once. Nothing is ended for being slow.
  async function stayOpen(host, holding) {
    if (io.now() - host.since > maxMs && !host.boundTold) {
      await tell(host, boundReport(holding, host, Math.round(maxMs / HOURS)), h => { h.boundTold = true; });
    }
    return "wait";
  }

  const look = () => { try { return io.helpers(); } catch { return null; } };

  async function step() {
    const host = io.load();
    if (host?.state !== "hosting") return "stop";
    const alive = io.alive(host);
    const helpers = look() ?? (alive ? null : host.helpers);
    // Mail from before a session starts is backlog to it, so nothing is sent until the successor leads.
    if (!helpers || !io.ready(host)) { busyAt = io.now(); return stayOpen(host, host.helpers); }
    const lost = helper => holdsSession(helper) && (!alive || cutOff(helper, host.bornAt));
    const holding = helpers.filter(helper => holdsSession(helper) && !lost(helper));
    let open = await handOverReports(host, helpers, alive);
    open += await reportStopped(host, helpers.filter(helper => brokeOff(helper) || (lost(helper) && !spoke(helper))),
      alive && !host.restored ? "" : "The previous session's process is gone.");
    if (open || holding.length) {
      busyAt = io.now();
      await io.present(`holding ${holding.length} helper(s) of the previous session`);
      return stayOpen(host, holding);
    }
    if (alive && (io.now() - busyAt < quietMs || io.turn(host) !== "ended")) return stayOpen(host, []);
    // Look once more: a helper can be sent back to work between the first look and the end.
    const again = look();
    if (alive && (!again || again.some(helper => holdsSession(helper) && !lost(helper)))) return "wait";
    if (!await io.end(host, alive)) return stayOpen(host, []);
    io.save({ ...host, state: "ended", endedAt: io.now() });
    return "stop";
  }
  return { step };
}

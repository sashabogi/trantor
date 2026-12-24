// Follows the helpers of a session that handed over, and ends that session when the last one is done (#17989).
import { startedAt } from "./helper-host.mjs";
import { helperReader } from "./helper-reader.mjs";
import { shellCommands, transcriptsOf } from "./own-process.mjs";
import { processFamily } from "./session-instances.mjs";
import { boundReport, commandsReport, finishedReport, messageReport, nobodyReport, stoppedReport } from "./helper-reports.mjs";

import { moveFrom, STATES } from "./helper-states.mjs";

export { helperReader };

export const HOURS = 3600 * 1000;

const interrupted = helper => helper.state === "waiting" && helper.reason === "interrupted";
/** Its last sign of life is from before the process started: a restart cut it off. */
export const cutOff = (helper, bornAt) => !!bornAt && helper.state !== "completed" && helper.lastMs > 0 && helper.lastMs < bornAt;
/** The session must stay open for this one. */
export const holdsSession = helper => helper.state === "working" || (helper.state === "waiting" && !interrupted(helper));
const brokeOff = helper => helper.state === "stopped" || interrupted(helper);
const spoke = helper => !brokeOff(helper) && !!helper.finalId && !!helper.text;

/** known is false when nothing on disk can say whether helpers work. */
export function helpersAtWork(transcripts, bornAt = 0, commands = null) {
  try {
    const all = helperReader(transcripts, commands)();
    return { known: true, all, working: all.filter(helper => holdsSession(helper) && !cutOff(helper, bornAt)) };
  } catch { return { known: false, all: [], working: [] }; }
}

/** The same for a living process: over all its conversations, and with the commands it runs. */
export const processAtWork = (pid, transcript, bus) => helpersAtWork(transcriptsOf({ pid, start: processFamily(Number(pid))?.start || "", transcript }, bus), startedAt(pid), () => shellCommands({ pid }));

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
    // What only waits for commands is left to the process list at the end, which also names them.
    const holds = helper => holdsSession(helper) && !lost(helper) && !(helper.state === "waiting" && helper.onlyCommands);
    const holding = helpers.filter(holds);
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
    return finish(host, alive, holds);
  }

  async function finish(host, alive, holds) {
    // Look once more: a helper can be sent back to work between the first look and the end.
    const again = look();
    if (alive && (!again || again.some(holds))) return "wait";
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

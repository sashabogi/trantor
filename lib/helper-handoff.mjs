// The pane handoff while helpers work: the old session keeps running as their host (#17989).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { busDir, hostId } from "./project.mjs";
import { transcriptsOf } from "./own-process.mjs";
import { processFamily } from "./session-instances.mjs";
import { resolveTranscriptForSid } from "./subagent-manifest.mjs";
import { dropHost, pruneHosts, saveHost, startedAt } from "./helper-host.mjs";
import { cutOff, helpersAtWork, holdsSession } from "./helper-watch.mjs";
import { editRows, readRows } from "../bin/crew/state.mjs";

const looksLikeClaude = process => /claude/i.test([process?.name, process?.argv0, process?.cmdline].join(" "));

/** The Claude session in a process: Claude Code's own registry first, then what the handoff recorded. */
export function sessionInProcess(pid, recorded, home = homedir()) {
  let id = "";
  try { id = String(JSON.parse(readFileSync(join(home, ".claude", "sessions", `${pid}.json`), "utf8")).sessionId || ""); } catch { /* an older Claude Code */ }
  if (!id || id === recorded.id) return recorded;
  return { id, transcript: resolveTranscriptForSid(id) };
}

/** none: end the session as always. working: it must live on. unknown: end nothing. */
export function helperVerdict({ info, pid, session, bus = busDir() }) {
  const foreground = (info?.foreground_processes || []).find(row => Number(row?.pid) === pid);
  if (session.agent !== "claude" || (!looksLikeClaude(foreground) && !existsSync(session.transcript))) return { verdict: "none", session };
  const { id, transcript } = sessionInProcess(pid, { id: session.id, transcript: session.transcript });
  const work = helpersAtWork(transcriptsOf({ pid, start: processFamily(pid)?.start || "", transcript }, bus), startedAt(pid));
  const found = { id, transcript, helpers: work.all };
  if (!work.known || (work.working.length && !id)) return { verdict: "unknown", session: found };
  return { verdict: work.working.length ? "working" : "none", session: found };
}

/** From this write on the old session does not lead: its hooks, its relay and `trantor open` all read the marker. */
export function beginHosting({ project, projectDir, pane, pid, session, handoff, env = process.env, bus = busDir(), now = Date.now() }) {
  let stamp = 0;
  try { stamp = Number(JSON.parse(readFileSync(handoff, "utf8")).stamp) * 1000; } catch { /* every last word is then reported */ }
  // What ended before the handoff was written is in the handoff; anything later is news.
  const bornAt = startedAt(pid);
  const old = session.helpers.filter(helper => cutOff(helper, bornAt) || (helper.state !== "working" && helper.lastMs < stamp));
  pruneHosts(bus, now);
  dropHost(pid, bus);   // an earlier handoff of this process, with whoever was to come then
  return saveHost({
    v: 2, state: "opening", sessionId: session.id, transcript: session.transcript, project, projectDir, pane, handoff,
    pid, start: processFamily(pid)?.start || "", lead: env.RELAY_SESSION || `${hostId()}:${project}`, since: now, bornAt, handoffAt: stamp,
    helpers: session.helpers.filter(helper => holdsSession(helper) && !cutOff(helper, bornAt)).map(({ messages, ...helper }) => ({ ...helper, messages: [] })), passed: [],
    reported: Object.fromEntries(old.filter(helper => helper.finalId).map(helper => [helper.agentId, helper.finalId])),
    stopped: Object.fromEntries(old.filter(helper => !holdsSession(helper) || cutOff(helper, bornAt)).map(helper => [helper.agentId, helper.lastMs])),
  }, bus);
}

export const orchestratorPane = (project, bus = busDir()) =>
  readRows({ statePath: join(bus, "crew-windows.txt") }).findLast(row => row.project === project && row.kind === "orch")?.handle || "";

/** Names a pane as the project's orchestrator pane, unless a third one has become that since. */
export function pointOrchestratorTo(pane, { project, from, bus = busDir() }) {
  let done = false;
  editRows({ statePath: join(bus, "crew-windows.txt") }, rows => {
    const mine = row => row.project === project && row.kind === "orch";
    if (!pane || rows.filter(mine).some(row => row.handle !== from && row.handle !== pane)) return null;
    done = true;
    return [...rows.filter(row => !mine(row)), { project, kind: "orch", persona: "__orch__", agent: "__orch__", model: "", handle: pane }];
  });
  return done;
}

/** No successor opened: the old session is the orchestrator again. */
export function abandonHosting(host, openedPane, bus = busDir()) {
  dropHost(host.pid, bus);
  pointOrchestratorTo(host.pane, { project: host.project, from: openedPane, bus });
}

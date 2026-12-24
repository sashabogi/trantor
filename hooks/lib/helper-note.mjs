// The words around a helper host: what the old session is told, and what its successor is told (#17989).
import { join } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { busDir } from "../../lib/project.mjs";
import { handedOver, isHelperHost, keepWatcher, listHosts, readHost, saveHost } from "../../lib/helper-host.mjs";
import { cutOff, helperReader, holdsSession } from "../../lib/helper-watch.mjs";
import { processFamily } from "../../lib/session-instances.mjs";

export const HOST_NOTICE = "This session handed the project over and is now only a helper host. The session that took over leads. "
  + "Your helpers keep working in this process and their reports go to the new session by themselves. "
  + "Do nothing with a report that reaches you here: start no work, send no message, write no handoff. End your turn. "
  + "This session closes by itself when the last helper is done.";

export const hostContext = project => `<trantor-helper-host project="${project}">${HOST_NOTICE}</trantor-helper-host>\n`;

function claudeAncestor(pid = process.ppid) {
  for (let at = pid, depth = 0; at > 1 && depth < 6; depth++) {
    const seen = processFamily(at);
    if (!seen) return null;
    let command = "";
    try { command = execFileSync("ps", ["-o", "command=", "-p", String(at)], { encoding: "utf8", timeout: 1000 }); } catch { return null; }
    if (/^(?:\S*\/)?claude(?:\.exe)?(?:\s|$)/.test(command.trim())) return { pid: at, start: seen.start };
    at = seen.ppid;
  }
  return null;
}

/** Non-empty when a starting session must not lead: it hosts helpers, or herdr brought back one that handed over. */
export function helperHostStart(sid, project, { orchPane, bus = busDir(), ancestor = claudeAncestor, now = Date.now() }) {
  if (isHelperHost(sid, bus)) return hostContext(project);
  if (!orchPane || !handedOver(sid, project, bus)) return "";
  const running = ancestor();
  if (running) {
    const { watcher, endedAt, ...host } = readHost(sid, bus);
    keepWatcher(saveHost({ ...host, ...running, state: "hosting", bornAt: now, restored: true, pane: process.env.HERDR_PANE_ID || host.pane }, bus), bus);
  }
  return hostContext(project);
}

const short = path => (path.startsWith(homedir()) ? join("~", path.slice(homedir().length)) : path);

function linesFor(host) {
  let now = [];
  try { now = helperReader(host.transcript)(); } catch { now = host.helpers; }
  const works = helper => holdsSession(helper) && !cutOff(helper, host.bornAt);
  const tracked = now.filter(helper => !helper.nested && (works(helper) || host.helpers.some(one => one.agentId === helper.agentId)));
  return tracked.map(helper => {
    const state = works(helper) ? "STILL WORKING" : `${helper.state === "completed" ? "finished" : "stopped"}, see the bus or the end of its transcript`;
    return `- ${helper.name}${helper.task ? ` (${helper.task})` : ""}: ${state}\n    worktree: ${short(helper.worktree || host.projectDir)}\n    transcript: ${short(helper.transcript)}`;
  });
}

/** For the successor: which helpers of earlier sessions still run. Empty when there are none. */
export function runningHelpersBlock(project, bus = busDir()) {
  const lines = listHosts({ project, bus }).filter(host => host.state === "hosting").flatMap(linesFor);
  if (!lines.length) return "";
  return "## Helpers of the previous session are still running\n"
    + "These helpers were NOT stopped. They keep working in the old session, which stays open only for them. "
    + "Do not start them again and do not take over their files. Each report comes to you as a bus message when that helper is done, "
    + "and you are told if one stops before it finished. The old session closes by itself after the last report.\n"
    + `${lines.join("\n")}\n\n`;
}

/** After a restart of this Mac nobody follows the helpers any more; the leading session starts that again. */
export function keepProjectWatchers(project, bus = busDir()) {
  for (const host of listHosts({ project, bus })) keepWatcher(host, bus);
}

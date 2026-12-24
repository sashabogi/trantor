// The words around a helper host: what the old session is told, and what its successor is told (#17989).
import { join } from "node:path";
import { homedir } from "node:os";
import { busDir } from "../../lib/project.mjs";
import { hostHere, keepWatcher, listHosts } from "../../lib/helper-host.mjs";
import { recordProcessSession, shellCommands, transcriptsOf } from "../../lib/own-process.mjs";
import { cutOff, helperReader, holdsSession } from "../../lib/helper-watch.mjs";

export const HOST_NOTICE = "This session handed the project over and is now only a helper host. The session that took over leads. "
  + "Your helpers keep working in this process and their reports go to the new session by themselves. "
  + "Do nothing with a report that reaches you here: start no work, send no message, write no handoff. End your turn. "
  + "This session closes by itself when the last helper is done.";

export const hostContext = project => `<trantor-helper-host project="${project}">${HOST_NOTICE}</trantor-helper-host>\n`;

/** Non-empty when a starting session may not lead because it hosts helpers right now. */
export function helperHostStart(sid, project, { bus = busDir(), transcript = "", leading = false } = {}) {
  // Written down for a leading session, so its helpers are found again after a /clear.
  if (leading) recordProcessSession(sid, transcript, { bus });
  return hostHere(bus) ? hostContext(project) : "";
}

const short = path => (path.startsWith(homedir()) ? join("~", path.slice(homedir().length)) : path);

function linesFor(host) {
  let now = [];
  try { now = helperReader(transcriptsOf(host), () => shellCommands(host))(); } catch { now = host.helpers; }
  const works = helper => holdsSession(helper) && !cutOff(helper, host.bornAt);
  const tracked = now.filter(helper => !helper.nested && (works(helper) || host.helpers.some(one => one.agentId === helper.agentId)));
  return tracked.map(helper => {
    const state = works(helper) ? "STILL WORKING" : `${helper.state === "completed" ? "finished" : "stopped"}, see the bus or the end of its transcript`;
    return `- ${helper.name}${helper.task ? ` (${helper.task})` : ""}: ${state}\n    worktree: ${short(helper.worktree || host.projectDir)}\n    transcript: ${short(helper.transcript)}`;
  });
}

/** For the successor: which helpers of earlier sessions still run. Empty when there are none. */
export function runningHelpersBlock(project, bus = busDir()) {
  // Also a host that took the project back because nobody came: whoever starts now is the late successor.
  const hosts = listHosts({ project, bus });
  const lines = hosts.flatMap(linesFor);
  if (!lines.length) return "";
  const mute = hosts.find(host => host.reports?.ok === false);
  const reports = mute
    ? `NO REPORT WILL COME BY BUS: this machine cannot enrol a name for the helpers (${mute.reports.reason}). Read each helper's transcript yourself, it is listed below; \`trantor agents ${mute.sessionId}\` says who is done. `
    : "Each report comes to you as a bus message when that helper is done, and you are told if one stops before it finished. ";
  return "## Helpers of the previous session are still running\n"
    + "These helpers were NOT stopped. They keep working in the old session, which stays open only for them. "
    + `Do not start them again and do not take over their files. ${reports}The old session closes by itself after the last one.\n`
    + `${lines.join("\n")}\n\n`;
}

/** After a restart of this Mac nobody follows the helpers any more; the leading session starts that again. */
export function keepProjectWatchers(project, bus = busDir()) {
  for (const host of listHosts({ project, bus })) keepWatcher(host, bus);
}

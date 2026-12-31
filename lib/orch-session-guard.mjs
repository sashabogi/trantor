// #19157: a start hook run by hand wrote "preview-1" over the living orchestrator session, and Chat refused that
// session for hours. A real start has no transcript in its first second either, and its pane can still report the
// session before it. So a missing transcript alone refuses nothing: something must show that this is no start.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isClaudeCommand, parentRow } from "./own-process.mjs";

/** Claude Code's Bash tool starts every command in a shell that reads its snapshot first. Its hooks do not run there. */
const TOOL_SHELL = /^(?:\S*\/)?(?:ba|z|da)?sh\s[\s\S]*shell-snapshots\/snapshot-/;

/** The nearest Claude above this process by its own list of running sessions, and whether its Bash tool stands between. */
export function runningAbove({ from = process.ppid, row = parentRow, configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude") } = {}) {
  let toolShell = false;
  for (let at = from, depth = 0; at > 1 && depth < 12; depth++) {
    try {
      const listed = JSON.parse(readFileSync(join(configDir, "sessions", `${at}.json`), "utf8"));
      if (listed.sessionId && (listed.pid === undefined || Number(listed.pid) === at)) return { sessionId: String(listed.sessionId), toolShell };
    } catch { /* not a Claude, or one that is not on its list yet */ }
    const seen = row(at);
    if (!seen) break;
    if (TOOL_SHELL.test(seen.command)) toolShell = true;
    else if (isClaudeCommand(seen.command)) return { sessionId: "", toolShell };
    at = seen.ppid;
  }
  // No Claude above at all: whatever ran this, it says nothing about a session.
  return { sessionId: "", toolShell: false };
}

/** The session herdr has for a pane, or "" when nobody can say. */
export function paneSession(pane, run = spawnSync) {
  if (!pane) return "";
  try {
    const listed = run("herdr", ["agent", "list"], { encoding: "utf8", timeout: 1500 });
    if (listed.status !== 0) return "";
    const agents = (JSON.parse(listed.stdout || "{}")?.result?.agents ?? []).filter(agent => agent?.pane_id === pane);
    return agents.length === 1 ? String(agents[0].agent_session?.value ?? "") : "";
  } catch { return ""; }
}

/**
 * Why the recorded session stays, or "" when the new one may be written. Asks processes and herdr only in the
 * rare case that a written conversation would give way to one nobody has written a line of.
 */
export function keepsRecord({ previous, id, transcriptPath, source = "" }, { above = runningAbove, reported = () => paneSession(process.env.HERDR_PANE_ID || "") } = {}) {
  if (!previous?.id || previous.id === id) return "";
  if (!transcriptPath || existsSync(transcriptPath)) return "";
  if (!existsSync(previous.transcriptPath || join(dirname(transcriptPath), `${previous.id}.jsonl`))) return "";
  const running = above();
  if (running.sessionId === id) return "";
  // /clear changes the session inside one process, and the list may learn it after the hook. Any other start is a new
  // process, so one that already runs another session did not just start.
  const why = running.toolShell ? "it was run from inside a session" : running.sessionId && source !== "clear" ? `this process runs ${running.sessionId}` : "";
  return why && reported() !== id ? why : "";
}

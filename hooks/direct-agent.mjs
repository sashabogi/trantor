#!/usr/bin/env node
// #18106 PreToolUse (Bash): an orchestrator, and a helper of its session, never starts a coding agent
// outside Trantor. #18151: nobody, a seat neither, opens one in a terminal window of its own.
// Any error lets the command run.
import { failOpenAfter, readStdinWithin } from "./lib/fail-open.mjs";
import { resolveProject } from "../lib/project.mjs";
import { resolveAutonomy } from "../lib/autonomy.mjs";
import { directAgentStart } from "../lib/direct-agent.mjs";
import { terminalWindow } from "../lib/direct-terminal.mjs";

failOpenAfter(Number(process.env.TRANTOR_DIRECT_AGENT_WATCHDOG_MS || 3000));
const quiet = () => { process.stdout.write("{}"); process.exit(0); };

// What `trantor up` takes to seat each of these.
const SEATS = { codex: "codex", claude: "claude", kimi: "kimi", gemini: "gemini", dsh: "dsh" };

const message = (lead, { agent, via }) =>
  `${lead}: ${via === "script" ? "a script it runs" : "the command"} starts ${agent} directly. ` +
  "A direct run has no branch, no usage, no card, and nobody can see it in the Workspace. " +
  `Start a seat instead: \`trantor up ${SEATS[agent] ?? "<name>:<provider>"}\`, then send the brief as a contract with relay_send. ` +
  "A resumed session starts fresh there, so the brief must stand alone.";

const windowMessage = (lead, { agent }) =>
  `${lead}: the command opens ${agent} in a terminal window of its own. ` +
  "That session is outside Trantor: no card, not in the Workspace, and Trantor would start a second one beside it. " +
  "For a new project: `trantor new <name> --start <kickoff file>`. " +
  "For a project that exists: send to its orchestrator with relay_send, or ask the operator to open it in Trantor. " +
  "For more hands here: `trantor up <agent>`.";

try {
  const input = JSON.parse((await readStdinWithin(1000)) || "{}");
  const orchestrator = process.env.TRANTOR_ORCH, seat = process.env.TRANTOR_SEAT;
  if ((!orchestrator && !seat) || input.tool_name !== "Bash") quiet();
  const cwd = input.cwd || process.cwd();
  // A seat runs headless agents as part of its own work: only a window counts for it.
  const found = directAgentStart(input.tool_input?.command, { cwd, window: terminalWindow, ...(seat && { counts: () => false }) });
  if (!found) quiet();
  // The project the session was opened in: a `cd` somewhere else doesn't lift the guard.
  const project = resolveProject(process.env.CLAUDE_PROJECT_DIR || cwd);
  if (!seat && project !== orchestrator) quiet();
  const mode = resolveAutonomy(project).directAgents;
  if (mode === "allow") quiet();
  const text = (found.via === "window" ? windowMessage : message)(mode === "warn" ? "Trantor warning" : "Trantor refused this", found);
  const event = { hookEventName: "PreToolUse" };
  // kimi/bridge.mjs refuses on the top-level pair, Claude Code on permissionDecision.
  process.stdout.write(JSON.stringify(mode === "warn"
    ? { hookSpecificOutput: { ...event, additionalContext: text } }
    : { decision: "block", reason: text, hookSpecificOutput: { ...event, permissionDecision: "deny", permissionDecisionReason: text } }));
  process.exit(0);
} catch {
  quiet();
}

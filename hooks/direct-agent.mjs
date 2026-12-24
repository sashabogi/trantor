#!/usr/bin/env node
// #18106 PreToolUse (Bash): an orchestrator, and a helper of its session, never starts a coding agent
// outside Trantor. Crew seats are untouched, and any error lets the command run.
import { failOpenAfter, readStdinWithin } from "./lib/fail-open.mjs";
import { resolveProject } from "../lib/project.mjs";
import { resolveAutonomy } from "../lib/autonomy.mjs";
import { directAgentStart } from "../lib/direct-agent.mjs";

failOpenAfter(Number(process.env.TRANTOR_DIRECT_AGENT_WATCHDOG_MS || 3000));
const quiet = () => { process.stdout.write("{}"); process.exit(0); };

// What `trantor up` takes to seat each of these.
const SEATS = { codex: "codex", claude: "claude", kimi: "kimi", gemini: "gemini", dsh: "dsh" };

const message = (lead, { agent, via }) =>
  `${lead}: ${via === "script" ? "a script it runs" : "the command"} starts ${agent} directly. ` +
  "A direct run has no branch, no usage, no card, and nobody can see it in the Workspace. " +
  `Start a seat instead: \`trantor up ${SEATS[agent] ?? "<name>:<provider>"}\`, then send the brief as a contract with relay_send. ` +
  "A resumed session starts fresh there, so the brief must stand alone.";

try {
  const input = JSON.parse((await readStdinWithin(1000)) || "{}");
  const orchestrator = process.env.TRANTOR_ORCH;
  if (!orchestrator || process.env.TRANTOR_SEAT || input.tool_name !== "Bash") quiet();
  const cwd = input.cwd || process.cwd();
  const found = directAgentStart(input.tool_input?.command, { cwd });
  // The project the session was opened in: a `cd` somewhere else doesn't lift the guard.
  if (!found || resolveProject(process.env.CLAUDE_PROJECT_DIR || cwd) !== orchestrator) quiet();
  const mode = resolveAutonomy(orchestrator).directAgents;
  if (mode === "allow") quiet();
  const text = message(mode === "warn" ? "Trantor warning" : "Trantor refused this", found);
  const event = { hookEventName: "PreToolUse" };
  // kimi/bridge.mjs refuses on the top-level pair, Claude Code on permissionDecision.
  process.stdout.write(JSON.stringify(mode === "warn"
    ? { hookSpecificOutput: { ...event, additionalContext: text } }
    : { decision: "block", reason: text, hookSpecificOutput: { ...event, permissionDecision: "deny", permissionDecisionReason: text } }));
  process.exit(0);
} catch {
  quiet();
}

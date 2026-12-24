#!/usr/bin/env node
// #15450 UserPromptSubmit: every Nth prompt (TRANTOR_STANDING_RULES_EVERY, default 12) the standing
// rules come back as context, never more than once per N; sessionstart restarts the count on every
// start and compaction. Context only, never a decision; sub-agent input and anything slow fail open.
import { failOpenAfter, readStdinWithin } from "./lib/fail-open.mjs";
import { resolveProject, busDirFor } from "../lib/project.mjs";
import { isHelperHost } from "../lib/helper-host.mjs";
import { everyN, standingRulesBlock, tickPrompt, wantsStandingRules } from "../lib/standing-rules.mjs";

failOpenAfter(Number(process.env.TRANTOR_RULES_WATCHDOG_MS || 180));
const quiet = () => { process.stdout.write("{}"); process.exit(0); };

try {
  const input = JSON.parse((await readStdinWithin(80)) || "{}");
  if (input.agent_id || !input.session_id || isHelperHost(String(input.session_id))) quiet();
  const project = resolveProject(input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  if (!wantsStandingRules(project)) quiet();
  if (!tickPrompt(busDirFor(), String(input.session_id), everyN())) quiet();
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: standingRulesBlock(project) } }));
  process.exit(0);
} catch {
  quiet();
}

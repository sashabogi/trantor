#!/usr/bin/env node
// #15450 UserPromptSubmit: every Nth prompt (TRANTOR_STANDING_RULES_EVERY, default 12) the standing
// rules come back as context, never more than once per N; sessionstart restarts the count on every
// start and compaction. Context only, never a decision; sub-agent input and anything slow fail open.
import { failOpenAfter, readStdinWithin } from "./lib/fail-open.mjs";
import { resolveProject, busDirFor } from "../lib/project.mjs";
import { workCapacity } from "./lib/work-capacity.mjs";
import { workRunsShort } from "../lib/work-runs.mjs";
import { hostHere } from "../lib/helper-host.mjs";
import { everyN, standingRulesBlock, tickPrompt, wantsStandingRules } from "../lib/standing-rules.mjs";

failOpenAfter(Number(process.env.TRANTOR_RULES_WATCHDOG_MS || 650));
const quiet = () => { process.stdout.write("{}"); process.exit(0); };

try {
  const input = JSON.parse((await readStdinWithin(80)) || "{}");
  if (input.agent_id || !input.session_id || hostHere()) quiet();
  const project = resolveProject(input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  if (!wantsStandingRules(project)) quiet();
  if (!tickPrompt(busDirFor(), String(input.session_id), everyN())) quiet();
  const view = await workCapacity(project);
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: standingRulesBlock(project, workRunsShort(view.capacity, view.options)) } }));
  process.exit(0);
} catch {
  quiet();
}

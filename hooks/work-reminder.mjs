#!/usr/bin/env node
import { failOpenAfter, readStdinWithin } from './lib/fail-open.mjs';
import { resolveProject, busDirFor, readConfig } from '../lib/project.mjs';
import { workCapacity } from './lib/work-capacity.mjs';
import { workReminder } from '../lib/work-reminder.mjs';
failOpenAfter(650);
try {
  const input = JSON.parse((await readStdinWithin(60)) || '{}');
  const project = resolveProject(input.cwd || process.cwd());
  if (input.agent_id || input.tool_name !== 'Bash' || !input.session_id || process.env.TRANTOR_ORCH !== project || process.env.RELAY_AGENT || process.env.TRANTOR_SEAT) process.exit(0);
  const config = readConfig();
  if (config.localWorkReminder === 'off') process.exit(0);
  const view = await workCapacity(project);
  const text = workReminder({ ...view, command: input.tool_input?.command || '', description: input.tool_input?.description,
    config, busDir: busDirFor(), session: input.session_id });
  if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } }));
} catch {}
process.exit(0);

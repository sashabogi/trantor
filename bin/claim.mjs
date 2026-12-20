#!/usr/bin/env node
// Claim the pending handoff in the successor's own provider conversation.
import { takeoverHandoff } from "../lib/handoff-takeover.mjs";

const args = process.argv.slice(2);
const flag = name => args.includes(name);
const opt = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : null; };

try {
  const result = await takeoverHandoff({ agent: opt("--agent"), sessionId: opt("--session"),
    transcriptPath: opt("--transcript"), recap: flag("--recap") });
  if (flag("--json")) console.log(JSON.stringify(result));
  else console.log(result.context || JSON.stringify(result));
  process.exitCode = flag("--recap") && !result.recapped ? 2 : 0;
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}

#!/usr/bin/env node
// PreToolUse (#17989): a session that handed over only hosts its helpers. Their tools run as before;
// its own model may use none, so a report that wakes it can never make it lead again.
import { failOpenAfter, readStdinWithin } from "./lib/fail-open.mjs";
import { keepWatcher, markerHere, mutes } from "../lib/helper-host.mjs";
import { HOST_NOTICE } from "./lib/helper-note.mjs";

const quiet = () => { process.stdout.write("{}"); process.exit(0); };
const deny = reason => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason,
  } }));
  process.exit(0);
};

failOpenAfter(Number(process.env.TRANTOR_HELPER_HOST_WATCHDOG_MS || 5000));
try {
  const input = JSON.parse((await readStdinWithin(1000)) || "{}");
  const host = markerHere();
  if (!host) quiet();
  try { keepWatcher(host); } catch { /* the next call tries again */ }
  if (!mutes(host)) quiet();
  if (!input.agent_id) deny(HOST_NOTICE);
  // The project's mail belongs to the session that took over; a helper must not read it away.
  if (/(^|__)relay_(inbox|wait)$/.test(String(input.tool_name || ""))) deny("The project's inbox belongs to the session that took over. Go on without it and put what you need in your report.");
  quiet();
} catch {
  quiet();
}

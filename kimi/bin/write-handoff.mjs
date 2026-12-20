#!/usr/bin/env node
// trantor/kimi — save a model-authored handoff (piped on stdin) for this project; the next Kimi
// session auto-loads it on SessionStart. With --baton: ALSO open a fresh `kimi` session and close
// THIS window once it takes over (the one-command manual baton behind the handoff skill).
// Without it: just write the file. Kimi port of bin/write-handoff.mjs.
import { writeHandoff, resolveHandoffSurface } from "../../hooks/lib/handoff.mjs";
import { spawnBaton } from "./lib/handoff.mjs";

const baton = process.argv.includes("--baton");
const { projectDir: project, project: name } = resolveHandoffSurface({ sessionId: process.env.KIMI_SESSION_ID || "" });
let summary = ""; process.stdin.setEncoding("utf8");
for await (const c of process.stdin) summary += c;
if (!summary.trim()) { console.error("nothing on stdin — pipe the handoff markdown in"); process.exit(1); }
const { file } = writeHandoff({ projectDir: project, projectName: name,
  sessionId: process.env.KIMI_SESSION_ID || "", transcript: "", agent: "kimi",
  trigger: baton ? "manual-baton" : "manual-skill", summary: summary.trim(), force: true });
console.log(`handoff saved: ${file}`);

if (baton) {
  const { spawned, armed, windowId } = spawnBaton({ projectDir: project, handoffFile: file });
  if (spawned) console.log(`baton: fresh kimi session opening (the handoff loads on its SessionStart)${armed ? ` — this window (${windowId}) closes once it takes over` : " — original window left open (couldn't detect it)"}`);
  else console.log(`baton: could not spawn a fresh session (non-macOS or spawn disabled) — handoff saved, open a new session manually`);
}

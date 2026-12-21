#!/usr/bin/env node
import { isOpenCodeAgent } from "../lib/orchestrator-opencode.mjs";
import { writeHandoff, freshAuthoredHandoff } from "../hooks/lib/handoff.mjs";
import { readProviderTranscript } from "../lib/provider-transcripts.mjs";

const { project, dir, previous, reason } = JSON.parse(process.argv[2]);
let summary;
if ((["codex", "kimi"].includes(previous.agent) || isOpenCodeAgent(previous.agent)) && !freshAuthoredHandoff(project)) {
  const transcript = readProviderTranscript(previous.transcriptPath, { agent: previous.agent, cwd: dir });
  if (transcript.id !== previous.id) throw new Error("Predecessor transcript identity does not match");
  summary = "Provider transcript fallback; continue from the exchange below.\n\n"
    + transcript.messages.map(message => `${message.role}: ${message.text}`).join("\n\n");
}
const result = writeHandoff({ projectDir: dir, projectName: project, sessionId: previous.id,
  transcript: previous.transcriptPath, agent: previous.agent, trigger: `switch-${reason}`, summary, force: true });
if (!result.file) throw new Error("Canonical handoff writer returned no record");
console.log(JSON.stringify({ file: result.file }));

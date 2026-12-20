import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, join, basename } from "node:path";
import { hostId, resolveProject, readOrchSessionRecord, writeOrchSession, handoffDir } from "./project.mjs";
import { codexTranscript } from "./orchestrator-agents.mjs";
import { readProviderTranscript } from "./provider-transcripts.mjs";
import { sameSessionInstances } from "./session-instances.mjs";
import { signedPost } from "../hooks/lib/api.mjs";
import { loadPendingHandoff, recapStampPath, completeHandoffRecap } from "../hooks/lib/handoff-claims.mjs";
import { renderHandoffContext } from "../hooks/lib/handoff-context.mjs";

const canonical = path => realpathSync(resolve(path));

export function takeoverSession({ project, projectDir, agent, sessionId, transcriptPath, env = process.env }) {
  const recorded = readOrchSessionRecord(project);
  agent ||= env.CODEX_THREAD_ID ? "codex" : recorded?.agent;
  sessionId ||= agent === "codex" ? env.CODEX_THREAD_ID : env.KIMI_SESSION_ID;
  // The process environment or explicit flags identify this conversation; the shared map alone
  // may still point to the predecessor and must never choose a claimant.
  if (!sessionId || !["codex", "kimi"].includes(agent)) throw new Error("takeover needs --agent codex|kimi and --session <conversation-id> (Codex also supplies CODEX_THREAD_ID)");
  transcriptPath ||= agent === "codex"
    ? codexTranscript({ dir: projectDir, home: homedir(), env }, sessionId)?.transcriptPath
    : recorded?.id === sessionId && recorded.agent === agent ? recorded.transcriptPath : "";
  if (!transcriptPath) throw new Error("Cannot find this conversation's transcript; pass --transcript <path>");
  const transcript = readProviderTranscript(transcriptPath, { agent, cwd: projectDir });
  if (transcript.id !== sessionId || canonical(transcript.cwd) !== canonical(projectDir)) throw new Error("Transcript identity or project directory does not match this successor");
  return { agent, session_id: sessionId, transcript_path: canonical(transcriptPath) };
}

export async function takeoverHandoff({ projectDir = process.cwd(), project = resolveProject(projectDir),
  agent, sessionId, transcriptPath, recap = false, dir = handoffDir(), env = process.env,
  post = signedPost, instances = sameSessionInstances, recordSession = writeOrchSession }) {
  const session = takeoverSession({ project, projectDir, agent, sessionId, transcriptPath, env });
  if (recap) return completeHandoffRecap({ sessionId: session.session_id, transcriptPath: session.transcript_path, dir });
  let handoff = loadPendingHandoff(project, { freshSession: session, dir });
  if (!handoff) {
    // Retrying takeover must neither change the claim's byte boundary nor strand its owner.
    let stamp, pending;
    try {
      stamp = JSON.parse(readFileSync(recapStampPath(dir, session.session_id), "utf8"));
      if (basename(stamp.file) === stamp.file && stamp.file.startsWith(`${project}-`)) {
        pending = JSON.parse(readFileSync(join(dir, stamp.file), "utf8"));
      }
    } catch { /* No matching claim to retry. */ }
    if (pending && !pending.consumed && pending.claim?.expiresAt > Math.floor(Date.now() / 1000)
      && pending.claim?.session_id === session.session_id && pending.claim.token === stamp?.token
      && pending.claim.transcript_path === session.transcript_path && pending.claim.agent === session.agent) handoff = pending;
  }
  if (!handoff) throw new Error("No claimable handoff for this project (none pending or another successor owns the claim)");
  const identity = `${env.RELAY_HOST_ID || hostId()}:${project}`;
  const exceptInstanceIds = instances(identity);
  if (!exceptInstanceIds.length) throw new Error("Cannot locate this successor's relay instance; initialize its relay connection, then retry trantor takeover");
  const superseded = await post("/instance/supersede", { name: identity,
    exceptInstanceId: session.session_id, exceptInstanceIds }, { session: identity, project });
  if (!superseded.ok) throw new Error("Could not supersede the prior relay instances; retry trantor takeover");
  if (!recordSession(project, session.session_id, "takeover", { agent: session.agent, transcriptPath: session.transcript_path })) {
    throw new Error("Could not record this orchestrator conversation; retry trantor takeover");
  }
  return { handoffId: handoff.id, agent: session.agent, sessionId: session.session_id,
    transcriptPath: session.transcript_path, context: renderHandoffContext(handoff).text };
}

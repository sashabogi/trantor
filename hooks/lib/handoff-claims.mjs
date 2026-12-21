import { asString, asRecord } from "../../lib/decode.mjs";
import { readFileSync, writeFileSync, renameSync, symlinkSync, readlinkSync, unlinkSync, statSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { handoffDir } from "../../lib/project.mjs";
import { readFirstPaths, pathsReadIn } from "./handoff.mjs";

import { providerRecapEvidence } from "../../lib/provider-transcripts.mjs";

export const CLAIM_TTL_SECONDS = 600;

export function claimHandoff(record, session, now, transcriptBytes = 0, token = "") {
  if (record.consumed || !session?.session_id) return null;
  if (record.claim && record.claim.expiresAt > now) return null;
  const claim = { ...session, at: now, expiresAt: now + CLAIM_TTL_SECONDS, transcriptBytes, token };
  return { ...record, consumed: false, claim,
    states: [...(record.states || []), { state: "claimed", ts: now, by: session.session_id }] };
}

export function recapHandoff(record, { sessionId, token, replied, missed }, now) {
  if (record.consumed || record.claim?.session_id !== sessionId || record.claim?.token !== token) return null;
  if (!replied || missed.length) return null;
  return { ...record, consumed: true, consumedAt: now, consumedBy: record.claim,
    states: [...(record.states || []), { state: "recapped", ts: now, by: sessionId }] };
}

export function hasAssistantReply(body, claimedAt) {
  return body.split("\n").some(line => {
    let row;
    try { row = asRecord(JSON.parse(line)); } catch { return false; }
    if (row?.type !== "assistant" || row.isSidechain) return false;
    const timestamp = asString(row.timestamp);
    if (timestamp && Date.parse(timestamp) < claimedAt * 1000) return false;
    const content = asRecord(row.message)?.content;
    const text = asString(content);
    if (text !== null) return text.trim().length > 0;
    return Array.isArray(content) && content.some(block => {
      const b = asRecord(block);
      return b?.type === "text" && !!asString(b.text)?.trim();
    });
  });
}

// Serialize claim and recap writes; a killed hook's PID lock can be reclaimed (#11223).
function updateRecord(path, update) {
  const lock = `${path}.lock`;
  try { symlinkSync(String(process.pid), lock); }
  catch {
    try {
      const owner = readlinkSync(lock);
      try { process.kill(Number(owner), 0); return null; }
      catch (error) { if (error.code !== "ESRCH") return null; }
      if (readlinkSync(lock) !== owner) return null;
      unlinkSync(lock);
      symlinkSync(String(process.pid), lock);
    } catch { return null; }
  }
  try {
    const next = update(JSON.parse(readFileSync(path, "utf8")));
    if (!next) return null;
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2));
    renameSync(tmp, path);
    return next;
  } finally { unlinkSync(lock); }
}

export function claimHandoffFile(path, session, now = Math.floor(Date.now() / 1000)) {
  let bytes = 0;
  try { bytes = statSync(session.transcript_path).size; } catch {}
  return updateRecord(path, record => claimHandoff(record, session, now, bytes, randomUUID()));
}

export function loadPendingHandoff(project, { claim = true, freshSession = null, dir = handoffDir(), now = Math.floor(Date.now() / 1000) } = {}) {
  const prefix = `${project}-`;
  let files;
  try {
    files = readdirSync(dir).filter(f => f.startsWith(prefix) && /^\d+\.json$/.test(f.slice(prefix.length)))
      .sort((a, b) => Number(b.slice(prefix.length, -5)) - Number(a.slice(prefix.length, -5)));
  } catch { return null; }
  for (const file of files) {
    try {
      const path = join(dir, file);
      const record = JSON.parse(readFileSync(path, "utf8"));
      if (record.consumed) continue;
      if (record.claim?.expiresAt > now) return null;
      if (!claim) return record;
      const next = claimHandoffFile(path, freshSession, now);
      if (!next) return null;
      const readFirst = readFirstPaths(next.summary || "", { projectDir: next.project || process.cwd() });
      writeFileSync(recapStampPath(dir, freshSession.session_id), JSON.stringify({
        handoffId: next.id, file, token: next.claim.token, ts: now,
        mode: next.mode === "unattended" ? "unattended" : "attended", readFirst,
      }));
      return next;
    } catch { return null; }
  }
  return null;
}

export function recapStampPath(dir, sid) {
  return join(dir, `recap-pending-${String(sid).replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
}

// A recap attempt that ends without consuming leaves WHY beside the stamp (#11495): an intermittent
// red used to carry no evidence at all, and every record-side guard looks identical from the outside.
// Best-effort single write, only when a stamp exists; never changes recap semantics.
function traceRecapAttempt(stampPath, entry) {
  try { writeFileSync(`${stampPath}.attempt.json`, JSON.stringify(entry)); } catch {}
}

export function completeHandoffRecap({ sessionId, transcriptPath, dir = handoffDir(), now = Math.floor(Date.now() / 1000) }) {
  const stampPath = recapStampPath(dir, sessionId);
  let stamp;
  try { stamp = JSON.parse(readFileSync(stampPath, "utf8")); }
  catch { return { recapped: false, missed: [] }; }
  const file = stamp.file || `${stamp.handoffId}.json`;
  if (file.includes("/") || file.includes("\\")) { traceRecapAttempt(stampPath, { ts: now, sessionId, outcome: "bad-stamp-file" }); return { recapped: false, missed: [] }; }
  let missed = [];
  let guard = null, guardDetail = null, refused = null;
  let next = null;
  try {
    next = updateRecord(join(dir, file), record => {
      if (record.claim?.session_id !== sessionId || record.claim?.token !== stamp.token) { guard = "claim-identity"; return null; }
      if (record.claim.transcript_path !== transcriptPath) { guard = "transcript-path"; guardDetail = { claimPath: record.claim.transcript_path, stopPath: transcriptPath }; return null; }
      const body = readFileSync(transcriptPath).subarray(record.claim.transcriptBytes).toString("utf8");
      const agent = record.claim.agent || "claude";
      const evidence = agent === "claude"
        ? { missed: pathsReadIn(transcriptPath, stamp.readFirst || [], { projectDir: record.project || process.cwd() }).missed,
          replied: hasAssistantReply(body, record.claim.at) }
        : providerRecapEvidence(body, { agent, paths: stamp.readFirst || [], projectDir: record.project || process.cwd(), claimedAt: record.claim.at, sourceAfterMs: record.claim.sourceAfterMs, sessionId });
      missed = evidence.missed;
      const recapped = recapHandoff(record, { sessionId, token: stamp.token, ...evidence }, now);
      if (!recapped) refused = record.consumed ? "record-consumed" : (missed.length ? "missed-reads" : "no-reply");
      return recapped;
    });
  } catch (error) { traceRecapAttempt(stampPath, { ts: now, sessionId, outcome: `error:${error?.code || error?.message || "unknown"}` }); return { recapped: false, missed }; }
  if (next) unlinkSync(stampPath);
  else if (guard) traceRecapAttempt(stampPath, { ts: now, sessionId, outcome: `guard:${guard}`, ...guardDetail });
  else if (refused) traceRecapAttempt(stampPath, { ts: now, sessionId, outcome: refused, missed });
  else traceRecapAttempt(stampPath, { ts: now, sessionId, outcome: "no-record-update" });
  return { recapped: !!next, missed };
}

// Persist before emitting the reminder so subsequent turns cannot repeat it (#13061).
export function markHandoffReadReminder({ sessionId, dir = handoffDir() }) {
  try {
    return !!updateRecord(recapStampPath(dir, sessionId), stamp =>
      stamp.readReminderShown ? null : { ...stamp, readReminderShown: true });
  } catch { return false; }
}

// Called only after the failed successor has been fenced and stopped; its token cannot recap again.
export function releaseHandoffClaim(path) {
  return updateRecord(path, record => {
    const { claim, consumedBy, consumedAt, ...rest } = record;
    return { ...rest, consumed: false,
      states: [...(record.states || []), { state: "rollback", ts: Math.floor(Date.now() / 1000), by: claim?.session_id || "" }] };
  });
}

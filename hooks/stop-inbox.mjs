#!/usr/bin/env node
// trantor Stop hook — don't go idle with a peer waiting on you. Pairs with inbox-deliver.mjs; both hand
// the session's own inbox to its own model through the harness (never by driving a terminal: /send's
// self-asserted `from` made that an injection path). A Stop hook printing {"decision":"block"} makes
// the model continue. Rules: DIRECT messages only; stop_hook_active → allow; peek before claiming; any error → allow.
import { readFileSync, writeFileSync, unlinkSync, mkdirSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { resolveProject, hostId, busDir } from "../lib/project.mjs";
import { signedGet } from "./lib/api.mjs";   // signed: enforce hubs 401 unsigned reads — unsigned, T2 delivery is silently dead
import { ledgerPaths, ensureStart, anchorCursor, readCursor, readCursorStrict, writeCursor } from "./lib/inbox-ledger.mjs";
import { readArm, clearArm, markHandedOff, subagentsActive } from "./lib/handoff.mjs";
import { isHelperHost } from "../lib/helper-host.mjs";
import { unfiledQuestionTurn } from "./lib/await-operator.mjs";

import { completeHandoffRecap, markHandoffReadReminder } from "./lib/handoff-claims.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const FETCH_TIMEOUT_MS = Number(process.env.RELAY_STOP_TIMEOUT_MS || 1500);

function sanitize(s) { return String(s == null ? "" : s).replace(/[\x00-\x1f\x7f-\x9f]/g, " "); }
const allow = () => { process.stdout.write("{}"); process.exit(0); };

function readStdin() {
  return new Promise(res => {
    let d = ""; process.stdin.setEncoding("utf8");
    process.stdin.on("data", c => { d += c; });
    process.stdin.on("end", () => res(d));
    setTimeout(() => res(d), 500);
  });
}


// ---- the metronome: never park while a dispatched contract is stalled. Only a contract the hub calls
// `stalled` blocks, ONCE; open-and-healthy is what "in progress" looks like. `abandoned` never blocks
// (it was `stalled` long enough to be told). Fail-open throughout: a down hub must never trap a session.
const OVERDUE_MS = (() => {
  const raw = process.env.TRANTOR_CONTRACT_OVERDUE_MS;
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 10 * 60 * 1000;
})();

function seenPath(kind, session) {
  const safe = String(session).replace(/[^A-Za-z0-9_.-]/g, "_");
  return join(busDir(), `stop-${kind}-seen-${safe}.json`);
}

function readSeen(path) {
  try {
    const ids = JSON.parse(readFileSync(path, "utf8"));
    return new Set(Array.isArray(ids) ? ids.map(String) : []);
  } catch { return new Set(); }
}

function writeSeen(path, seen) {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmp, JSON.stringify([...seen]) + "\n");
    renameSync(tmp, path);
    return true;
  } catch {
    try { unlinkSync(tmp); } catch {}
    return false;
  }
}

function remindUnfiledQuestion(input, project, instanceId) {
  if (!project || process.env.TRANTOR_ORCH !== project || process.env.TRANTOR_SEAT ||
      process.env.RELAY_AGENT || input.agent_id || !instanceId) return false;
  const turn = unfiledQuestionTurn(input.transcript_path, input.last_assistant_message);
  if (!turn) return false;
  const path = seenPath("question", instanceId);
  if (readSeen(path).has(turn) || !writeSeen(path, [turn])) return false;
  const reason = "File the open question now with relay_ask to person:<id> for the owner or named manager, or to recorder for a Capture ticket question.";
  process.stdout.write(JSON.stringify({ decision: "block", reason }));
  return true;
}

async function stalledContractCheck({ session, project, instanceId }) {
  if (process.env.RELAY_STOP_CONTRACTS === "0") return allow();
  let contracts = [];
  try {
    const r = await signedGet(`/contracts?session=${encodeURIComponent(session)}&project=${encodeURIComponent(project)}&overdueMs=${OVERDUE_MS}`,
      { timeoutMs: FETCH_TIMEOUT_MS, session, instance: instanceId, project });
    if (!r.ok) return allow();
    contracts = r.json?.contracts || [];
  } catch { return allow(); }

  // The hub owns the verdict now (it also knows the abandon window). An older hub that does not send
  // `disposition` falls back to the original predicate, so a new hook against an old hub is unchanged.
  const stalled = contracts.filter(c => c.disposition
    ? c.disposition === "stalled"
    : (!c.answered && (!c.assigneeOnline || c.ageMs >= OVERDUE_MS)));
  const abandoned = contracts.filter(c => c.disposition === "abandoned");
  if (!stalled.length) return allow();

  const path = seenPath("stalled", session);
  const seen = readSeen(path);
  const fresh = stalled.filter(c => !seen.has(String(c.id)));
  if (!fresh.length) {
    process.stderr.write(`[trantor] ${stalled.length} stalled contract(s) already surfaced for ${sanitize(session)}; allowing stop\n`);
    return allow();
  }
  for (const contract of stalled) seen.add(String(contract.id));
  // Persist before blocking: if the harness stops this process immediately after reading stdout,
  // the next Stop must still know this exact stalled episode was already surfaced.
  if (!writeSeen(path, seen)) return allow();

  const mins = (ms) => (ms >= 60000 ? `${Math.round(ms / 60000)}m` : `${Math.round(ms / 1000)}s`);
  // #15653: a budget-held seat stays online and used to read as running. Its status names the hold
  // and the release; say that instead of "online", so nobody tells the operator it is working.
  const isHeld = c => /^held\b/i.test(String(c.assigneeStatus || ""));
  const lines = fresh.slice(0, 6).map(c => {
    const health = isHeld(c) ? `HELD, NOT RUNNING: "${sanitize(c.assigneeStatus)}"`
      : c.assigneeOnline ? `online, status "${sanitize(c.assigneeStatus || "?")}"`
      : c.assigneeLastSeenMs == null ? "never seen on the bus"
      : `LAST SEEN ${mins(c.assigneeLastSeenMs)} ago`;
    return `- ${sanitize(c.to)} (${health}) — asked ${mins(c.ageMs)} ago: "${sanitize(String(c.text).slice(0, 120))}"`;
  }).join("\n");

  const ghosts = abandoned.length
    ? `\n\nAlso ${abandoned.length} contract(s) are ABANDONED — their assignee has been gone long enough ` +
      `that they can never be answered (${abandoned.slice(0, 3).map(c => sanitize(c.to)).join(", ")}). ` +
      `They no longer block you and you will not be told again. If that work still matters, reassign it.`
    : "";

  const held = fresh.some(isHeld)
    ? `\n\nA HELD seat is paused, not working: run the release its status names to start it again, or reassign the work. Do not report it as running.`
    : "";
  const reason =
    `You dispatched ${fresh.length} NEW contract(s) that have gone quiet, and you were about to go idle:\n` +
    lines + ghosts + held + `\n\n` +
    `Do not just wait, and do not ask the human to check. Use relay_contracts to see everything you are owed, ` +
    `relay_peers to see whether the seat is alive, and relay_send to ask it directly. If a seat is down, say so and ` +
    `either swap it (\`trantor swap <agent>\`) or reassign the work. If the work is genuinely still running, say that ` +
    `plainly and stop. This check will not block you a second time.`;

  process.stdout.write(JSON.stringify({ decision: "block", reason }));
  process.exit(0);
}

async function main() {
  const raw = await readStdin();
  let input = {};
  try { input = JSON.parse(raw || "{}"); } catch {}

  if (process.env.RELAY_STOP_INBOX === "0") return allow();
  if (isHelperHost(String(input.session_id || ""))) return allow();   // #17989: nothing keeps a helper host going
  const recap = completeHandoffRecap({ sessionId: String(input.session_id || ""), transcriptPath: input.transcript_path || "" });
  if (recap?.missed.length && !input.stop_hook_active
    && markHandoffReadReminder({ sessionId: String(input.session_id || "") })) {
    process.stdout.write(JSON.stringify({ decision: "block", reason: `Read these handoff files before recapping: ${recap.missed.join(", ")}` }));
    return;
  }
  // A retry may satisfy the recap evidence, but must never loop the inbox block (#11223).
  if (input.stop_hook_active) return allow();

  const projectDir = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();

  // A Stop IS the turn boundary, so an armed baton fires here, detached, with the arming cleared FIRST.
  // #6528: not while a backgrounded sub-agent is still mid-flight; the arm STAYS for the next Stop.
  try {
    const armed = readArm(input.session_id || "");
    if (armed && armed.transcript && !armed.helpersKept && subagentsActive(armed.transcript)) {
      process.stderr.write("[trantor] turn boundary reached but sub-agents are still active — the armed baton stays armed for the next boundary\n");
    } else if (armed) {
      clearArm(input.session_id || "");
      const kid = spawn(process.execPath, [join(HERE, "handoff-now.mjs"),
        armed.projectDir || projectDir, String(input.session_id || ""), armed.transcript || "",
        armed.reason || "context-warn", armed.windowId || "", armed.tty || ""],
        { detached: true, stdio: "ignore" });
      kid.unref();
      // Mark it here, on the path that actually fired, so a session parked above the warn line
      // cannot re-arm and re-fire every tick.
      try { markHandedOff(String(input.session_id || ""), Number(armed.tokens) || 0); } catch {}
      process.stderr.write("[trantor] turn boundary reached — firing the armed baton\n");
    }
  } catch {}
  // Mirror the other hooks: a home-directory session isn't project work and isn't on the bus.
  if (!process.env.RELAY_SESSION && !process.env.RELAY_PROJECT && projectDir === homedir()) return allow();

  // Identity resolved EXACTLY as mcp.mjs / heartbeat.mjs / inbox-deliver.mjs do, so we read the same
  // peer's inbox the relay registered.
  const project = resolveProject(projectDir);
  const session = process.env.RELAY_SESSION
    || (process.env.RELAY_AGENT ? `${process.env.RELAY_AGENT}:${project}` : `${hostId()}:${project}`);

  // Share inbox-deliver.mjs's cursor: ONE local delivery ledger, so a message injected mid-turn is never
  // re-surfaced here, and vice versa.
  // Same instance id + per-instance cursor as inbox-deliver:
  // T1 and T2 share one ledger within a session; a baton twin gets its own.
  const instanceId = String(input.session_id || "");
  const paths = ledgerPaths(session, instanceId);
  const sessionPaths = instanceId ? ledgerPaths(session, "") : paths;
  const sessionSaved = readCursor(sessionPaths);
  const current = readCursorStrict(paths);
  let cursor = 0;
  if (current.valid) {
    cursor = Math.max(current.value, sessionSaved);
  } else {
    // No cursor yet: no poll has succeeded this session. Anchor to session start (the same ledger
    // inbox-deliver uses) so a message that arrived on this session's watch still blocks the stop,
    // while the backlog from before it never does.
    const startTs = ensureStart(paths);
    try {
      const seed = await signedGet(`/inbox?session=${encodeURIComponent(session)}&since=0&peek=1`, { timeoutMs: FETCH_TIMEOUT_MS, session, instance: instanceId, project });
      if (!seed.ok) return allow();
      cursor = Math.max(anchorCursor(seed.json?.messages, startTs), Number(seed.json?.deliveredUpTo) || 0, sessionSaved);
      writeCursor(paths, cursor, { force: current.exists });
      if (cursor > 0 && seed.json?.superseded !== true && sessionPaths !== paths) writeCursor(sessionPaths, cursor);
    } catch { return allow(); }
  }

  let messages = [];
  let floor = cursor;
  try {
    // PEEK: look without claiming delivery. We may yet decide to let the stop through.
    const peek = await signedGet(`/inbox?session=${encodeURIComponent(session)}&since=${cursor}&peek=1`, { timeoutMs: FETCH_TIMEOUT_MS, session, instance: instanceId, project });
    if (!peek.ok) return allow();
    // Superseded twin (instance-keys contract): a newer instance claimed the baton — this session
    // stands down. Blocking ITS stop over messages the new instance will handle would trap it.
    if (peek.json?.superseded === true) return allow();
    const hubDelivered = Number(peek.json?.deliveredUpTo) || 0;
    floor = peek.json?.rewound === true ? 0 : Math.max(cursor, hubDelivered);
    messages = (peek.json?.messages || []).filter(m => Number(m?.id) > floor);
  } catch { return allow(); }        // hub down — never trap the session

  const direct = messages.filter(m => m.to === session);
  if (!direct.length) {
    if (remindUnfiledQuestion(input, project, instanceId)) return process.exit(0);
    return stalledContractCheck({ session, project, instanceId });
  }

  // Committed now: claim delivery for real so neither inbox-deliver nor the deferred waker repeats it.
  let next = Math.max(floor, ...direct.map(m => Number(m?.id) || 0));
  try {
    const claim = await signedGet(`/inbox?session=${encodeURIComponent(session)}&since=${cursor}`, { timeoutMs: FETCH_TIMEOUT_MS, session, instance: instanceId, project });
    if (claim.ok) {
      const claimed = Number(claim.json?.cursor);
      if (Number.isSafeInteger(claimed) && claimed > next) next = claimed;
    }
  } catch {}
  writeCursor(paths, next);
  if (sessionPaths !== paths) writeCursor(sessionPaths, next);

  const lines = direct.map(m => `- 📨 from ${sanitize(m.from)}: ${sanitize(m.text)}`).join("\n");
  const reason =
    `You have ${direct.length} unread DIRECT message(s) from another agent session, and you were about to go idle:\n` +
    lines + `\n\n` +
    `Handle them before stopping. If a peer is waiting on you, reply with relay_send (to their session id) ` +
    `and do whatever they need. If it only needs an acknowledgement, send a short one. ` +
    `Then you may stop — this check will not block you a second time.`;

  process.stdout.write(JSON.stringify({ decision: "block", reason }));
  process.exit(0);
}

main().catch(() => { try { process.stdout.write("{}"); } catch {} process.exit(0); });

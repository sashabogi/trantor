import { isActivityEvent, activityEvent } from "../../lib/activity-feed.mjs";
import { verifyGateStale } from "../../lib/verify-gate-state.mjs";
import { readConfig } from "../../lib/project.mjs";
import { staleTesting } from "../testing-reminder.mjs";
import { captureWaiting } from "../capture-waiting.mjs";
/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-conditional-empty-object-spread -- SAFETY: Card wire envelopes and omission semantics are a compatibility contract; this module is a mechanical extraction with unchanged suites. */
import { captureProgress } from "../capture-progress.mjs";
import { captureKey, findCapture, rememberCapture } from "../capture-keys.mjs";
import { recorder } from "../../lib/capture/intake-state.mjs";
import { captureThread, openQuestion } from "../capture-thread.mjs";
import { cardRow } from "../../lib/capture/status.mjs";
import { approvalRefusal, captureNeedsApproval, startsWork } from "../capture-approval.mjs";
import { LESSON_ROLES, classifyLesson, lessonProjects, migrateLessons } from "../../lib/lessons.mjs";
import { recordCardVerdict } from "../../lib/card-acceptance.mjs";
import { seatWorkFlags } from "../../lib/capacity.mjs";
import { isOrchestrator, projectOrchestrator } from "../project-lead.mjs";
import { tasksResponse } from "../tasks-response.mjs";
import { applyGate, gateChange } from "../card-gate.mjs";
import { applyTry, leaveTesting, tryChange, waitsForTry } from "../card-try.mjs";
import { decorateUnmerged } from "../../lib/unmerged.mjs";

// Board reads need counts. Keep logs, history, checklists and Capture conversations on detail reads (#6983).
const SLIM_DROP = new Set(["log", "history", "checklist", "captureThread", "captureReplyKeys", "captureRedirectKeys", "captureBumps", "crewQuestion", "tryAnswer"]);
// #7968: the shape hollow-move.mjs posts — { base, changed[], unindexed[], dependents } or
// { unavailable: true }; anything else is dropped so a stray payload cannot bloat the log.
const BLAST_PATHS_MAX = 40;
// #11142: the fleet-wide cap evicts done/stale cards oldest-first, never an open one.
const TASK_CAP = 2000, TASK_TRIM_TO = 1750;
const EVICTABLE = new Set(["done", "stale"]);
function trimTasks(state) {
  if (state.tasks.length <= TASK_CAP) return;
  let drop = state.tasks.length - TASK_TRIM_TO;
  state.tasks = state.tasks.filter(t => drop <= 0 || !EVICTABLE.has(t.status) || (drop--, false));
}

function cleanBlast(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  if (v.unavailable) return { unavailable: true };
  const paths = (a) => (Array.isArray(a) ? a : []).map(p => String(p).slice(0, 200)).filter(Boolean).slice(0, BLAST_PATHS_MAX);
  const dependents = Number(v.dependents);
  if (!Number.isInteger(dependents) || dependents < 0) return null;
  return { base: String(v.base || "").slice(0, 40), changed: paths(v.changed), unindexed: paths(v.unindexed), dependents };
}
function slimCard(t) {
  const out = {};
  for (const k of Object.keys(t)) if (!SLIM_DROP.has(k)) out[k] = t[k];
  // Keep the ·N the board renders, so slimming costs a reader nothing visible.
  out.logCount = Array.isArray(t.log) ? t.log.length : 0;
  out.checklistCount = Array.isArray(t.checklist) ? t.checklist.length : 0;
  out.checklistDone = Array.isArray(t.checklist) ? t.checklist.filter(item => item.done || !!item.dropped).length : 0;
  return out;
}

function isSeatMover(state, auth, mover) {
  if (auth?.identity?.kind === "human") return false;
  const peerKind = String(state.peers?.[mover]?.kind || "");
  if (peerKind === "orch" || peerKind === "human") return false;
  if (auth?.identity?.kind === "orch") return false;
  return true;
}

function missingChecklistEvidence(checklist) {
  if (!Array.isArray(checklist) || !checklist.length) return [];
  const missing = [];
  for (let i = 0; i < checklist.length; i++) {
    const item = checklist[i];
    const hasDrop = typeof item?.dropped === "string" && item.dropped.trim() !== "";
    const hasEvidence = item?.done === true && typeof item?.evidence === "string" && item.evidence.trim() !== "";
    if (hasDrop || hasEvidence) continue;
    missing.push({
      index: i,
      text: String(item?.text ?? ""),
      reason: item?.done ? "ticked without evidence" : "not ticked",
    });
  }
  return missing;
}

/** The plain card: every /task that is not a rolling sub-agent or background-agent card, and
 *  every Capture ticket the owner files out of the hub intake. */
export function fileCard(ctx, b, { project, status, ts, capture, signer = b.by }) {
  const { state, cleanChecklist, cleanDrill, appendTaskNote, appendCardEvent, subFp, now } = ctx;
  const t = { id: ++state.taskSeq, project, revision: 0, title: String(b.title||"").slice(0,200),
    assignee: b.assignee || "", status,
    phase: String(b.phase || "").slice(0, 40),   // explicit phase tag (FLOW v2) — wins over title-prefix inference
    source: String(b.source || "").slice(0, 20), // e.g. "git" (backfill), "todo", "cc-subagent" — provenance
    // economics: how this card's cost should be counted. costKind discriminates the source so the
    // dashboard can show notional (plan-covered) vs real spend inline-but-differentiated.
    costKind: String(b.costKind || "").slice(0, 24),         // subagent-notional|orchestrator-notional|crew-subscription|scrooge-real
    costUsd: (typeof b.costUsd === "number" && isFinite(b.costUsd)) ? b.costUsd : null,
    costNote: String(b.costNote || "").slice(0, 80),
    effort: String(b.effort || "").slice(0, 12),
    tokens: (b.tokens && typeof b.tokens === "object") ? {
      input: Number(b.tokens.input) || 0, output: Number(b.tokens.output) || 0,
      cacheWrite: Number(b.tokens.cacheWrite) || 0, cacheRead: Number(b.tokens.cacheRead) || 0,
    } : null,
    difficulty: ["easy","medium","hard"].includes(b.difficulty) ? b.difficulty : "",
    model: String(b.model || "").slice(0, 60),
    deps: Array.isArray(b.deps) ? [...new Set(b.deps.map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 20) : [],
    by: b.by || "", ts, updated: ts,
    history: [{ to: status, by: b.by || "", ts }] };
  { const cl = cleanChecklist(b.checklist); if (cl?.length) t.checklist = cl; }   // #5624 — rides `extra`, survives restarts
  { const dr = cleanDrill(b.drill); if (dr) t.drill = dr; }                        // #6452 — the card's drill line, rides `extra`
  if (b.source === "cc-subagent") { t._fp = subFp(b.title); if (b.agentType) t._atype = String(b.agentType).slice(0, 40); if (b.agentId) t._aid = String(b.agentId).slice(0, 80); if (b.parent) t.parent = String(b.parent).slice(0, 120); t.count = 1; if (t.status === "doing") { t._everStarted = true; t._inflight = 1; } }
  const isCapture = !!capture && t.source === "capture";
  if (isCapture) {
    t.recorded_by = recorder(b.recorded_by, signer);
    t.machine = String(b.machine || "").slice(0, 64);
  }
  // A Capture ticket in an ASK project waits for the owner; whoever filed it cannot pre-assign it.
  const waits = isCapture && captureNeedsApproval(state, project, t.recorded_by, ctx.leases);
  if (waits) { t.needsApproval = true; t.assignee = ""; }
  appendTaskNote(t, b, ts);
  rememberCapture(state, project, "card", capture, t.id, now());
  state.tasks.push(t); trimTasks(state);
  if (waits) appendCardEvent("created", t, b.by, null, status, { needsApproval: true });
  else if (isCapture) appendCardEvent("created", t, b.by, null, status, { needsApproval: false });
  else appendCardEvent("created", t, b.by, null, status);
  return t;
}

export async function routeCards({ req, res, q, P, auth, ctx }) {
  const {
    state, body, json, crossProjectGuard, touch, canon, filterReadable,
    appendEvent, appendCardEvent, now, markDirty, stripNulText,
    appendTaskLog, appendTaskNote, copyTask, copyMessage, cleanChecklist, cleanChecklistNote, cleanDrill, hasDrillLine, linkCommitToFocus,
    derivePhases, PROPOSAL_CAP, propFp, healthOf, REAP_GRACE_MS, subFp,
    prunePeers, canRead, HUB_VERSION, cmpSemver, isCardEvent, fmtAge, hubSend,
    ONLINE_MS, PEER_TTL_MS, AUTH_MODE, scopeAllows, callerProject,
  } = ctx;
    if (req.method === "POST" && P === "/task") {           // create a card
      const b = await body(req);
      const cpg = crossProjectGuard(auth, P, b);
      if (!cpg.ok) return json(res, cpg.code, { error: cpg.error });
      if (!auth?.nameless) touch(b.by, undefined, b.project, undefined, auth);
      // Who recorded a ticket can settle whether it needs a yes, so an agent only says that it was itself.
      if (auth?.identity && auth.identity.kind !== "human") delete b.recorded_by;
      if (b.title !== undefined) b.title = stripNulText(b.title);
      if (b.note !== undefined) b.note = stripNulText(b.note);
      const st0 = ["todo","doing","testing","failed","done","blocked"].includes(b.status) ? b.status : "todo";
      // optional historical ts (backfill from git/import) — accept a past epoch-ms; else now().
      const ts0 = (Number.isFinite(b.ts) && b.ts > 0 && b.ts <= now() + 864e5) ? Math.floor(b.ts) : now();
      const proj0 = canon(String(b.project || "").slice(0,80));
      const capture = captureKey(String(b.note || "").split(/\r?\n/, 1)[0]);
      const priorCapture = findCapture(state, proj0, "card", capture, now());
      if (priorCapture) return json(res, 200, { ok: true, task: state.tasks.find(t => t.id === priorCapture.id) ?? { id: priorCapture.id, project: proj0 }, deduped: true });
      // Rolling dedup for auto cost-tracking sub-agent cards (source:"cc-subagent"). Collapse identical
      // invocations into ONE card per (project + normalized title): bump count, accumulate cost + tokens.
      // Keeps full board/economics visibility without the hundreds-of-dupes explosion in the FLOW view.
      if (b.source === "cc-subagent") {
        // Server-side guard (defense in depth): an OLD client hook can mis-resolve a parent transcript and
        // POST a wildly inflated notional cost. Reject implausible cc-subagent costs here. (Real agents top
        // out ~40M cache-read / ~$30 — see the v0.17.37 fix.)
        const cr = (b.tokens && typeof b.tokens === "object") ? Number(b.tokens.cacheRead) || 0 : 0;
        if (cr > 50e6 || (typeof b.costUsd === "number" && b.costUsd > 50)) {
          b.costUsd = null; b.tokens = null; b.costNote = "rejected-implausible-cost (hub guard)";
        }
        // Native SubagentStart/Stop carry agent_id (robust start↔stop pairing key) + parent (nest the sub-
        // agent under the spawning session's focus card). agentType lets an enrich find its create card.
        const agentId = b.agentId ? String(b.agentId).slice(0, 80) : "";
        const parent = b.parent ? String(b.parent).slice(0, 120) : "";
        const atype = b.agentType ? String(b.agentType).slice(0, 40) : "";
        // ENRICH (native SubagentStart): the sub-agent spawned — attach agent_id + parent to the in-flight
        // "doing" card the PreToolUse create already made. Match the newest agent_id-less doing card for this
        // (project, agentType). If none (a spawn with no matching PreToolUse — rare), CREATE one keyed by
        // agent_id so nothing orphans. Idempotent: a repeat enrich for a known agent_id is a no-op.
        if (b.enrich) {
          if (!agentId) return json(res, 200, { ok: true, ignored: "enrich-without-agentId" });
          const already = state.tasks.find(x => x.source === "cc-subagent" && x.project === proj0 && x._aid === agentId);
          if (already) return json(res, 200, { ok: true, task: already, deduped: true, enriched: true });
          let cand = state.tasks
            .filter(x => x.source === "cc-subagent" && x.project === proj0 && !x._aid && x.status === "doing" && (atype ? x._atype === atype : true))
            .sort((a, c) => (c.ts || 0) - (a.ts || 0))[0];
          if (cand) {
            cand = copyTask(cand);
            cand._aid = agentId; if (parent && !cand.parent) cand.parent = parent; cand.updated = ts0;
            appendTaskNote(cand, b, ts0);
            markDirty(); return json(res, 200, { ok: true, task: cand, deduped: true, enriched: true });
          }
          const title = String(atype || "subagent").slice(0, 180);
          const t = { id: ++state.taskSeq, project: proj0, title, assignee: `${atype}:${proj0}`,
            status: "doing", phase: "sub-agents", source: "cc-subagent", costKind: "subagent-notional",
            costUsd: null, costNote: "", effort: "", tokens: null, difficulty: "", model: "", deps: [],
            parent: parent || undefined, by: b.by || "", ts: ts0, updated: ts0,
            history: [{ to: "doing", by: b.by || "", ts: ts0 }] };
          t._fp = subFp(title); t._atype = atype; t._aid = agentId; t.count = 1; t._everStarted = true; t._inflight = 1;
          appendTaskNote(t, b, ts0);
          state.tasks.push(t); appendCardEvent("created", t, b.by, null, "doing");
          markDirty(); return json(res, 200, { ok: true, task: t, created: true });
        }
        // A "start" ping (PreToolUse subagent-start.mjs) posts status:"doing" with NO cost/tokens so sub-agent
        // work shows IN PROGRESS while it runs; the SubagentStop "done" post (with cost) flips it.
        const isStart = st0 === "doing" && b.costUsd == null && !b.tokens;
        const fp = subFp(b.title);
        // Pair by agent_id first (robust — survives title differences between start & stop); fall back to the
        // title fingerprint for legacy clients / the PreToolUse-only path that predates agent_id.
        let ex = (agentId && state.tasks.find(x => x.source === "cc-subagent" && x.project === proj0 && x._aid === agentId))
          || state.tasks.find(x => x.source === "cc-subagent" && x.project === proj0 && x._fp === fp);
        if (ex) {
          ex = copyTask(ex);
          if (parent && !ex.parent) ex.parent = parent;
          if (agentId && !ex._aid) ex._aid = agentId;
          if (isStart) {
            // another dispatch of the same sub-agent began — count the invocation, mark in-flight, no cost
            ex.count = (ex.count || 1) + 1;
            ex._inflight = (ex._inflight || 0) + 1; ex._everStarted = true;
            if (ex.status === "done") { (ex.history ||= []).push({ from: "done", to: "doing", by: b.by || "", ts: ts0 }); appendCardEvent("moved", ex, b.by, "done", "doing"); }
            ex.status = "doing"; ex.ts = ts0; ex.updated = ts0;
            appendTaskNote(ex, b, ts0);
            markDirty(); return json(res, 200, { ok: true, task: ex, deduped: true, count: ex.count, started: true });
          }
          // a completion (SubagentStop) or recost: accumulate cost, retire one in-flight, flip to done when none remain
          if (typeof b.costUsd === "number" && isFinite(b.costUsd)) ex.costUsd = (ex.costUsd || 0) + b.costUsd;
          if (b.tokens && typeof b.tokens === "object") {
            ex.tokens ||= { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
            ex.tokens.input += Number(b.tokens.input) || 0; ex.tokens.output += Number(b.tokens.output) || 0;
            ex.tokens.cacheWrite += Number(b.tokens.cacheWrite) || 0; ex.tokens.cacheRead += Number(b.tokens.cacheRead) || 0;
          }
          if (b.model && !ex.model) ex.model = String(b.model).slice(0, 60);
          // upgrade a bare agentType-only fallback title with the completion's real (prompt-derived) title
          if (b.title && ex._atype && (ex.title === ex._atype) && subFp(b.title) !== subFp(ex.title)) { ex.title = String(b.title).slice(0, 200); ex._fp = subFp(ex.title); }
          if (ex._everStarted) ex._inflight = Math.max(0, (ex._inflight || 1) - 1);
          else ex.count = (ex.count || 1) + 1;   // legacy path: a stop with no prior start (old sessions) still counts the run
          const wasDoing = ex.status === "doing";
          ex.status = (ex._everStarted && ex._inflight > 0) ? "doing" : "done";
          if (wasDoing && ex.status === "done") { (ex.history ||= []).push({ from: "doing", to: "done", by: b.by || "", ts: ts0 }); appendCardEvent("moved", ex, b.by, "doing", "done"); }
          ex.ts = ts0; ex.updated = ts0;
          appendTaskNote(ex, b, ts0);
          markDirty(); return json(res, 200, { ok: true, task: ex, deduped: true, count: ex.count });
        }
      }
      // Background/child agents (CC Notification hook: agent_needs_input / agent_completed) — the fork/`--agent`/
      // subtask population that never hits the Task-tool sub-agent path. Carded as a DISTINCT source so they
      // never double-count against cc-subagent notional cost. Keyed by agent id to fold needs_input→completed.
      if (b.source === "cc-bg-agent") {
        const bgId = b.agentId ? String(b.agentId).slice(0, 120) : "";
        // never double-card a sub-agent already tracked by SubagentStart/Stop (cc-subagent) — a Notification
        // for the same agent is redundant, so drop it.
        if (bgId && state.tasks.some(x => x.source === "cc-subagent" && x._aid === bgId)) {
          return json(res, 200, { ok: true, ignored: "already-tracked-as-cc-subagent" });
        }
        const nt = String(b.notificationType || "").slice(0, 40);
        const target = nt === "agent_completed" ? "done" : (nt === "agent_needs_input" ? "blocked" : "doing");
        let ex = bgId && state.tasks.find(x => x.source === "cc-bg-agent" && x.project === proj0 && x._aid === bgId);
        if (ex) {
          ex = copyTask(ex);
          const from = ex.status; ex.status = target; ex.ts = ts0; ex.updated = ts0;
          if (b.parent && !ex.parent) ex.parent = String(b.parent).slice(0, 120);
          if (b.title && b.title.length > (ex.title || "").length) ex.title = String(b.title).slice(0, 200);
          if (from !== target) { (ex.history ||= []).push({ from, to: target, by: b.by || "", ts: ts0 }); appendCardEvent("moved", ex, b.by, from, target); }
          appendTaskNote(ex, b, ts0);
          markDirty(); return json(res, 200, { ok: true, task: ex, deduped: true });
        }
        const bt = { id: ++state.taskSeq, project: proj0, title: String(b.title || b.agentType || "background agent").slice(0, 200),
          assignee: String(b.assignee || "").slice(0, 60), status: target, phase: "sub-agents",
          source: "cc-bg-agent", costKind: "", costUsd: null, costNote: "", effort: "", tokens: null,
          difficulty: "", model: "", deps: [], parent: b.parent ? String(b.parent).slice(0, 120) : undefined,
          by: b.by || "", ts: ts0, updated: ts0, history: [{ to: target, by: b.by || "", ts: ts0 }] };
        if (bgId) bt._aid = bgId; if (b.agentType) bt._atype = String(b.agentType).slice(0, 40);
        appendTaskNote(bt, b, ts0);
        state.tasks.push(bt); trimTasks(state);
        appendCardEvent("created", bt, b.by, null, target);
        markDirty(); return json(res, 200, { ok: true, task: bt, created: true });
      }
      const gate = gateChange({ state, leases: ctx.leases, authMode: AUTH_MODE, scopeAllows, canon }, auth, b);
      if (gate?.error) return json(res, gate.code, { error: gate.error });
      const tryIt = tryChange({ state, leases: ctx.leases, authMode: AUTH_MODE, scopeAllows, canon }, auth, b, null, st0);
      if (tryIt?.error) return json(res, tryIt.code, { error: tryIt.error });
      const t = fileCard(ctx, b, { project: proj0, status: st0, ts: ts0, capture, signer: auth?.identity?.name || b.by });
      applyGate(t, gate, appendTaskLog);
      applyTry(t, tryIt, { appendTaskLog, now });
      if (ctx.leases?.policies.has(proj0) && capture && t.source === "capture") {
        appendEvent("capture.new", proj0, t.by, { taskId: t.id });
      }
      // A COMMIT closes the focus. A focus card says "this session is working on X right now"; the
      // commit is X arriving, so the card that was rolling forever now completes with the commit
      // attached to it — the board finally shows a finished unit of work instead of an open card
      // whose title keeps changing. The next prompt opens a fresh one.
      if (b.source === "git" && st0 === "done") linkCommitToFocus(t, b.by);
      markDirty(); return json(res, 200, { ok: true, task: t });
    }
    if (req.method === "POST" && P === "/task/update") {    // move/edit a card
      let b = await body(req);
      const testingChecklistError = (card) => {
        if (!card || b.status !== "testing" || card.status === "testing" || card.source === "bridge") return null;
        if (!Array.isArray(card.checklist) || !card.checklist.length) return null;
        const mover = String(auth?.identity?.name || b.by || "").slice(0, 120);
        if (!isSeatMover(state, auth, mover) || isOrchestrator(ctx, card.project, mover)) return null;
        const missing = missingChecklistEvidence(card.checklist);
        if (!missing.length) return null;
        const list = missing.map(m => `#${m.index} "${m.text}" (${m.reason})`).join("; ");
        return {
          error: `checklist evidence required on card #${card.id} before testing: ${list} — tick each item with relay_task_check(evidence: ...) or close it with dropped: "<reason>"`,
          id: card.id,
          status: card.status,
          missing,
        };
      };
      const waiting = state.tasks.find(x => x.id === Number(b.id));
      if (waiting?.status === "done" && b.live === undefined && typeof b.note === "string" && /^\s*Live:/i.test(b.note)) {
        return json(res, 400, { error: "Your client is too old for live marks. Update your plugin and use the live field or run trantor card live <id> --where <place> --sha <sha>." });
      }
      if (b.live !== undefined) {
        const signer = auth?.identity?.name;
        const project = waiting?.project;
        if (!auth?.pubkey || auth.warning || !isOrchestrator(ctx, project, signer)
            || callerProject(auth) !== project || b.project !== project || !scopeAllows(auth.identity, project, "write")) {
          return json(res, 403, { error: "signed project orchestrator required for deployment verification" });
        }
        if (waiting.status !== "done" || (b.status !== undefined && b.status !== "done")) {
          return json(res, 409, { error: "close the card before verifying deployment" });
        }
        const where = typeof b.live?.where === "string" ? b.live.where.trim() : "";
        const sha = b.live?.sha;
        if (!where || where.length > 500 || typeof sha !== "string" || !/^[a-f0-9]{7,64}$/i.test(sha)) {
          return json(res, 400, { error: "deployment location and commit SHA required" });
        }
        // Verification is a separate edit. Preserve the closing move, its author and its drill.
        b = { id: waiting.id, by: signer, live: { at: now(), where, sha }, note: b.note,
          expectedRevision: waiting.dispatcherRevision };
      }
      const gate = gateChange({ state, leases: ctx.leases, authMode: AUTH_MODE, scopeAllows, canon }, auth, b, waiting);
      if (gate?.error) return json(res, gate.code, { error: gate.error, id: waiting?.id, status: waiting?.status });
      const tryIt = tryChange({ state, leases: ctx.leases, authMode: AUTH_MODE, scopeAllows, canon }, auth, b, waiting, b.status ?? waiting?.status);
      if (tryIt?.error) return json(res, tryIt.code, { error: tryIt.error, id: waiting?.id, status: waiting?.status });
      if (startsWork(waiting, b)) return json(res, 409, { error: approvalRefusal(waiting), id: waiting.id, status: waiting.status, needsApproval: true });
      if (ctx.dispatcher) {
        try {
          const guarded = crossProjectGuard(auth, P, b);
          if (!guarded.ok) return json(res, guarded.code, { error: guarded.error });
          const clErr = testingChecklistError(state.tasks.find(x => x.id === Number(b.id)));
          if (clErr) return json(res, 409, clErr);
          const task = await ctx.mutateDispatcherCard(b, auth);
          if (task) {
            if (b.status) captureProgress(ctx, task, waiting?.status, task.status, auth, b.executionAttemptId);
            return json(res, 200, { ok: true, task });
          }
        } catch (error) {
          const status = error.name === 'ZodError' ? 422 : error.status || 503;
          return json(res, status, { code: error.code || 'schema_invalid' });
        }
      }
      auth?.checkOrchestrator?.();
      const found = state.tasks.find(x => x.id === Number(b.id));
      const t = found && copyTask(found);
      if (!t) return json(res, 404, { error: "no such task" });
      const cpg = crossProjectGuard(auth, P, b);
      if (!cpg.ok) return json(res, cpg.code, { error: cpg.error });
      if (b.title !== undefined) b.title = stripNulText(b.title);
      if (b.note !== undefined) b.note = stripNulText(b.note);
      // Board integrity (#5406): a card can never change hands silently — the assignee is frozen
      // once set, and a mutation is legitimate only as a HANDOFF (current assignee reassigning) or
      // an EXPLICIT reassign:true (the orchestrator re-routing after a seat dies). A silent
      // third-party overwrite 409s, BEFORE any other field mutation, so a refused steal half-applies nothing.
      if (b.assignee !== undefined) {
        const want = String(b.assignee).slice(0, 60);
        if (want !== t.assignee) {
          const mover = String(auth?.identity?.name || b.by || "").slice(0, 120);
          const isOwner = !!t.assignee && mover === t.assignee;
          const explicit = b.reassign === true;
          if (!isOwner && !explicit) {
            return json(res, 409, { error: "assignee is immutable", id: t.id, assignee: t.assignee });
          }
        }
      }
      // The done gate (#6452, build doctrine rule 1): done only with a drill line (store.hasDrillLine),
      // whoever moves it, the orchestrator included. Runs BEFORE any mutation so a refused close leaves
      // the card as it was; a bridge mirror replicates a status its source hub already gated.
      if (b.status === "done" && t.status !== "done" && t.source !== "bridge" && !hasDrillLine(t, b)) {
        return json(res, 409, { error: `no drill line on card #${t.id}: a card names what a person does on the built artifact and must see before it can be done — set \`drill\`, add a checklist item or a note starting with "Drill:", or close with a note naming the gate command you ran (build doctrine rule 1)`, id: t.id, status: t.status });
      }
      const clErr = testingChecklistError(t);
      if (clErr) return json(res, 409, clErr);
      // Legacy ordinary cards start at revision zero; status moves keep the contracted revision.
      t.revision ??= t.cardRevision ?? 0;
      const judgesAttempt = (b.status === 'done' && t.status !== 'done')
        || (t.status === 'done' && ['doing', 'failed'].includes(b.status));
      const verdict = judgesAttempt ? recordCardVerdict({ card: t, move: b,
        rows: ctx.turnTelemetry.readRows({ project: t.project }),
        verifier: auth?.warning ? '' : auth?.identity?.name || '', atMs: now() }) : null;
      if (verdict) (t.attemptVerdicts ||= []).push(verdict);
      let eventType = "updated", eventFrom = null, eventTo = null;
      if (b.status && ["todo","doing","testing","failed","done","blocked","stale"].includes(b.status) && b.status !== t.status) {
        eventType = "moved"; eventFrom = t.status; eventTo = b.status;
        (t.history ||= []).push({ from: t.status, to: b.status, by: b.by || "", ts: now(), cardRevision: t.revision });
        if (t.history.length > 40) t.history.splice(0, 10);
        delete t.live;
        delete t.testingRemindedSince;
        t.status = b.status;
        leaveTesting(t);
        // WHO is actually working this card — the SIGNED mover, not the assignee. A card filed by
        // the orchestrator and built by a seat wore the orchestrator's face on every board
        // (operator caught it: "they all say claude"). The assignee stays intent; workedBy is
        // evidence, stamped only on real work moves and never from a self-asserted by.
        if (["doing","testing","done"].includes(b.status) && auth?.identity?.name) {
          t.workedBy = String(auth.identity.name).slice(0, 120);
        }
      }
      if (b.live) t.live = b.live;
      if ((b.status === "done" || b.live) && typeof b.note === "string") t.checked = b.note;
      if (eventType === "moved" && b.status !== "done") delete t.checked;
      if (b.difficulty && ["easy","medium","hard"].includes(b.difficulty)) t.difficulty = b.difficulty;
      if (b.model !== undefined) t.model = String(b.model).slice(0, 60);
      if (Array.isArray(b.deps)) t.deps = [...new Set(b.deps.map(Number).filter(n => Number.isInteger(n) && n > 0 && n !== t.id))].slice(0, 20);
      if (b.assignee !== undefined && String(b.assignee).slice(0, 60) !== t.assignee) {
        const prev = t.assignee || "(none)";
        const mover = String(auth?.identity?.name || b.by || "").slice(0, 120);
        t.assignee = String(b.assignee).slice(0, 60);
        // the handover is part of the card's story, not a silent overwrite
        appendTaskLog(t, mover, `reassigned ${prev} → ${t.assignee}${b.reassign === true ? " (explicit)" : " (handoff)"}`, now());
      }
      if (b.title !== undefined) t.title = String(b.title).slice(0,200);
      // the narrative line a human reads on the board ("assigned — did"), written by the cheap
      // summarizer; rides the tasks.extra column, so it survives restarts everywhere
      if (b.summary !== undefined) t.summary = String(b.summary).slice(0, 220);
      if (b.drill !== undefined) { const dr = cleanDrill(b.drill); if (dr) t.drill = dr; else delete t.drill; }   // #6452: set or clear the drill line
      applyGate(t, gate, appendTaskLog);
      applyTry(t, tryIt, { appendTaskLog, now });
      // #5624: full checklist replace (null clears). Item-level toggles ride /task/checklist-toggle.
      if (b.checklist !== undefined) {
        const cl = cleanChecklist(b.checklist);
        if (cl) { if (cl.length) t.checklist = cl; else delete t.checklist; }
        else if (b.checklist === null) delete t.checklist;
      }
      appendTaskNote(t, b);
      if (b.delete) { eventType = "deleted"; eventFrom = null; eventTo = null; state.tasks = state.tasks.filter(x => x.id !== t.id); }
      // #7968: the blast radius a seat measured rides the card EVENT only, never the card itself.
      const blast = cleanBlast(b.blast);
      // #15653: a move to the status the card already has changes nothing here, but it is still the
      // move a budget-held seat was told releases it; the event says so, a note or summary does not.
      const reMove = eventType === "updated" && b.status && b.status === t.status ? { status: b.status } : {};
      appendCardEvent(eventType, t, b.by, eventFrom, eventTo, blast ? { blast, ...reMove } : reMove, auth);
      t.updated = now(); markDirty(); return json(res, 200, { ok: true, task: t });
    }
    // #5624: toggle ONE acceptance item. Index-addressed against the card's current checklist —
    // a stale index 400s instead of silently toggling the wrong item.
    if (req.method === "POST" && P === "/task/checklist-toggle") {
      const b = await body(req); const found = state.tasks.find(x => x.id === Number(b.id));
      if (!found) return json(res, 404, { error: "no such task" });
      const i = Number(b.index);
      if (!Array.isArray(found.checklist) || !Number.isInteger(i) || i < 0 || i >= found.checklist.length) {
        return json(res, 400, { error: "no such checklist item" });
      }
      const cleanItemNote = cleanChecklistNote
        || ((v) => typeof v === "string" ? stripNulText(v).replace(/\s+/g, " ").trim().slice(0, 300) : "");
      const wantsDrop = b.dropped !== undefined && b.dropped !== false && b.dropped !== null;
      let droppedReason = "";
      if (wantsDrop) {
        const rawReason = typeof b.dropped === "string" ? b.dropped : (b.dropped === true ? b.reason : "");
        droppedReason = cleanItemNote(rawReason);
        if (!droppedReason) return json(res, 400, { error: "dropped checklist item requires a reason" });
        if (b.evidence !== undefined && cleanItemNote(b.evidence)) {
          return json(res, 400, { error: "cannot set both evidence and dropped on a checklist item" });
        }
      }
      const t = copyTask(found);
      if (wantsDrop) {
        t.checklist[i].done = false;
        t.checklist[i].dropped = droppedReason;
        delete t.checklist[i].evidence;
      } else {
        const done = !!b.done;
        t.checklist[i].done = done;
        delete t.checklist[i].dropped;
        if (!done) {
          delete t.checklist[i].evidence;
        } else if (b.evidence !== undefined) {
          const ev = cleanItemNote(b.evidence);
          if (ev) t.checklist[i].evidence = ev;
          else delete t.checklist[i].evidence;
        }
      }
      t.updated = now(); markDirty(); return json(res, 200, { ok: true, task: t });
    }
    // Manual board sweep — the aggressive companion to the automatic reaper: where the reaper only
    // touches OFFLINE-owner cards, /sweep stales EVERY doing/testing card untouched past `olderMs`,
    // so it is preview-first (dryRun changes nothing; the CLI/dashboard confirm). `project` scopes it.
    if (req.method === "POST" && P === "/sweep") {
      const b = await body(req);
      const project = b.project ? canon(String(b.project).slice(0, 80)) : null;
      const olderMs = Number.isFinite(Number(b.olderMs)) ? Math.max(0, Number(b.olderMs)) : REAP_GRACE_MS;
      const cut = now() - olderMs;
      const cand = state.tasks.filter(t =>
        (t.status === "doing" || t.status === "testing") && !waitsForTry(t) &&
        (t.updated || t.ts || 0) < cut &&
        (!project || t.project === project));
      const view = cand.map(t => ({ id: t.id, project: t.project, title: t.title, assignee: t.assignee || "",
        status: t.status, source: t.source || "", ageMs: now() - (t.updated || t.ts || 0) }));
      if (b.dryRun) return json(res, 200, { ok: true, dryRun: true, count: view.length, candidates: view });
      for (const t of cand) {
        const copy = copyTask(t);
        (copy.history ||= []).push({ from: copy.status, to: "stale", by: b.by || "sweep", ts: now() });
        if (copy.history.length > 60) copy.history.splice(0, 20);
        appendCardEvent("moved", copy, b.by || "sweep", copy.status, "stale");
        copy.status = "stale"; copy.updated = now(); copy._reaped = true;
      }
      if (cand.length) markDirty();
      return json(res, 200, { ok: true, swept: view.length, candidates: view });
    }
    // Mirror a session's TodoWrite list onto its board as cards, so SOLO work (no crew) shows up live
    // and accrues timeline history. pending/in_progress/completed -> todo/doing/done. Reconciled by
    // todo text per session: present todos create/update; a vanished todo's card is deleted UNLESS it
    // was already done (accomplished work stays in the DONE column). Posted by hooks/todo-sync.mjs.
    if (req.method === "POST" && P === "/todos") {
      const b = await body(req);
      const session = String(b.session || b.by || "").slice(0, 120);
      const project = canon(String(b.project || "").slice(0, 80));
      if (!session || !project) return json(res, 400, { error: "session and project required" });
      if (!ctx.canUseInboxSession(auth, session)) return json(res, 403, { error: "session must match signer" });
      touch(session, undefined, project, undefined, auth);
      const ST = { pending: "todo", in_progress: "doing", completed: "done" };
      const todos = Array.isArray(b.todos) ? b.todos : [];
      const mine = state.tasks.filter(t => t.source === "todo" && t.assignee === session && t.project === project);
      const seen = new Set();
      for (const todo of todos) {
        const key = String(todo?.content || "").trim().slice(0, 200);
        if (!key) continue;
        seen.add(key);
        const want = ST[todo.status] || "todo";
        let t = mine.find(c => c.todoKey === key);
        if (!t) {
          t = { id: ++state.taskSeq, project, title: key, assignee: session, status: want, difficulty: "", model: "",
            deps: [], by: session, ts: now(), updated: now(), source: "todo", todoKey: key,
            history: [{ to: want, by: session, ts: now() }] };
          state.tasks.push(t); appendCardEvent("created", t, session, null, want); markDirty();
        } else if (t.status !== want) {
          t = copyTask(t);
          (t.history ||= []).push({ from: t.status, to: want, by: session, ts: now() });
          if (t.history.length > 40) t.history.splice(0, 10);
          appendCardEvent("moved", t, session, t.status, want); t.status = want; t.updated = now(); markDirty();
        }
      }
      for (const t of mine) {
        if (seen.has(t.todoKey) || t.status === "done") continue;   // keep accomplished work on the board
        state.tasks = state.tasks.filter(x => x.id !== t.id); appendCardEvent("deleted", t, session, null, null); markDirty();
      }
      trimTasks(state);
      return json(res, 200, { ok: true, count: todos.length });
    }
    // A REGULAR session's live "focus" card — what THIS session is working on right now, set from each
    // substantive user prompt (hooks/prompt-focus.mjs). ONE rolling "doing" card per session (re-titled as
    // the focus shifts, with a history trail); closed to "done" when the session is pruned offline. This is
    // the bridge that makes a non-crew session's OWN work show IN PROGRESS live, not just at commit time.
    if (req.method === "POST" && P === "/focus") {
      const b = await body(req);
      const session = String(b.session || b.by || "").slice(0, 120);
      const project = canon(String(b.project || "").slice(0, 80));
      const title = String(b.title || "").replace(/\s+/g, " ").trim().slice(0, 200);
      // `cc` = the Claude Code session UUID — the ONLY per-session key on the board (`assignee` is
      // a per-host+project bus id, so two Claude sessions used to fight over one rolling card, and
      // 431 live cards measured 0 sub-agent joins on it). With `cc` stored, a sub-agent nests under
      // the session that spawned it.
      const cc = String(b.cc || "").slice(0, 120);
      if (!session || !project || !title) return json(res, 400, { error: "session, project, title required" });
      if (!ctx.canUseInboxSession(auth, session)) return json(res, 403, { error: "session must match signer" });
      touch(session, undefined, project, undefined, auth);
      // Match on cc when the client sends one — but never let a cc-bearing prompt adopt a card
      // from a DIFFERENT session. A client too old to send cc keeps the original assignee match.
      let t = cc
        ? state.tasks.find(x => x.source === "session" && x.cc === cc && canon(x.project) === project && x.status !== "done")
          || state.tasks.find(x => x.source === "session" && !x.cc && x.assignee === session && canon(x.project) === project && x.status !== "done")
        : state.tasks.find(x => x.source === "session" && x.assignee === session && canon(x.project) === project && x.status !== "done");
      if (t) {
        t = copyTask(t);
        if (t.title !== title) {            // refocus: re-title in place + record the shift (keeps the trail)
          (t.history ||= []).push({ from: t.status, to: t.status, by: session, ts: now(), note: title.slice(0, 90) });
          if (t.history.length > 60) t.history.splice(0, 20);
          // A rolling card's narrative describes the OLD focus. The board renders `summary ||
          // title`, so leaving it would let a stale one-liner shadow what the session is doing
          // right now — the summarizer (or bin/focus-title.mjs) writes a fresh one.
          if (t.summary) t.summary = "";
          t.title = title; appendCardEvent("updated", t, session, null, null);
          appendEvent("focus", project, session, { taskId: t.id, title, shift: true });
        }
        if (cc && !t.cc) t.cc = cc;          // an in-flight card from an older client gets its key
        t.status = "doing"; t.updated = now();
      } else {
        t = { id: ++state.taskSeq, project, title, assignee: session, status: "doing", source: "session",
          difficulty: "", model: "", deps: [], by: session, ts: now(), updated: now(),
          cc: cc || undefined,
          history: [{ to: "doing", by: session, ts: now() }] };
        state.tasks.push(t); appendCardEvent("created", t, session, null, "doing");
        appendEvent("focus", project, session, { taskId: t.id, title, shift: false });
        trimTasks(state);
      }
      markDirty(); return json(res, 200, { ok: true, id: t.id, task: t });
    }
    if (req.method === "GET" && P === "/focus") {     // the session's open focus card (for sub-agent nesting)
      const session = String(q.session || "");
      const cc = String(q.cc || "");
      // ?cc= is the precise lookup (one Claude session); ?session= stays the coarse one.
      const t = cc
        ? state.tasks.find(x => x.source === "session" && x.cc === cc && x.status !== "done")
        : state.tasks.find(x => x.source === "session" && x.assignee === session && x.status !== "done");
      if (t && !canRead(auth, t.project || "")) return json(res, 404, { id: null, task: null });
      return json(res, 200, { id: t ? t.id : null, task: t || null });
    }
    // #6983: /tasks is the hot read — on trantor it hit 1.55MB/958 cards, 625-961ms against a
    // 1500ms budget. The weight is log 56.3% + history 11.8% + checklist 4.4%, so `fields=slim`
    // drops exactly those (log becomes logCount, 16.8% of full) and `card=<id>[,<id>]` (#7763)
    // re-attaches full rows for the cards actually opened — opt-in, additive, old clients safe.
    if (req.method === "GET" && P === "/tasks") {
      const proj = q.project ? canon(q.project) : ""; const ts = decorateUnmerged(filterReadable(auth, proj ? state.tasks.filter(t => canon(t.project) === proj) : state.tasks, t => t.project || ""), state.peers);
      if (String(q.fields || "") !== "slim") return json(res, 200, tasksResponse({ tasks: ts }, q.since));
      // #7763: comma-separated ids too — relay_board's mine view re-attaches EVERY card the seat
      // owns in one request instead of one per card. Single-id and no-param behavior unchanged.
      const keep = q.card ? String(q.card).split(",").map(Number).filter(Number.isInteger) : [];
      const tasks = ts.map(t => (keep.includes(t.id) ? t : slimCard(t)));
      // Echo the projection back. Without it a client cannot tell "hub honored slim" from "old hub
      // ignored the param and sent everything", and would have to guess from a missing field.
      return json(res, 200, tasksResponse({ tasks, fields: "slim" }, q.since));
    }
    if (req.method === "GET" && P === "/history") {
      const requestedLimit = Number(q.limit || 200);
      const limit = Math.min(Math.max(Number.isFinite(requestedLimit) ? requestedLimit : 200, 0), 1000);
      const proj = q.project ? canon(q.project) : "";
      // CARD events only — /history is the TIMELINE's feed and predates the unified log, so it must
      // keep returning exactly what it always did. Everything else lives behind /events.
      const all = state.events.filter(isCardEvent);
      const events = filterReadable(auth, proj ? all.filter(e => canon(e.project) === proj) : all, e => e.project || "").slice(-limit);
      return json(res, 200, { events });
    }
    // The unified log — the FEED's feed. Filters compose (AND): project, type (comma list; a
    // trailing "." is a prefix match, e.g. type=presence.), by (actor), taskId (card thread),
    // since (event id, for incremental polling). Newest-last, like /history.
    if (req.method === "GET" && P === "/events") {
      const requestedLimit = Number(q.limit || 300);
      const limit = Math.min(Math.max(Number.isFinite(requestedLimit) ? requestedLimit : 300, 0), 2000);
      const proj = q.project ? canon(q.project) : "";
      const since = Number(q.since || 0);
      const taskId = q.taskId ? Number(q.taskId) : null;
      const wants = String(q.type || "").split(",").map(s => s.trim()).filter(Boolean);
      const typeOk = (t) => !wants.length || wants.some(w => w.endsWith(".") ? String(t).startsWith(w) : t === w);
      const personFeed = q.audience === "person";
      let out = filterReadable(auth, state.events, e => e.project || "").filter(e =>
        (!personFeed || isActivityEvent(e)) &&
        (!proj || canon(e.project) === proj) &&
        (!since || e.id > since) &&
        (taskId == null || e.taskId === taskId || (Array.isArray(e.refs) && e.refs.includes(taskId))) &&
        (!q.by || e.by === q.by) &&
        typeOk(e.type));
      out = out.slice(-limit);
      if (personFeed) out = out.map(activityEvent);
      return json(res, 200, { events: out, cursor: out.length ? out[out.length - 1].id : since,
        latest: state.events.length ? state.events[state.events.length - 1].id : 0 });
    }
    // A single card's FULL story for the detail panel: the card itself, its status events, and the
    // bus messages that reference it (#<id>) — i.e. the agent's own reports of what it did, why, how.
    if (req.method === "GET" && P === "/card") {
      const id = Number(q.id);
      if (!Number.isInteger(id)) return json(res, 400, { error: "numeric id required" });
      const stored = state.tasks.find(t => t.id === id) || null;
      const task = stored ? decorateUnmerged([stored], state.peers)[0] : null;
      if (task && !canRead(auth, task.project || "")) return json(res, 404, { task: null, events: [], messages: [] });
      const events = filterReadable(auth, state.events.filter(e => e.taskId === id), e => e.project || "");
      const re = new RegExp("#" + id + "(?![0-9])");   // #5 but not #50
      const messages = filterReadable(auth, state.messages.filter(m => re.test(String(m.text || ""))), m => m.project || "").slice(-200);
      // fall back to the last event for title/project/assignee when the card was deleted
      const last = events[events.length - 1];
      const meta = task || (last ? { id, title: last.title, project: last.project, status: "deleted", assignee: last.assignee, difficulty: last.difficulty } : null);
      return json(res, 200, { task: meta, events, messages });
    }
    // Capture's progress poll (#16748): the cards and the delivery mark of ONE hand-off in a single
    // small read, so a 60-second poll never pulls the whole project board.
    if (req.method === "GET" && P === "/capture/status") {
      const proj = canon(q.project || "");
      if (!proj) return json(res, 400, { error: "project required" });
      if (!canRead(auth, proj)) return json(res, 403, { error: "forbidden" });
      const ids = String(q.cards || "").split(",").map(Number).filter(Number.isInteger).slice(0, 200);
      const messages = state.messages.filter(m => (m.kind === "ask" || m.re) && canon(m.project) === proj);
      const cards = state.tasks.filter(t => ids.includes(t.id) && canon(t.project) === proj).map(task => {
        const thread = captureThread(task, messages).map(({ to, ...row }) => row.kind === "redirect" ? { ...row, to } : row);
        const { key, ...waiting } = captureWaiting(ctx, task);
        return { ...cardRow(task), ...waiting, thread, open_question: openQuestion(thread)?.id ?? null };
      });
      // Include deletion times without exposing event text or scanning the log on normal polls.
      const missing = new Set(ids.filter(id => id > 0));
      for (const card of cards) missing.delete(card.id);
      for (let i = state.events.length - 1; missing.size && i >= 0; i--) {
        const event = state.events[i];
        if (event.type !== "deleted" || !missing.has(event.taskId) || canon(event.project) !== proj) continue;
        cards.push({ id: event.taskId, status: "removed", removed_at: new Date(event.ts).toISOString() });
        missing.delete(event.taskId);
      }
      const delivery = id => {
        const sent = state.messages.find(m => m.id === id && canon(m.project || "") === proj);
        return { id, read: !!sent && Number(state.peers[sent.to]?.deliveredUpTo || 0) >= id };
      };
      if (q.messages !== undefined) {
        const ids = String(q.messages).split(",").filter(Boolean).map(Number).filter(Number.isInteger);
        return json(res, 200, { project: proj, cards, messages: ids.map(delivery) });
      }
      const messageId = Number(q.message);
      return json(res, 200, { project: proj, cards, message: Number.isInteger(messageId) ? delivery(messageId) : null });
    }
    if (req.method === "POST" && P === "/project") {        // set a project's brief (what & why)
      const b = await body(req); const k = canon(String(b.project || "").slice(0, 80));
      if (!k) return json(res, 400, { error: "project required" });
      const m = state.projectMeta[k] || {};
      if (b.brief !== undefined) m.brief = String(b.brief).slice(0, 600);
      m.by = b.by || m.by || ""; m.updated = now();
      state.projectMeta[k] = m; markDirty();
      return json(res, 200, { ok: true, project: k, brief: m.brief || "" });
    }
    if (req.method === "POST" && P === "/project/delete") { // forget a project: its cards, peers, brief, and lane
      const b = await body(req); const k = String(b.project || "").slice(0, 80);
      if (!k) return json(res, 400, { error: "project required" });
      const nt = state.tasks.length, np = Object.keys(state.peers).length, nm = state.messages.length;
      state.tasks = state.tasks.filter(t => t.project !== k);
      for (const [s, v] of Object.entries(state.peers)) if (v.project === k) delete state.peers[s];
      delete state.projectMeta[k];
      ctx.forgetChat?.(k);
      state.messages = state.messages.filter(m2 => (m2.project || "") !== k);
      // Forget its log too, or the FEED would keep replaying a project the board no longer shows.
      const ne = state.events.length;
      state.events = state.events.filter(e => (e.project || "") !== k);
      markDirty();   // the project reappears cleanly if an agent ever registers it again
      return json(res, 200, { ok: true, project: k, removed: { tasks: nt - state.tasks.length, peers: np - Object.keys(state.peers).length, messages: nm - state.messages.length, events: ne - state.events.length } });
    }
    // Fold one project lane into another: rewrite all stored project fields from→to AND
    // record an alias so future writes under `from` canonicalize to `to`. Idempotent.
    // This is how a fragmented project (one repo, two lane keys) becomes one continuous lane.
    if (req.method === "POST" && P === "/project/merge") {
      const b = await body(req);
      const from = String(b.from || "").slice(0, 80), to = String(b.to || "").slice(0, 80);
      if (!from || !to || from === to) return json(res, 400, { error: "distinct from+to required" });
      if (auth?.identity && !scopeAllows(auth.identity, from, "owner")) return json(res, 403, { error: "owner permission required on both projects" });
      let cards = 0, events = 0, peers = 0, msgs = 0;
      for (const t of state.tasks) if (t.project === from) { const copy = copyTask(t); copy.project = to; cards++; }
      for (let i = 0; i < state.events.length; i++) {
        const e = state.events[i];
        if (e.project === from) { state.events[i] = { ...e, project: to }; events++; }
      }
      for (const v of Object.values(state.peers)) if (v.project === from) { v.project = to; peers++; }
      for (const m of state.messages) if ((m.project || "") === from) { const copy = copyMessage(m); copy.project = to; msgs++; }
      if (state.projectMeta[from]) {
        if (!state.projectMeta[to]) state.projectMeta[to] = state.projectMeta[from];
        else if (!state.projectMeta[to].brief && state.projectMeta[from].brief) state.projectMeta[to].brief = state.projectMeta[from].brief;
        delete state.projectMeta[from];
      }
      ctx.forgetChat?.(from);
      state.aliases[from] = to;                       // future writes fold automatically
      for (const [k, v] of Object.entries(state.aliases)) if (v === from) state.aliases[k] = to; // re-point chains
      markDirty();
      return json(res, 200, { ok: true, from, to, moved: { cards, events, peers, messages: msgs } });
    }
    // Catch-up snapshot: everything a NEW session needs to resume a project's continuous
    // lane — the brief, card counts, what's in-flight (doing/testing/todo) and the most
    // recent done work, plus last activity. Cheap + LLM-free; the SessionStart hook injects it.
    if (req.method === "GET" && P === "/catchup") {
      const proj = canon(q.project || "");
      if (!proj) return json(res, 400, { error: "project required" });
      if (!canRead(auth, proj)) return json(res, 403, { error: "forbidden" });
      const mine = state.tasks.filter(t => canon(t.project) === proj);
      const counts = { todo:0, doing:0, testing:0, failed:0, done:0, blocked:0, stale:0 };
      for (const t of mine) counts[t.status] = (counts[t.status] || 0) + 1;
      const pick = (st, n) => mine.filter(t => t.status === st).sort((a,b)=>(b.updated||0)-(a.updated||0)).slice(0, n)
        .map(t => ({ id: t.id, title: t.title, assignee: t.assignee || "", updated: t.updated || 0, source: t.source || "" }));
      const lastActivity = mine.reduce((mx,t)=>Math.max(mx, t.updated||0), state.projectMeta[proj]?.updated || 0);
      return json(res, 200, {
        project: proj, brief: state.projectMeta[proj]?.brief || "",
        counts, total: mine.length,
        staleTesting: mine.flatMap(task => {
          const episode = staleTesting(ctx, task);
          return episode ? [{ id: task.id, age: episode.age }] : [];
        }),
        doing: pick("doing", 8), testing: pick("testing", 8), failed: pick("failed", 8),
        blocked: pick("blocked", 8), todo: pick("todo", 10), recentDone: pick("done", 8),
        lastActivity,
      });
    }
    // FLOW v2: the orchestrator-rooted phase flowchart. Returns the project's cards grouped into
    // ordered phases (title-prefix + time-cluster), each with its crew fan-out + orchestrator nodes.
    if (req.method === "GET" && P === "/phases") {
      const proj = canon(q.project || "");
      if (!proj) return json(res, 400, { error: "project required" });
      if (!canRead(auth, proj)) return json(res, 403, { error: "forbidden" });
      const mine = state.tasks.filter(t => canon(t.project) === proj);
      const out = derivePhases(mine);
      for (const p of out.phases) p.goal = state.phaseMeta[`${proj}::${p.key}`]?.goal || "";   // explicit goal overrides the derived theme
      return json(res, 200, { project: proj, brief: state.projectMeta[proj]?.brief || "", ...out });
    }
    // Set a phase's explicit GOAL — what this phase needs to do (the orchestrator captures this at plan
    // time, like a per-phase brief). Surfaces in the FLOW v2 header in place of the derived theme.
    if (req.method === "POST" && P === "/phase") {
      const b = await body(req);
      const proj = canon(String(b.project || "").slice(0, 80)), phase = String(b.phase || "").slice(0, 40);
      if (!proj || !phase) return json(res, 400, { error: "project + phase required" });
      const k = `${proj}::${phase}`; const m = state.phaseMeta[k] || {};
      if (b.goal !== undefined) m.goal = String(b.goal).slice(0, 400);
      m.by = b.by || m.by || ""; m.updated = now();
      state.phaseMeta[k] = m; markDirty();
      return json(res, 200, { ok: true, project: proj, phase, goal: m.goal || "" });
    }
    if (req.method === "GET" && P === "/projects") {        // project-grouped view
      prunePeers();
      const cutoff = now() - ONLINE_MS; const byProj = {};
      const proj = p => canon(p) || "(unassigned)";
      const mk = k => (byProj[k] ||= { project: k, brief: (state.projectMeta[k]?.brief) || "", agents: [], tasks: { todo:0,doing:0,testing:0,failed:0,done:0,blocked:0 }, doingTitles: [], lastActivity: 0 });
      const ttlCut = now() - PEER_TTL_MS;   // #8723: a memory row (quiet past PEER_TTL_MS) never lists as a board agent…
      for (const [s, v] of filterReadable(auth, Object.entries(state.peers), ([, v]) => v.project || "")) {
        if ((v.lastSeen || 0) < ttlCut) continue;   // …declaredCrewFor and the duty watermark still read it from state.
        const k = proj(v.project); const e = mk(k);
        const online = v.lastSeen > cutoff;
        const work = seatWorkFlags({ messages: state.messages, session: s, deliveredUpTo: v.deliveredUpTo, nowMs: now(), online });
        e.agents.push({ session: s, online, status: v.status || "", health: work.fault ? "stuck" : healthOf(v.status), ...work,
          llm: v.llm || "", model: v.model || "", hookVersion: v.hookVersion || "", staleHooks: !!(online && v.hookVersion && HUB_VERSION && cmpSemver(v.hookVersion, HUB_VERSION) < 0) });
        if ((v.lastSeen || 0) > e.lastActivity) e.lastActivity = v.lastSeen;
      }
      for (const t of filterReadable(auth, state.tasks, t => t.project || "")) { const e = mk(proj(t.project)); e.tasks[t.status] = (e.tasks[t.status]||0)+1; if (t.status === "doing") e.doingTitles.push(t.title); if ((t.updated || 0) > e.lastActivity) e.lastActivity = t.updated; }
      // derive a one-line phase ("where it is in the process") from the board
      for (const e of Object.values(byProj)) {
        const mu = state.projectMeta[e.project]?.updated || 0; if (mu > e.lastActivity) e.lastActivity = mu;
        if (!ctx.leases?.policies.has(e.project)) e.orchestrator = projectOrchestrator(ctx, e.project);
        else {
          const holder = await ctx.leases.view(e.project);
          e.orchestratorLease = holder;
          const working = state.peers[holder.session]?.phase === "working";
          e.orchestrator = { session: holder.session || "", machine: holder.machine || "", lastSeen: holder.renewedAt || 0,
            state: holder.state === "held" ? (working ? "running" : "idle") : "absent" };
        }
        e.idle = !e.agents.some(a => a.online) && e.orchestratorLease?.state !== "held";
        const { todo, doing, testing=0, failed=0, done, blocked } = e.tasks; const total = todo+doing+testing+failed+done+blocked;
        e.phase = total === 0 ? "no cards yet"
          : failed > 0 ? `${failed} FAILED — fixing`
          : blocked > 0 ? `blocked on ${blocked} card${blocked>1?"s":""}`
          : testing > 0 ? `verifying: ${testing} in test`
          : doing > 0 ? `building: ${e.doingTitles.slice(0,2).join(", ")}${e.doingTitles.length>2?"…":""}`
          : done === total ? "shipped — all cards done"
          : todo > 0 ? `planned: ${todo} card${todo>1?"s":""} queued`
          : "in progress";
        // dead board: no live agents -> the phase above is stale, say so honestly
        if (e.idle) e.phase = `idle · last activity ${e.lastActivity ? fmtAge(now() - e.lastActivity) : "unknown"}`;
      }
      return json(res, 200, { projects: Object.values(byProj) });
    }
    // --- lessons: cross-agent learning from failures. scope = "global" or an agent brand ("kimi") ---
    if (req.method === "POST" && P === "/lesson") {
      const b = await body(req);
      const text = stripNulText(b.text).trim().slice(0, 400);
      const scope = String(b.scope || "global").toLowerCase().slice(0, 40);
      if (!text) return json(res, 400, { error: "text required" });
      if (!LESSON_ROLES.has(b.role)) return json(res, 400, { error: "role required: seat, orchestrator or both" });
      const requestedProject = canon(String(b.project || "").slice(0, 80));
      const authenticated = AUTH_MODE !== "off" && !!auth?.identity;
      const inferredProject = authenticated ? callerProject(auth)
        : canon(String(state.peers[b.by]?.project || (b.by && b.by.includes(":") ? b.by.split(":").pop() : "")).slice(0, 80));
      const attributedProject = (authenticated && requestedProject === "*" ? "" : requestedProject) || inferredProject;
      const isOwner = auth?.identity?.scopes?.some(s => s.role === "owner");
      if (authenticated && !isOwner && !attributedProject) {
        return json(res, 400, { error: "project required" });
      }
      const project = attributedProject || (authenticated ? "*" : "");
      const cpg = crossProjectGuard(auth, P, { ...b, project });
      if (!cpg.ok) return json(res, cpg.code, { error: cpg.error });
      if (migrateLessons(state.lessons, Object.keys(state.projectMeta))) markDirty();
      const metadata = classifyLesson({ scope, text, by: b.by, project, role: b.role }, lessonProjects(state.lessons, Object.keys(state.projectMeta)));
      if (state.lessons.some(l => l.scope === scope && l.text === text && l.project === metadata.project && l.role === metadata.role)) return json(res, 200, { ok: true, dedup: true });
      state.lessons.push({ id: state.lessons.length + 1, scope, text, by: b.by || "", ts: now(), ...metadata, lessonVersion: 1 });
      if (state.lessons.length > 500) state.lessons.splice(0, 100);
      markDirty();
      appendEvent("lesson", project, b.by || "", { text, scope });
      return json(res, 200, { ok: true, count: state.lessons.length });
    }
    // A lesson can outlive the world it was learned in; only a global owner rewrites one, keeping its id and old text.
    if (req.method === "POST" && P === "/lesson/update") {
      if (AUTH_MODE !== "off" && !auth?.identity?.scopes?.some(s => s.project === "*" && s.role === "owner")) {
        return json(res, 403, { error: "global owner permission required" });
      }
      const b = await body(req);
      if (migrateLessons(state.lessons, Object.keys(state.projectMeta))) markDirty();
      const lesson = state.lessons.find(l => l.id === Number(b.id));
      if (!lesson) return json(res, 404, { error: "no such lesson" });
      const text = stripNulText(b.text).trim().slice(0, 400);
      if (!text) return json(res, 400, { error: "text required" });
      if (b.role !== undefined && !LESSON_ROLES.has(b.role)) return json(res, 400, { error: "invalid lesson role" });
      lesson.revisions = [...(lesson.revisions || []), { text: lesson.text, by: lesson.by, ts: lesson.ts }].slice(-5);
      const metadata = classifyLesson({ ...lesson, text, project: b.project || lesson.project, role: b.role || lesson.role }, lessonProjects(state.lessons, Object.keys(state.projectMeta)));
      Object.assign(lesson, metadata, { text, by: b.by || "", ts: now() });
      markDirty();
      appendEvent("lesson.revised", "", b.by || "", { id: lesson.id, text, scope: lesson.scope });
      return json(res, 200, { ok: true, lesson });
    }
    // --- verification gates: structured "must verify before shipping" claims that travel with
    // handoffs and surface PROMINENTLY to whoever takes over (so a safety-critical check can't be
    // skimmed past in narrative prose — the "verify Gail coefficients" intent that got lost). ---
    if (req.method === "POST" && P === "/verify-gate") {
      const b = await body(req);
      if (!auth?.nameless) touch(b.by, undefined, b.project, undefined, auth);
      const project = canon(String(b.project || "").slice(0, 80));
      if (b.resolve) {
        const g = state.verifyGates.find(x => x.id === Number(b.id) && x.project === project);
        if (!g) return json(res, 404, { error: "gate not found" });
        g.status = ["verified", "failed", "waived"].includes(b.status) ? b.status : "verified";
        g.resolvedBy = b.by || ""; g.resolvedNote = String(b.note || "").slice(0, 300); g.resolvedTs = now();
        markDirty();
        appendEvent("verify.gate.resolved", project, b.by || "", { gateId: g.id, claim: g.claim, status: g.status, note: g.resolvedNote });
        return json(res, 200, { ok: true, gate: g });
      }
      const claim = String(b.claim || "").trim().slice(0, 300);
      if (!claim) return json(res, 400, { error: "claim required" });
      const dup = state.verifyGates.find(x => x.project === project && x.claim === claim && x.status === "open");
      if (dup) return json(res, 200, { ok: true, gate: dup, dedup: true });
      const g = { id: ++state.verifyGateSeq, project, claim, why: String(b.why || "").slice(0, 300),
        howToVerify: String(b.howToVerify || "").slice(0, 300), status: "open", by: b.by || "", ts: now() };
      state.verifyGates.push(g); if (state.verifyGates.length > 500) state.verifyGates.splice(0, 100);
      markDirty();
      appendEvent("verify.gate.opened", project, b.by || "", { gateId: g.id, claim: g.claim, why: g.why, howToVerify: g.howToVerify });
      return json(res, 200, { ok: true, gate: g });
    }
    if (req.method === "GET" && P === "/verify-gates") {
      const project = canon(String(q.project || ""));
      let gates = filterReadable(auth, state.verifyGates.filter(g => !project || g.project === project), g => g.project || "");
      if (q.all !== "1") gates = gates.filter(g => g.status === "open");
      const config = readConfig();
      const context = { cards: state.tasks, frozenProjects: config.frozenProjects || [], projectMeta: state.projectMeta, now: now() };
      return json(res, 200, { gates: gates.map(gate => ({ ...gate, stale: verifyGateStale(gate, context) })) });
    }
    // --- agent-proposed permissions (governance): the autonomy ladder made two-directional ---
    // An agent needing more rope FILES A PROPOSAL here instead of assuming or working around.
    // Enforced HERE: unbounded proposal = 400; queue caps at 3 pending/session; near-duplicate of
    // a DENIED proposal = refused. Deciding is the HUMAN's alone — /proposal/decide requires approver or owner.
    if (req.method === "POST" && P === "/propose") {
      const b = await body(req);
      const session = String(b.session || b.by || "").slice(0, 120);
      if (!session) return json(res, 400, { error: "session required" });
      if (auth?.identity && String(session) !== String(auth.identity.name || "")) return json(res, 403, { error: "session must match signer" });
      const proj = canon(String(b.project || state.peers[session]?.project || (session.includes(":") ? session.split(":").pop() : "")).slice(0, 80));
      const scope = String(b.scope || "").trim().slice(0, 300);
      const condition = String(b.condition || "").trim().slice(0, 300);
      const exclusions = String(b.exclusions || "").trim().slice(0, 300);
      if (!scope || !condition || !exclusions) {
        return json(res, 400, { error: "a proposal must state its bound: scope (what), condition (when), exclusions (what is still NOT covered) — a permission without a bound is a blank cheque" });
      }
      // optional machine-readable capability key ("patrol.reap-orphans") — lets a TOOL check a
      // grant exactly instead of text-matching prose. Never part of the denial fingerprint.
      const key = String(b.key || "").trim().toLowerCase().slice(0, 60);
      if (key && !/^[a-z0-9][a-z0-9._-]*$/.test(key)) return json(res, 400, { error: "key must be a slug: [a-z0-9._-]" });
      const fp = propFp(scope, condition);
      const denied = state.proposals.find(p => p.status === "denied" && p.project === proj && propFp(p.scope, p.condition) === fp);
      if (denied) {
        return json(res, 409, { error: "near-duplicate of a DENIED proposal — do not re-propose; refine the bound or move on",
          deniedId: denied.id, note: denied.note || "", decidedTs: denied.decidedTs || 0 });
      }
      const pending = state.proposals.filter(p => p.status === "pending" && p.session === session);
      const dup = pending.find(p => p.project === proj && propFp(p.scope, p.condition) === fp);
      if (dup) return json(res, 200, { ok: true, proposal: dup, dedup: true });
      if (pending.length >= PROPOSAL_CAP) {
        return json(res, 409, { error: `queue full: ${pending.length}/${PROPOSAL_CAP} pending for this session — withdraw one of yours to file another`,
          pending: pending.map(p => ({ id: p.id, scope: p.scope })) });
      }
      touch(session, undefined, proj, undefined, auth);
      const pr = { id: ++state.proposalSeq, session, project: proj, scope, condition, exclusions, key,
        status: "pending", ts: now(), decidedTs: 0, decidedBy: "", note: "" };
      state.proposals.push(pr); if (state.proposals.length > 500) state.proposals.splice(0, 100);
      markDirty();
      appendEvent("proposal.filed", proj, session, { proposalId: pr.id, scope, condition, exclusions, ...(key ? { key } : {}) });
      return json(res, 200, { ok: true, proposal: pr });
    }
    if (req.method === "POST" && P === "/proposal/decide") {
      const b = await body(req);
      const pr = state.proposals.find(p => p.id === Number(b.id));
      if (!pr) return json(res, 404, { error: "no such proposal" });
      if (AUTH_MODE !== "off" && !scopeAllows(auth?.identity, pr.project, "approver")) return json(res, 403, { error: "operator permission required" });
      // A grant that GATES tool behavior needs an off-switch: the operator may REVOKE an
      // approved proposal. Revocation is not a denial — it leaves no denial memory, so the
      // agent may re-propose a refined bound later.
      if (b.status === "revoked") {
        if (pr.status !== "approved") return json(res, 409, { error: `only an approved proposal can be revoked (is ${pr.status})`, proposal: pr });
      } else if (pr.status !== "pending") return json(res, 409, { error: `already ${pr.status}`, proposal: pr });
      const decision = ["approved", "denied", "revoked"].includes(b.status) ? b.status : "";
      if (!decision) return json(res, 400, { error: "status must be 'approved', 'denied' or 'revoked'" });
      pr.status = decision; pr.decidedTs = now();
      pr.decidedBy = String(auth?.identity?.name || b.by || "").slice(0, 120);
      pr.note = String(b.note || "").slice(0, 300);
      markDirty();
      appendEvent("proposal.decided", pr.project, pr.decidedBy, { proposalId: pr.id, scope: pr.scope, status: decision, note: pr.note });
      // Tell the proposer directly — a decision it never hears about is a decision it will act
      // around. One DM per decision (a transition, never a repeat), hub-authored like escalations.
      hubSend(pr.session,
        `📜 proposal #${pr.id} ${decision.toUpperCase()}${pr.note ? `: ${pr.note}` : ""} — scope was "${pr.scope}". ${decision === "approved" ? "You may rely on it within its stated bound." : decision === "revoked" ? "This grant no longer applies — stop relying on it. You may propose a refined bound." : "Do not re-propose this; refine the bound or move on."}`,
        pr.project);
      return json(res, 200, { ok: true, proposal: pr });
    }
    if (req.method === "POST" && P === "/proposal/withdraw") {
      const b = await body(req);
      const pr = state.proposals.find(p => p.id === Number(b.id));
      if (!pr) return json(res, 404, { error: "no such proposal" });
      if (pr.status !== "pending") return json(res, 409, { error: `already ${pr.status}`, proposal: pr });
      // own proposals only — a signed request must BE the proposer; unsigned (warn/off) must claim it
      const claimant = String(auth?.identity?.name || b.session || b.by || "").slice(0, 120);
      if (claimant !== pr.session) return json(res, 403, { error: "only the proposing session may withdraw" });
      pr.status = "withdrawn"; pr.decidedTs = now(); pr.decidedBy = pr.session;
      markDirty();
      appendEvent("proposal.withdrawn", pr.project, pr.session, { proposalId: pr.id, scope: pr.scope });
      return json(res, 200, { ok: true, proposal: pr });
    }
    if (req.method === "GET" && P === "/proposals") {
      const proj = q.project ? canon(String(q.project).slice(0, 80)) : "";
      const rows = filterReadable(auth, state.proposals.filter(p =>
        (!proj || p.project === proj) &&
        (!q.status || p.status === q.status) &&
        (!q.session || p.session === q.session)), p => p.project || "").slice(-200);
      const pendingCount = filterReadable(auth, state.proposals.filter(p => p.status === "pending"), p => p.project || "").length;
      return json(res, 200, { proposals: rows, pendingCount });
    }
    // GRANTS = the mechanical face of approvals: the ACTIVE approved proposals, queryable by the
    // tools and sessions that must honor them. Same rows as /proposals?status=approved, but this
    // is the contract surface — a grant listed here may be relied on within its stated bound;
    // revocation removes it here first.
    if (req.method === "GET" && P === "/grants") {
      const proj = q.project ? canon(String(q.project).slice(0, 80)) : "";
      const rows = filterReadable(auth, state.proposals.filter(p =>
        p.status === "approved" &&
        (!proj || p.project === proj) &&
        (!q.key || (p.key || "") === String(q.key).toLowerCase()) &&
        (!q.session || p.session === q.session)), p => p.project || "").slice(-200);
      return json(res, 200, { grants: rows.map(p => ({ id: p.id, session: p.session, project: p.project,
        scope: p.scope, condition: p.condition, exclusions: p.exclusions, key: p.key || "",
        decidedBy: p.decidedBy, decidedTs: p.decidedTs, note: p.note || "" })) });
    }
    return false;
}

import { parseDiffComment } from "./phone-preview.mjs";
import { hashId } from "../notifier.mjs";
import { orchestratorPresence } from "../orchestrator.mjs";
// #12129: the hub is the meeting point between the desktop relay and the phone. The chat mirror
// is MEMORY-ONLY (a restart answers have:0, the desktop resends its window); the prompt queue
// lives in state so a restart never strands a queued prompt. Live frames ride pushEventToStreams
// (scope-filtered, never logged); only chat.prompt.queued/.delivered/.failed are audit-appended.
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setInterval } from "node:timers";

const CHAT_CAP = 400;            // turns kept per project, highest idx wins
const CHAT_PAGE = 200;           // max turns per GET
const PROMPT_CAP = 200;
const PROMPT_TEXT_MAX = 8000;
const EVENT_TEXT_MAX = 500;
const PROMPT_TTL_MS = Number(process.env.RELAY_PROMPT_TTL_MS || 120000);
const HELD_PROMPT_TTL_MS = Number(process.env.RELAY_HELD_PROMPT_TTL_MS || 24 * 60 * 60 * 1000);
// Claims cover the desktop's 240s crew timeout plus ack slack; heartbeats cover lock waits.
const CLAIM_TTL_MS = 300000;
const PROMPT_SWEEP_MS = Number(process.env.RELAY_PROMPT_SWEEP_MS || 30000);
const EXPIRED_REASON = "No Mac is relaying this project. Is the Trantor app open?";
const CLAIMED_EXPIRED_REASON = "The Mac claimed this prompt but never delivered it. Try sending it again.";
const HELD_EXPIRED_REASON = "The prompt was never answered.";
const ACK_OUTCOMES = new Set(["delivered", "sent", "blocked", "not_ready", "stalled", "no_agent", "stale"]);
const ANSWER_PICKS_MAX = 10;
const ANSWER_OTHER_MAX = 2000;
const ANSWER_ENTRIES_MAX = 4;    // CC's question limit per ask (#12912)
// #12161: photo attachments ride POST /session/prompt as base64 JPEGs. The phone downscales to
// the byte cap; the hub stores the bytes on disk next to its state (never in bus.json) and hands
// metadata to the claiming desktop, which downloads them through GET /session/attachment.
const ATTACHMENTS_MAX = 4;
const PROJECT_ATTACHMENT_BYTES_MAX = 64 * 1024 * 1024;
const ATTACHMENT_BYTES_MAX = 2 * 1024 * 1024;
const ATTACHMENT_B64_MAX = Math.ceil(ATTACHMENT_BYTES_MAX / 3) * 4;
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
// #12140: crew commands from the phone. The hub validates and queues; the desktop relay runs the
// trantor CLI and acks done|failed with the output tail. A seat spec is "agent[:project]".
const CREW_SPEC = /^[a-z][a-z0-9-]{0,30}(:[A-Za-z0-9._/-]{1,80})?$/;
const CREW_SEATS_MAX = 6;
const CREW_OUTPUT_MAX = 2000;   // the CLI's LAST 2000 chars, ANSI stripped
const CREW_CLAUDE_REFUSAL = "The claude seat draws your own Claude quota; start it on the Mac.";
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PROJECT_BRIEF_BYTES_MAX = 2 * 1024 * 1024;
// oxlint-disable-next-line no-control-regex -- stripping ANSI escape sequences IS matching control characters
const stripAnsi = (s) => String(s).replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, "");

/* oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: validate desktop controls at the HTTP JSON boundary before exposing choices. */
function normalizeControls(raw) {
  if (!raw || typeof raw !== "object") return null;
  const choices = key => Array.isArray(raw[key]) ? raw[key].slice(0, 20)
    .filter(c => typeof c?.value === "string" && typeof c?.label === "string")
    .map(c => ({ value: c.value.slice(0, 80), label: c.label.slice(0, 120) })) : [];
  return { models: choices("models"), modes: choices("modes"), permissions: choices("permissions"),
    mode: typeof raw.mode === "string" ? raw.mode.slice(0, 80) : null,
    permission: typeof raw.permission === "string" ? raw.permission.slice(0, 80) : null };
}

/* oxlint-enable anti-slop/no-runtime-typeof */

export function createSessionRuntime({ state, markDirty, appendEvent, pushEventToStreams, notifier, attachmentsDir }) {
  const now = () => Date.now();
  const mirrors = new Map();     // project -> { session, total, turns: Map(idx->turn), have, meta, updatedAt, host }
  state.sessionPrompts ||= [];
  state.sessionPromptSeq = Number(state.sessionPromptSeq || 0);

  const findPrompt = (id) => state.sessionPrompts.find(p => p.id === Number(id));
  // what a phone may see of a row: a held row reads as queued with held set (#15142)
  function phonePromptView(p) {
    const held = p.status === "held";
    const view = { id: p.id, status: held ? "queued" : p.status,
      outcome: held ? "" : p.outcome || "", output: p.output || "", error: held ? "" : p.error || "" };
    if (held) { view.held = true; view.heldReason = p.heldReason || ""; }
    return view;
  }
  const isLivePrompt = (p) => p.status === "queued" || p.status === "claimed" || p.status === "held";

  // ---- attachments (#12161): bytes live on disk as <id>-<n>.jpg; the row keeps metadata ----
  function attachmentPath(file) { return join(attachmentsDir, file); }
  function unlinkAttachments(p) {
    if (!attachmentsDir) return;
    for (const a of p.attachments || []) { try { unlinkSync(attachmentPath(a.file)); } catch {} }
  }
  // Startup/sweep GC: remove files no live row references (evicted rows, restarts,
  // lost races). Cheap: a directory listing every sweep.
  function sweepAttachments() {
    if (!attachmentsDir) return;
    let live;
    try { live = new Set(state.sessionPrompts.filter(isLivePrompt)
      .flatMap(p => (p.attachments || []).map(a => a.file))); } catch { return; }
    let entries;
    try { entries = readdirSync(attachmentsDir); } catch { return; }
    for (const name of entries) {
      if (!live.has(name)) { try { unlinkSync(attachmentPath(name)); } catch {} }
    }
  }
  try { mkdirSync(attachmentsDir, { recursive: true }); } catch {}
  sweepAttachments();
  // Validate and decode the wire shape: [{name, data(base64 JPEG)}]. Returns rows for the prompt
  // (files not yet written) or { error }.
  function parseAttachments(raw) {
    if (raw == null) return { attachments: [] };
    if (!Array.isArray(raw) || raw.length > ATTACHMENTS_MAX) return { error: `at most ${ATTACHMENTS_MAX} attachments` };
    const attachments = [];
    for (const a of raw) {
      const name = String(a?.name || "photo.jpg").slice(0, 120);
      // Coerce, then judge the value: any non-base64 or non-JPEG bytes dies at the magic check,
      // so the wire shape never needs a runtime type probe.
      const data = String(a?.data ?? "");
      if (!data.length || data.length > ATTACHMENT_B64_MAX || !/^[A-Za-z0-9+/=\s]+$/.test(data)) {
        return { error: "attachment must be base64 JPEG of 2 MB or less" };
      }
      const bytes = Buffer.from(data, "base64");
      if (!bytes.length || bytes.length > ATTACHMENT_BYTES_MAX || !bytes.subarray(0, 3).equals(JPEG_MAGIC)) {
        return { error: "attachment must be a JPEG of 2 MB or less" };
      }
      attachments.push({ name, size: bytes.length, bytes });
    }
    return { attachments };
  }
  function storeAttachments(id, attachments) {
    if (!attachmentsDir) {
      if (attachments.length) throw new Error("attachment storage is not configured");
      return [];
    }
    mkdirSync(attachmentsDir, { recursive: true });
    return attachments.map((a, n) => {
      const file = `${id}-${n}.jpg`;
      writeFileSync(attachmentPath(file), a.bytes);
      return { name: a.name, size: a.size, file };
    });
  }

  // Queued work expires quickly; held work waits up to 24h for the session to accept input.
  function expireQueued() {
    let changed = false;
    for (const p of state.sessionPrompts) {
      const claimed = p.status === "claimed";
      const held = p.status === "held";
      const from = p.status === "queued" ? p.ts : claimed ? (p.renewedAt || p.claimedAt) : held ? p.heldAt : 0;
      const ttl = claimed ? CLAIM_TTL_MS : held ? HELD_PROMPT_TTL_MS : PROMPT_TTL_MS;
      if (!from || now() - from <= ttl) continue;
      p.status = "expired"; p.outcome = "expired";
      p.error = claimed ? CLAIMED_EXPIRED_REASON : held ? HELD_EXPIRED_REASON : EXPIRED_REASON;
      unlinkAttachments(p);
      appendEvent("chat.prompt.failed", p.project, p.by, { promptId: p.id, outcome: "expired", error: p.error });
      changed = true;
    }
    if (changed) markDirty();
    return changed;
  }
  // Only terminal rows can be discarded; live work keeps its queue slot and attachment bytes.
  function trimPrompts() {
    while (state.sessionPrompts.length > PROMPT_CAP) {
      const ti = state.sessionPrompts.findIndex(x => !isLivePrompt(x));
      if (ti < 0) break;
      const [evicted] = state.sessionPrompts.splice(ti, 1);
      unlinkAttachments(evicted);
    }
  }
  function queueFull() {
    return state.sessionPrompts.filter(isLivePrompt).length >= PROMPT_CAP;
  }
  // A start asked for by the phone, or by the hub for waiting Capture tickets (#17663). Null when
  // the queue is full.
  // ownPermissions (#17663) opens it at the project's saved level. The phone route never passes it,
  // and a Mac that doesn't know the field asks first.
  function queueProjectStart({ project, machine, by, existing = false, ownPermissions = false, brief, source, adopt }) {
    expireQueued();
    if (queueFull()) return null;
    state.sessionPromptSeq += 1;
    const p = { id: state.sessionPromptSeq, project, kind: "crew", action: "start", seats: [],
      text: `${existing ? "open" : "start"} ${project}`, machine, permissions: "ask", by, ts: now(), status: "queued" };
    if (existing) p.existing = true;
    if (existing && ownPermissions) p.ownPermissions = true;
    if (brief !== undefined) p.brief = brief;
    if (source !== undefined) p.source = source;
    if (adopt !== undefined) p.adopt = adopt;
    state.sessionPrompts.push(p);
    trimPrompts();
    markDirty();
    appendEvent("chat.prompt.queued", project, p.by, { promptId: p.id, kind: "crew", action: "start", text: p.text });
    const event = { ts: p.ts, type: "chat.prompt", id: p.id, project, kind: "crew", action: "start" };
    if (existing) event.existing = true;
    pushEventToStreams(event);
    return p;
  }
  function cancelPrompt(p, by) {
    p.status = "cancelled";
    p.outcome = "cancelled";
    p.cancelledAt = now();
    unlinkAttachments(p);
    markDirty();
    appendEvent("chat.prompt.failed", p.project, by, { promptId: p.id, outcome: "cancelled" });
  }
  const sweep = setInterval(() => {
    sweepAttachments();
    if (state.sessionPrompts.some(isLivePrompt)) expireQueued();
  }, PROMPT_SWEEP_MS);
  sweep.unref?.();

  function normalizePrompt(raw) {
    if (raw == null) return { prompt: null };
    const id = String(raw.id ?? "").trim().slice(0, 200);
    if (!id) return { error: "prompt.id required" };
    const since = Number(raw.since);
    return { prompt: {
      id,
      kind: String(raw.kind || "").slice(0, 40),
      title: String(raw.title || "").slice(0, 300),
      text: String(raw.text || "").slice(0, 2000),
      options: (Array.isArray(raw.options) ? raw.options : []).map(option => ({
        id: String(option?.id ?? "").slice(0, 200),
        label: String(option?.label || "").slice(0, 300),
      })).filter(option => option.id),
      answerable: !!raw.answerable,
      since: Number.isFinite(since) ? since : 0,
    } };
  }

  function releaseHeld(project) {
    expireQueued();
    const held = state.sessionPrompts.filter(p => {
      if (p.project !== project || p.status !== "held") return false;
      const count = Number(p.heldCount || 0);
      const backoff = Math.min(2 ** count * 1000, 60000);
      return now() - (p.heldAt || p.ts || 0) >= backoff;
    }).sort((a, b) => (a.heldAt || a.ts || 0) - (b.heldAt || b.ts || 0) || a.id - b.id);
    const mirror = mirrors.get(project);
    for (const p of held) {
      // The successor takes over a message its predecessor never received. A different agent does not:
      // the phone asks before sending there (#17610).
      // One queued before any session was known was meant for whoever answers.
      if (p.awaitsSession && mirror?.session && (!p.session || (p.agent && p.agent === mirror.meta?.agent))) p.session = mirror.session;
      delete p.awaitsSession;
      p.status = "queued";
      p.ts = now();
      delete p.heldAt;
      delete p.heldReason;
      delete p.host;
      delete p.claimedAt;
      delete p.renewedAt;
      delete p.ackedAt;
      delete p.outcome;
      delete p.error;
      // retries are not audited: a session blocked for hours would push real history out of the log (#15142)
      pushEventToStreams({ ts: p.ts, type: "chat.prompt", id: p.id, project });
    }
    if (held.length) markDirty();
  }

  function mergeChat(b, auth) {
    const project = String(b.project || "").slice(0, 80);
    const session = String(b.session || "").slice(0, 200);
    if (!project) return { code: 400, body: { error: "project required" } };
    if (!session) return { code: 400, body: { error: "session required" } };
    const normalized = normalizePrompt(b.prompt);
    if (normalized.error) return { code: 400, body: { error: normalized.error } };
    let m = mirrors.get(project);
    // A different session resets the mirror (handoff/compaction): the desktop then sends its
    // whole window, and stale turns from the previous session must not survive the switch.
    if (!m || m.session !== session) {
      m = { session, total: 0, turns: new Map(), have: 0, meta: {}, prompt: null, updatedAt: 0, host: "" };
      mirrors.set(project, m);
      asked.delete(project);   // a session switch orphans the old asks; its alerts go stale on the phone
    }
    const previousPrompt = m.prompt;
    // The last turn grows while the assistant writes, so the desktop resends from the lowest
    // changed idx and the hub REPLACES by idx — re-sends are idempotent by construction.
    for (const t of Array.isArray(b.turns) ? b.turns : []) {
      const idx = Number(t?.idx);
      if (!Number.isInteger(idx) || idx < 0) continue;
      const clean = {
        idx,
        role: String(t.role || "").slice(0, 40),
        blocks: Array.isArray(t.blocks) ? t.blocks : [],
      };
      if (t.queued) clean.queued = true;
      m.turns.set(idx, clean);
      if (idx + 1 > m.have) m.have = idx + 1;
    }
    if (m.turns.size > CHAT_CAP) {
      const drop = [...m.turns.keys()].sort((a, b) => a - b).slice(0, m.turns.size - CHAT_CAP);
      for (const k of drop) m.turns.delete(k);
    }
    m.total = Math.max(0, Number(b.total) || 0);
    // Property access on a primitive is safe (undefined); only null/undefined would throw.
    const meta = b.meta || {};
    m.meta = {
      working: !!meta.working,
      blocked: !!meta.blocked,
      model: String(meta.model || "").slice(0, 120),
      context: meta.context ?? null,
      controls: normalizeControls(meta.controls),
    };
    if (meta.agent === "claude" || meta.agent === "codex") m.meta.agent = meta.agent;
    m.prompt = normalized.prompt;
    m.updatedAt = now();
    m.host = String(b.host || auth?.identity?.name || "").slice(0, 120);
    pushEventToStreams({ ts: m.updatedAt, type: "chat.updated", project, total: m.total, working: m.meta.working });
    scanAsks(m, project, previousPrompt);
    if (!m.meta.blocked) releaseHeld(project);
    notifier?.notifyActivities?.({ type: "chat.updated", project });
    return { code: 200, body: { ok: true, have: m.have } };
  }

  // Ask alerts dedupe per tool ID until answered; APNs previews are redacted by the notifier.
  // These events stay out of the audit log; the prompt queue carries the durable record.
  const asked = new Map();     // project -> Set(toolId) alerted and still unanswered
  function askNotify(event) {
    try { notifier?.notify(event)?.catch?.(() => {}); } catch {}
  }
  function firstQuestion(blk) {
    const a = blk?.ask;
    if (Array.isArray(a) && a.length) return String(a[0]?.question ?? a[0] ?? "").slice(0, 300);
    return String(blk?.text || "").slice(0, 300);
  }
  function scanAsks(m, project, previousPrompt = null) {
    if (!notifier) return;
    for (const t of m.turns.values()) {
      for (const blk of t.blocks) {
        if (!blk || (blk.kind !== "ask" && !blk.ask)) continue;
        const toolId = String(blk.toolId || blk.tool_id || "").slice(0, 200);
        if (!toolId) continue;
        let seen = asked.get(project);
        if (blk.answer) {
          if (seen?.has(toolId)) {
            seen.delete(toolId);
            askNotify({ type: "ask.answered", project, by: m.host, toolId });
          }
        } else if (!seen?.has(toolId)) {
          if (!seen) { seen = new Set(); asked.set(project, seen); }
          seen.add(toolId);
          askNotify({ type: "ask.opened", project, by: m.host, toolId, question: firstQuestion(blk) });
        }
      }
    }
    const previousId = String(previousPrompt?.id || "");
    const toolId = String(m.prompt?.id || "");
    let seen = asked.get(project);
    if (previousId && previousId !== toolId && seen?.has(previousId)) {
      seen.delete(previousId);
      askNotify({ type: "ask.answered", project, by: m.host, toolId: previousId });
    }
    if (toolId && !seen?.has(toolId)) {
      if (!seen) { seen = new Set(); asked.set(project, seen); }
      seen.add(toolId);
      askNotify({ type: "ask.opened", project, by: m.host, toolId,
        question: String(m.prompt.title || m.prompt.text || "").slice(0, 300) });
    }
  }

// #12140: the desktop publishes the seats its Mac can spawn (from `trantor provider status
// --json`) at boot and every 10 minutes. Memory-only like the chat mirror — a restarted hub
// has no roster until the desktop republishes.
const roster = new Map();     // machine -> { machine, updatedAt, seats }
// #14923: a roster republished within this window counts as a machine that answers commands
// (desktop republishes every 10 min; the phone treats 25 min as stale, same here).
const ROSTER_FRESH_MS = Number(process.env.RELAY_ROSTER_FRESH_MS || 25 * 60 * 1000);
const freshRosterCount = () => [...roster.values()].filter(r => now() - r.updatedAt <= ROSTER_FRESH_MS).length;

// #13920: machine health heartbeat (crew-runner POSTs loadavg/memory every ~30s). Memory-only;
// the ts is the hub's RECEIVE time so a skewed sender clock cannot poison staleness. Rows older
// than a day are pruned so a decommissioned machine never reads "stale" forever.
// State, not events: nothing here is appended to the audit log.
const machinesHealth = new Map();   // machine -> { machine, cpuPct, memUsed, memTotal, ts }
const HEALTH_STALE_MS = Number(process.env.RELAY_HEALTH_STALE_MS || 90_000);
const HEALTH_KEEP_MS = 24 * 60 * 60 * 1000;
function pruneMachinesHealth() {
  const cut = now() - HEALTH_KEEP_MS;
  for (const [m, h] of machinesHealth) if (h.ts < cut) machinesHealth.delete(m);
}

  const MACHINE_LABEL = /^[a-z0-9-]{1,24}$/;

  async function route({ req, res, q, P, auth, ctx }) {
    const isChat = P === "/session/chat";
    const isPrompts = P === "/session/prompts";
    const isPrompt = P === "/session/prompt" || P === "/session/prompt/claim" || P === "/session/prompt/ack" || P === "/session/prompt/cancel";
    const isAttachment = P === "/session/attachment";
    const isPromptStatus = P === "/session/prompts/status";
    const isControl = P === "/session/control";
    const isAnswer = P === "/session/answer";
    const isCrewCommand = P === "/crew/command";
    const isProjectStart = P === "/project/start";
    const isCrewRoster = P === "/crew/roster";
    const isMachinesHealth = P === "/machines/health";
    if (!isControl && !isChat && !isPrompts && !isPrompt && !isPromptStatus && !isAttachment && !isAnswer && !isCrewCommand && !isProjectStart && !isCrewRoster && !isMachinesHealth) return false;
    const { body, json, canon, scopeAllows, canRead } = ctx;

    if (req.method === "POST" && isControl) {
      const b = await body(req);
      const project = canon(String(b.project || "").slice(0, 80));
      if (!scopeAllows(auth?.identity, project, "approver")) return json(res, 403, { error: "approver scope required" });
      const mirror = mirrors.get(project);
      if (!mirror || !b.session || b.session !== mirror.session) return json(res, 409, { error: "session changed; refresh before changing controls" });
      const choices = { model: "models", mode: "modes", permission: "permissions" };
      const key = choices[b.dial];
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: reject non-string HTTP control values before comparing the advertised catalog.
      if (!key || typeof b.value !== "string" || !mirror.meta.controls?.[key]?.some(c => c.value === b.value)) {
        return json(res, 400, { error: "control is not offered by this session" });
      }
      expireQueued();
      if (queueFull()) return json(res, 429, { error: "prompt queue full" });
      const p = { id: ++state.sessionPromptSeq, project, session: mirror.session, kind: "control",
        dial: b.dial, value: b.value, text: "", by: String(auth?.identity?.name || "").slice(0, 120), ts: now(), status: "queued" };
      state.sessionPrompts.push(p);
      trimPrompts(); markDirty();
      appendEvent("chat.control.queued", project, p.by, { promptId: p.id, dial: p.dial, value: p.value });
      pushEventToStreams({ ts: p.ts, type: "chat.prompt", id: p.id, project });
      return json(res, 200, { id: p.id, status: p.status });
    }

    // #12137: the phone's answer to an AskUserQuestion joins the SAME queue as a plain prompt,
    // as kind "answer" — same claim, ack, expiry and audit trail; the desktop relay maps the
    // picks to keystrokes and types them, or acks "stale" when the ask is gone.
    if (req.method === "POST" && isAnswer) {
      const b = await body(req);
      const project = canon(String(b.project || "").slice(0, 80));
      const session = String(b.session || "").slice(0, 200);
      const toolId = String(b.toolId || "").slice(0, 200);
      if (!project) return json(res, 400, { error: "project required" });
      if (!session) return json(res, 400, { error: "session required" });
      if (!toolId) return json(res, 400, { error: "toolId required" });
      // #12912: a multi-question ask carries answers[] (1..4 entries, one per question in
      // order); the old single-question { picks, other } body normalizes to one entry.
      // A generic pending prompt instead carries its selected option id as choice.
      const choice = String(b.choice || "").trim().slice(0, 200);
      const normEntry = (e) => {
        const picks = (Array.isArray(e?.picks) ? e.picks : []).map(Number).filter(Number.isInteger).slice(0, ANSWER_PICKS_MAX);
        const other = String(e?.other || "").slice(0, ANSWER_OTHER_MAX);
        if (!picks.length && !other.trim()) return null;
        const entry = { picks };
        if (other.trim()) entry.other = other;
        return entry;
      };
      let answers = [];
      if (!choice && Array.isArray(b.answers)) {
        if (!b.answers.length || b.answers.length > ANSWER_ENTRIES_MAX) {
          return json(res, 400, { error: `answers needs 1..${ANSWER_ENTRIES_MAX} entries` });
        }
        answers = b.answers.map(normEntry);
        if (answers.some(a => !a)) return json(res, 400, { error: "each answer needs picks or a non-blank other" });
      } else if (!choice) {
        const entry = normEntry(b);
        if (!entry) return json(res, 400, { error: "choice, picks or other required" });
        answers = [entry];
      }
      expireQueued();
      if (queueFull()) return json(res, 429, { error: "prompt queue full; try again after pending work finishes" });
      state.sessionPromptSeq += 1;
      const text = choice || answers.map(a => a.other ? a.other : `picks ${a.picks.join(", ")}`).join("; ");
      const p = { id: state.sessionPromptSeq, project, kind: "answer", session, toolId,
        text, by: String(auth?.identity?.name || "").slice(0, 120), ts: now(), status: "queued" };
      if (choice) p.choice = choice;
      else p.answers = answers;
      state.sessionPrompts.push(p);
      trimPrompts();
      markDirty();
      appendEvent("chat.prompt.queued", project, p.by, { promptId: p.id, kind: "answer", toolId, text: text.slice(0, EVENT_TEXT_MAX) });
      pushEventToStreams({ ts: p.ts, type: "chat.prompt", id: p.id, project });
      return json(res, 200, { id: p.id, status: "queued" });
    }

    if (req.method === "POST" && isProjectStart) {
      const b = await body(req);
      const requestedProject = String(b.project || "");
      if (requestedProject.length > 80 || !PROJECT_NAME.test(requestedProject)) {
        return json(res, 400, { error: "project must be 1..80 characters and match ^[A-Za-z0-9][A-Za-z0-9._-]*$" });
      }
      const project = canon(requestedProject);
      if (!scopeAllows(auth?.identity, project, "approver")) return json(res, 403, { error: "approver role required" });
      const machine = String(b.machine || "");
      if (!MACHINE_LABEL.test(machine)) return json(res, 400, { error: "machine must match ^[a-z0-9-]{1,24}$" });
      const permissions = String(b.permissions || "");
      if (permissions === "bypass") return json(res, 403, { error: "phone project starts require ask permissions" });
      if (permissions !== "ask") return json(res, 400, { error: "permissions must be ask" });
      if (b.existing !== undefined && b.existing !== true && b.existing !== false) return json(res, 400, { error: "existing must be boolean" });
      const existing = b.existing === true;
      if (existing && (b.brief !== undefined || b.source !== undefined)) {
        return json(res, 400, { error: "existing project starts do not accept brief or source" });
      }
      if (existing) {
        const registered = Object.hasOwn(state.projectMeta, project) || state.tasks.some(t => canon(t.project) === project)
          || Object.values(state.peers).some(peer => canon(peer?.project) === project);
        if (!registered) return json(res, 404, { error: "project is not registered" });
        const orchestrator = orchestratorPresence(state.peers, project, { machine, now: now(), onlineMs: ctx.ONLINE_MS });
        if (orchestrator.state !== "absent") {
          return json(res, 200, { id: 0, status: "done", outcome: "done", output: "already running", error: "", project, machine,
            session: orchestrator.session, lastSeen: orchestrator.lastSeen });
        }
      }
      if (b.brief != null && b.source != null) return json(res, 400, { error: "brief and source are mutually exclusive" });
      const brief = b.brief == null ? "" : String(b.brief);
      if (Buffer.byteLength(brief) > PROJECT_BRIEF_BYTES_MAX) return json(res, 400, { error: "brief must be at most 2 MiB" });
      const source = b.source == null ? "" : String(b.source);
      if (b.source != null && (!source.trim() || source.startsWith("-"))) {
        return json(res, 400, { error: "source must be non-empty and must not start with a flag" });
      }
      if (b.adopt !== undefined && b.adopt !== true && b.adopt !== false) return json(res, 400, { error: "adopt must be boolean" });
      const p = queueProjectStart({ project, machine, by: String(auth?.identity?.name || "").slice(0, 120), existing,
        brief: b.brief == null ? undefined : brief, source: b.source == null ? undefined : source, adopt: b.adopt });
      if (!p) return json(res, 429, { error: "prompt queue full; try again after pending work finishes" });
      return json(res, 200, { id: p.id, status: "queued", project });
    }

    // #12140: the phone drives crew lifecycle through the SAME prompt queue as chat prompts and
    // answers, as kind "crew" — same claim, ack, TTL expiry and audit trail. The hub validates the
    // specs and refuses the dangerous shapes; the desktop relay re-validates and runs the CLI.
    if (req.method === "POST" && isCrewCommand) {
      const b = await body(req);
      const project = canon(String(b.project || "").slice(0, 80));
      if (!project) return json(res, 400, { error: "project required" });
      // Approver or owner on the project — authorize() only proves write for an unknown POST path.
      if (!scopeAllows(auth?.identity, project, "approver")) return json(res, 403, { error: "approver role required" });
      const action = String(b.action || "");
      if (!["up", "down", "swap"].includes(action)) return json(res, 400, { error: "action must be up, down or swap" });
      const seats = (Array.isArray(b.seats) ? b.seats : []).map(s => String(s ?? "").slice(0, 120));
      if (seats.length > CREW_SEATS_MAX) return json(res, 400, { error: `at most ${CREW_SEATS_MAX} seats per command` });
      const from = String(b.from || "").slice(0, 120);
      const to = String(b.to || "").slice(0, 120);
      const specs = [...seats, from, to].filter(Boolean);
      const flagged = specs.find(v => v.startsWith("-"));
      if (flagged) return json(res, 400, { error: `flag-like value refused: ${flagged}` });
      const invalid = specs.find(v => !CREW_SPEC.test(v));
      if (invalid) return json(res, 400, { error: `invalid seat spec: ${invalid}` });
      // numbered claude seats (claude-2) draw the same quota as claude
      if (specs.some(v => /^claude(-\d+)?$/.test(v.split(":")[0]))) return json(res, 400, { error: CREW_CLAUDE_REFUSAL });
      if (action === "up" && !seats.length) return json(res, 400, { error: "up needs at least one seat" });
      if (action === "swap" && (!from || !to)) return json(res, 400, { error: "swap needs from and to" });
      // #13918: optional target machine; a row with one is claimable only by that machine.
      const rowMachine = b.machine == null || b.machine === "" ? "" : String(b.machine);
      if (rowMachine && !MACHINE_LABEL.test(rowMachine)) return json(res, 400, { error: "machine must match ^[a-z0-9-]{1,24}$" });
      // #14923: an untargeted row is claimable by ANY relay; with more than one machine answering,
      // a down meant for one could run on another. Refuse rather than guess.
      if (!rowMachine && freshRosterCount() > 1) {
        return json(res, 409, { error: "more than one machine is answering crew commands; name the machine to run this on" });
      }
      expireQueued();
      if (queueFull()) return json(res, 429, { error: "prompt queue full; try again after pending work finishes" });
      state.sessionPromptSeq += 1;
      // down with an empty seat list means the whole project.
      const text = action === "swap" ? `swap ${from} ${to}` : seats.length ? `${action} ${seats.join(" ")}` : `${action} ${project}`;
      const p = { id: state.sessionPromptSeq, project, kind: "crew", action, seats, text,
        by: String(auth?.identity?.name || "").slice(0, 120), ts: now(), status: "queued" };
      if (from) p.from = from;
      if (to) p.to = to;
      if (rowMachine) p.machine = rowMachine;
      state.sessionPrompts.push(p);
      trimPrompts();
      markDirty();
      appendEvent("chat.prompt.queued", project, p.by, { promptId: p.id, kind: "crew", action, text: text.slice(0, EVENT_TEXT_MAX) });
      pushEventToStreams({ ts: p.ts, type: "chat.prompt", id: p.id, project });
      return json(res, 200, { id: p.id, status: "queued" });
    }

    // The roster row is keyed on the SIGNER's identity name (any body machine is
    // ignored) so it matches the chat mirror's host.
    if (req.method === "POST" && isCrewRoster) {
      const b = await body(req);
      if (!scopeAllows(auth?.identity, "", "owner")) return json(res, 403, { error: "owner role required" });
      // #13918: a validated body machine label keys the row, so two machines on one owner key
      // coexist; without one the signer name keys it as before.
      const bodyMachine = b.machine == null || b.machine === "" ? "" : String(b.machine);
      if (bodyMachine && !MACHINE_LABEL.test(bodyMachine)) return json(res, 400, { error: "machine must match ^[a-z0-9-]{1,24}$" });
      const machine = bodyMachine || String(auth?.identity?.name || b.machine || "").slice(0, 120);
      if (!machine) return json(res, 400, { error: "machine required" });
      const seats = (Array.isArray(b.seats) ? b.seats : []).slice(0, 50).map(s => ({
        agent: String(s?.agent || "").slice(0, 40),
        // what `trantor up` takes for this seat (glm:zai-coding-plan); only a valid spec is kept
        spec: CREW_SPEC.test(String(s?.spec || "")) ? String(s.spec) : "",
        label: String(s?.label || "").slice(0, 120),
        plan: String(s?.plan || "").slice(0, 40),
        metered: !!s?.metered,
        available: !!s?.available,
        reason: String(s?.reason || "").slice(0, 200),
      })).filter(s => s.agent);
      const row = { machine, updatedAt: now(), seats };
      if (b.projects !== undefined) {
        if (!Array.isArray(b.projects)) return json(res, 400, { error: "projects must be an array" });
        row.projects = [...new Set(b.projects.map(String).filter(project => project.length <= 80 && PROJECT_NAME.test(project)))].sort().slice(0, 200);
      }
      roster.set(machine, row);
      const response = { ok: true, machine, seats: seats.length };
      if (row.projects) response.projects = row.projects.length;
      return json(res, 200, response);
    }

    if (req.method === "GET" && isCrewRoster) {
      return json(res, 200, { machines: [...roster.values()] });
    }

    // #13920: a seat-signed POST (write on its own project, machine label from the body — the
    // signer is a seat like "glm:trantor", not a machine, so the roster's signer-keying cannot
    // apply). The label is held to the machineLabel grammar and every number is validated; the
    // payload ts is ignored in favour of the hub's receive time.
    if (req.method === "POST" && isMachinesHealth) {
      const b = await body(req);
      const machine = String(b.machine || "");
      if (!/^[a-z0-9][a-z0-9._-]{0,119}$/i.test(machine)) return json(res, 400, { error: "machine must be a hostname or configured machine ID (120 characters maximum)" });
      const cpuPct = Number(b.cpuPct);
      if (!Number.isFinite(cpuPct) || cpuPct < 0 || cpuPct > 100000) return json(res, 400, { error: "cpuPct must be a finite percent (load can exceed 100)" });
      const memUsed = Number(b.memUsed);
      const memTotal = Number(b.memTotal);
      if (!Number.isFinite(memUsed) || !Number.isFinite(memTotal) || memUsed < 0 || memTotal <= 0 || memUsed > memTotal) {
        return json(res, 400, { error: "memUsed/memTotal must be bytes with used <= total" });
      }
      machinesHealth.set(machine, { machine, cpuPct: Math.round(cpuPct), memUsed: Math.round(memUsed), memTotal: Math.round(memTotal), ts: now() });
      return json(res, 200, { ok: true, machine });
    }

    if (req.method === "GET" && isMachinesHealth) {
      pruneMachinesHealth();
      const machines = [...machinesHealth.values()]
        .map(h => ({ ...h, stale: now() - h.ts > HEALTH_STALE_MS }))
        .sort((a, b) => a.machine.localeCompare(b.machine));
      return json(res, 200, { machines, staleAfterMs: HEALTH_STALE_MS });
    }

    if (req.method === "POST" && isChat) {
      const b = await body(req);
      // the same canon the GET reads with, or a publish and a read could name two mirrors
      b.project = canon(String(b.project || "").slice(0, 80));
      const r = mergeChat(b, auth);
      return json(res, r.code, r.body);
    }

    if (req.method === "GET" && isChat) {
      const project = canon(String(q.project || "").slice(0, 80));
      const m = mirrors.get(project);
      if (q.cursor === "1") return json(res, 200, { session: m?.session || "", have: m?.have || 0 });
      if (!m) return json(res, 200, { session: "", total: 0, turns: [], meta: {}, prompt: null, updatedAt: 0, host: "" });
      const afterRaw = Number(q.after);
      const after = Number.isFinite(afterRaw) ? afterRaw : -1;
      const turns = [...m.turns.values()].filter(t => t.idx > after).sort((a, b) => a.idx - b.idx).slice(0, CHAT_PAGE);
      return json(res, 200, { session: m.session, total: m.total, turns, meta: m.meta, prompt: m.prompt, updatedAt: m.updatedAt, host: m.host });
    }

    if (req.method === "POST" && P === "/session/prompt") {
      const b = await body(req);
      const project = canon(String(b.project || "").slice(0, 80));
      let text = String(b.text || "");
      if (!project || !text.trim()) return json(res, 400, { error: "project and non-empty text required" });
      const targetSession = mirrors.get(project)?.session || "";
      if (b.session !== undefined && (!targetSession || b.session !== targetSession)) {
        return json(res, 409, { error: "The session changed; refresh before sending." });
      }
      let diffComment;
      if (b.diffComment !== undefined) {
        res.setHeader("Cache-Control", "no-store");
        if (project === "*" || project === "all") return json(res, 400, { error: "one explicit project required" });
        if (ctx.AUTH_MODE !== "off" && !scopeAllows(auth?.identity, project, "approver")) return json(res, 403, { error: "approver role required" });
        const parsedComment = parseDiffComment(b.diffComment);
        if (!parsedComment.success) return json(res, 400, { error: "invalid diff comment path, line, side or sequence" });
        diffComment = parsedComment.data;
        text = `Diff comment on ${diffComment.path}:${diffComment.line} (${diffComment.side}, changes ${diffComment.sequence}):\n\n${text}`;
      }
      if (text.length > PROMPT_TEXT_MAX) return json(res, 400, { error: `text must be <= ${PROMPT_TEXT_MAX} chars` });
      const parsed = parseAttachments(b.attachments);
      if (parsed.error) return json(res, 400, { error: parsed.error });
      expireQueued();
      if (queueFull()) return json(res, 429, { error: "prompt queue full; try again after pending work finishes" });
      const liveBytes = state.sessionPrompts
        .filter(p => p.project === project && isLivePrompt(p))
        .reduce((total, p) => total + (p.attachments || []).reduce((sum, a) => sum + a.size, 0), 0);
      const incomingBytes = parsed.attachments.reduce((sum, a) => sum + a.bytes.length, 0);
      if (liveBytes + incomingBytes > PROJECT_ATTACHMENT_BYTES_MAX) {
        return json(res, 413, { error: "project live attachments exceed 64 MiB" });
      }
      state.sessionPromptSeq += 1;
      const p = { id: state.sessionPromptSeq, project, session: targetSession, text, by: String(auth?.identity?.name || "").slice(0, 120), ts: now(), status: "queued",
        agent: mirrors.get(project)?.meta?.agent || "" };
      if (diffComment) p.diffComment = diffComment;
      try {
        p.attachments = storeAttachments(p.id, parsed.attachments);
      } catch (error) {
        return json(res, 500, { error: String(error?.message || error) });
      }
      state.sessionPrompts.push(p);
      trimPrompts();
      markDirty();
      if (p.attachments.length) appendEvent("chat.prompt.queued", project, p.by,
        { promptId: p.id, text: text.slice(0, EVENT_TEXT_MAX), attachments: p.attachments.length });
      else appendEvent("chat.prompt.queued", project, p.by, { promptId: p.id, text: text.slice(0, EVENT_TEXT_MAX) });
      pushEventToStreams({ ts: p.ts, type: "chat.prompt", id: p.id, project });
      return json(res, 200, { id: p.id, status: "queued" });
    }

    // The public view of a queue row: plain prompts are kind "prompt"; answers carry their
    // session, toolId and normalized answers (plus legacy picks/other for a one-entry answer); crew commands carry action, seats, from and to —
    // so the claiming desktop has everything it needs. Attachments ride as metadata only;
    // the bytes go to the claimer through GET /session/attachment.
    const promptView = (p) => {
      const view = { id: p.id, project: p.project, text: p.text, by: p.by, ts: p.ts, status: p.status, kind: p.kind || "prompt" };
      if (!p.kind || p.kind === "prompt") view.session = p.session || "";
      if (p.diffComment) view.diffComment = p.diffComment;
      if (p.attachments?.length) view.attachments = p.attachments.map(({ name, size }) => ({ name, size }));
      if (p.kind === "control") { view.session = p.session; view.dial = p.dial; view.value = p.value; }
      if (p.kind === "answer") {
        view.session = p.session; view.toolId = p.toolId;
        if (p.choice) view.choice = p.choice;
        else {
          // #12912: the view always carries the normalized answers; the legacy top-level picks and
          // other ride along only for a one-entry answer so a desktop that predates it keeps working.
          // A row persisted before answers[] shipped has picks/other but no answers — derive the one
          // entry from them so new clients read old rows too.
          let answers = Array.isArray(p.answers) && p.answers.length ? p.answers : null;
          if (!answers) {
            const entry = { picks: Array.isArray(p.picks) ? p.picks : [] };
            if (String(p.other || "").trim()) entry.other = p.other;
            answers = [entry];
          }
          view.answers = answers;
          if (answers.length === 1) {
            view.picks = answers[0].picks;
            if (answers[0].other?.trim()) view.other = answers[0].other;   // absent, never "", when nothing was typed
          }
        }
      }
      if (p.kind === "crew") {
        view.action = p.action; view.seats = p.seats;
        if (p.from) view.from = p.from;
        if (p.to) view.to = p.to;
        if (p.machine) view.machine = p.machine;
        if (p.action === "start") {
          view.permissions = p.permissions;
          if (p.existing === true) view.existing = true;
          if (p.ownPermissions === true) view.ownPermissions = true;
          if (p.brief !== undefined) view.brief = p.brief;
          if (p.source !== undefined) view.source = p.source;
          if (p.adopt !== undefined) view.adopt = p.adopt;
        }
      }
      return view;
    };

    if (req.method === "GET" && isPrompts) {
      expireQueued();
      const project = canon(String(q.project || "").slice(0, 80));
      const status = String(q.status || "").slice(0, 40);
      const prompts = state.sessionPrompts
        .filter(p => canRead(auth, p.project) && (!project || p.project === project) && (!status || p.status === status))
        .map(promptView);
      return json(res, 200, { prompts });
    }

    if (req.method === "POST" && P === "/session/prompt/cancel") {
      const b = await body(req);
      const p = findPrompt(b.id);
      if (!p) return json(res, 404, { error: "prompt not found" });
      if (p.status !== "held" && p.status !== "queued") {
        return json(res, 409, { error: `prompt is ${p.status}; only held or queued prompts can be cancelled`, status: p.status });
      }
      cancelPrompt(p, String(auth?.identity?.name || ""));
      return json(res, 200, { ok: true, id: p.id, status: p.status });
    }

    if (req.method === "POST" && P === "/session/prompt/claim") {
      const b = await body(req);
      expireQueued();
      const p = findPrompt(b.id);
      if (!p) return json(res, 404, { error: "prompt not found" });
      // Renewal never grants a second delivery; only the original host can extend a live claim.
      if (b.renew === true) {
        if (p.status !== "claimed" || p.host !== String(b.host || "").slice(0, 120)) {
          return json(res, 409, { error: "no matching live claim", status: p.status });
        }
        p.renewedAt = now();
        markDirty();
        return json(res, 200, { ok: true });
      }
      // The first claim wins; a second claim — even from the same host — gets 409.
      if (p.status !== "queued") return json(res, 409, { error: `prompt already ${p.status}`, status: p.status });
      // #13918: a row addressed to a machine is claimable only by that machine's label.
      if (p.machine && String(b.machine || "") !== p.machine) {
        return json(res, 409, { error: "prompt is addressed to another machine", machine: p.machine });
      }
      p.status = "claimed"; p.host = String(b.host || "").slice(0, 120); p.claimedAt = now();
      markDirty();
      // The full text goes only to the claimer.
      return json(res, 200, { ok: true, prompt: promptView(p) });
    }

    if (req.method === "POST" && P === "/session/prompt/ack") {
      const b = await body(req);
      const p = findPrompt(b.id);
      if (!p) return json(res, 404, { error: "prompt not found" });
      if (p.status !== "claimed" || p.host !== b.host) {
        return json(res, 409, { error: "no matching live claim", status: p.status });
      }
      const outcome = String(b.outcome || "");
      // #12140: a crew command acks done|failed with the CLI output tail, and the status IS the
      // outcome — never "delivered". Other kinds keep the delivered/blocked/… vocabulary.
      if (p.kind === "crew") {
        if (outcome !== "done" && outcome !== "failed") return json(res, 400, { error: "crew outcome must be done or failed" });
      } else if (!ACK_OUTCOMES.has(outcome)) {
        return json(res, 400, { error: `outcome must be one of: ${[...ACK_OUTCOMES].join(", ")}` });
      }
      const error = String(b.error || "").slice(0, EVENT_TEXT_MAX);
      p.outcome = outcome; p.error = error; p.ackedAt = now();
      if (p.kind === "crew") {
        p.output = stripAnsi(String(b.output || "")).slice(-CREW_OUTPUT_MAX);
        p.status = outcome;   // "done" or "failed"
      } else if (outcome === "delivered") {
        p.status = "delivered";
      } else if (outcome === "sent") {
        // #13913: herdr typed the text and Enter but the session has not picked it up. Terminal
        // for claiming (never re-claimed, never re-typed); phones keep it queued until the
        // transcript itself shows the turn.
        p.status = "sent";
      } else if ((outcome === "blocked" || outcome === "no_agent") && p.kind !== "answer" && p.kind !== "crew" && p.kind !== "control") {
        p.status = "held";
        p.heldAt = now();
        p.heldCount = Number(p.heldCount ?? -1) + 1;
        // #17631: nothing was running to receive it, so the next session may.
        p.awaitsSession = outcome === "no_agent";
        p.heldReason = p.awaitsSession ? "Waiting for the orchestrator to come back"
          : String(mirrors.get(p.project)?.prompt?.title || error).slice(0, 300);
      } else {
        p.status = "failed";
      }
      // Held rows need their bytes when the session accepts input again.
      if (p.status !== "held") unlinkAttachments(p);
      markDirty();
      const extra = { promptId: p.id, outcome };
      if (p.status === "held") extra.heldReason = p.heldReason;
      else if (error) extra.error = error;
      const eventType = p.status === "held" ? "chat.prompt.held" : p.status === "failed" ? "chat.prompt.failed" : "chat.prompt.delivered";
      // only the first hold of a row is audited; later re-holds are the same episode (#15142)
      if (p.status !== "held" || p.heldCount === 0) appendEvent(eventType, p.project, String(auth?.identity?.name || ""), extra);
      return json(res, 200, { ok: true, status: p.status });
    }

    if (req.method === "GET" && P === "/session/prompt") {
      expireQueued();
      const p = findPrompt(q.id);
      if (!p) return json(res, 404, { error: "prompt not found" });
      return json(res, 200, phonePromptView(p));
    }

    // #15328: one read for every pending row the phone tracks, instead of one GET per row per
    // poll. Scoped to the project in the query (auth.mjs checks read on it); ids that are unknown
    // or belong to another project are left out, which the phone reads as "not found".
    if (req.method === "GET" && isPromptStatus) {
      const project = canon(String(q.project || "").slice(0, 80));
      if (!project) return json(res, 400, { error: "project required" });
      const ids = [...new Set(String(q.ids || "").split(",").map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 200);
      expireQueued();
      const prompts = [];
      for (const id of ids) {
        const p = findPrompt(id);
        if (p && p.project === project) prompts.push(phonePromptView(p));
      }
      return json(res, 200, { prompts });
    }

    // The claiming desktop fetches one attachment's bytes. Owner-gated in auth.mjs, absent from
    // the public listener's allowlist — phones upload, they never read back.
    if (req.method === "GET" && P === "/session/attachment") {
      const p = findPrompt(q.id);
      const n = Number(q.n);
      const meta = p && Number.isInteger(n) ? (p.attachments || [])[n] : null;
      let bytes = null;
      if (meta && attachmentsDir) { try { bytes = readFileSync(attachmentPath(meta.file)); } catch {} }
      if (!bytes) return json(res, 404, { error: "attachment not found" });
      if (res.headersSent || res.writableEnded || res.destroyed) return true;
      res.writeHead(200, { "content-type": "image/jpeg", "content-length": bytes.length });
      res.end(bytes);
      return true;
    }

    return false;
  }

  function findNotificationAsk(project, toolId) {
    const mirror = mirrors.get(project);
    if (!mirror) return null;
    if (mirror.prompt?.id === toolId) return { project, session: mirror.session };
    for (const turn of mirror.turns.values()) {
      if (turn.blocks.some(block => block && (block.kind === "ask" || block.ask) &&
        String(block.toolId || block.tool_id || "") === toolId)) {
        return { project, session: mirror.session };
      }
    }
    return null;
  }

  function listNotificationAsks() {
    const rows = new Map();
    for (const [project, mirror] of mirrors) {
      for (const turn of [...mirror.turns.values()].sort((a, b) => a.idx - b.idx)) {
        for (const block of turn.blocks) {
          if (!block) continue;
          const toolId = String(block.toolId || block.tool_id || "");
          if ((block.kind === "ask" || block.ask) && toolId) {
            const key = JSON.stringify([project, toolId]);
            if (block.answer) rows.delete(key);
            else rows.set(key, { kind: "ask", id: hashId(toolId), project, toolId, session: mirror.session });
          }
        }
      }
      if (mirror.prompt) {
        const toolId = mirror.prompt.id;
        rows.set(JSON.stringify([project, toolId]), { kind: "ask", id: hashId(toolId), project, toolId,
          session: mirror.session, ts: mirror.prompt.since });
      }
    }
    return [...rows.values()];
  }

  // When each machine last showed it was awake, and the projects its relay says it can open (#17663).
  function machineReports() {
    return [...[...roster.values()].map(row => ({ machine: row.machine, seen: row.updatedAt, projects: row.projects })),
      ...[...machinesHealth.values()].map(row => ({ machine: row.machine, seen: row.ts }))];
  }

  return { route, expireQueued, queueProjectStart, cancelPrompt, machineReports, findNotificationAsk, listNotificationAsks };
}

import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setInterval } from "node:timers";

const PROMPT_CAP = 200;
const PROMPT_TTL_MS = Number(process.env.RELAY_PROMPT_TTL_MS || 120000);
const HELD_PROMPT_TTL_MS = Number(process.env.RELAY_HELD_PROMPT_TTL_MS || 24 * 60 * 60 * 1000);
// Claims cover the desktop's 240s crew timeout plus ack slack; heartbeats cover lock waits.
const CLAIM_TTL_MS = 300000;
const PROMPT_SWEEP_MS = Number(process.env.RELAY_PROMPT_SWEEP_MS || 30000);
const EXPIRED_REASON = "No Mac is relaying this project. Is the Trantor app open?";
const CLAIMED_EXPIRED_REASON = "The Mac claimed this prompt but never delivered it. Try sending it again.";
const HELD_EXPIRED_REASON = "Your message was never delivered. You can send it again.";
// #12161: photo attachments ride POST /session/prompt as base64 JPEGs. The phone downscales to
// the byte cap; the hub stores the bytes on disk next to its state (never in bus.json) and hands
// metadata to the claiming desktop, which downloads them through GET /session/attachment.
const ATTACHMENTS_MAX = 4;
const ATTACHMENT_BYTES_MAX = 2 * 1024 * 1024;
const ATTACHMENT_B64_MAX = Math.ceil(ATTACHMENT_BYTES_MAX / 3) * 4;
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

export function createPromptQueue({ state, markDirty, appendEvent, pushEventToStreams, attachmentsDir, mirrors }) {
  const now = () => Date.now();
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

  // A delayed sweep after restart must count time spent offline, including while the hub was down.
  function holdOffline(p, since) {
    p.status = "held";
    p.heldAt = since;
    p.awaitsSession = true;
    p.outcome = "offline";
    p.heldReason = "Your Mac is offline. This will be delivered when it's back.";
    appendEvent("chat.prompt.held", p.project, p.by,
      { promptId: p.id, outcome: p.outcome, heldReason: p.heldReason });
  }

  function expireQueued() {
    let changed = false;
    const time = now();
    const timedOutClaims = new Set();
    for (const p of state.sessionPrompts) {
      if (!isLivePrompt(p)) continue;
      const claimed = p.status === "claimed";
      const held = p.status === "held";
      const from = claimed ? (p.renewedAt || p.claimedAt) : held ? p.heldAt : p.ts;
      const ttl = claimed ? CLAIM_TTL_MS : held ? HELD_PROMPT_TTL_MS : PROMPT_TTL_MS;
      const deadlinePassed = !claimed && p.offlineUntil && time >= p.offlineUntil;
      if (!deadlinePassed && (!from || time - from <= ttl)) continue;
      if (p.status === "queued" && (!p.kind || p.kind === "prompt") && !p.diffComment) {
        p.offlineUntil ??= p.ts + PROMPT_TTL_MS + HELD_PROMPT_TTL_MS;
        if (time < p.offlineUntil) {
          holdOffline(p, p.ts + PROMPT_TTL_MS);
          changed = true;
          continue;
        }
      }
      if (claimed && p.offlineUntil) timedOutClaims.add(p.project);
      p.status = "expired"; p.outcome = "expired";
      p.error = claimed ? CLAIMED_EXPIRED_REASON : held || p.offlineUntil ? HELD_EXPIRED_REASON : EXPIRED_REASON;
      unlinkAttachments(p);
      appendEvent("chat.prompt.failed", p.project, p.by, { promptId: p.id, outcome: "expired", error: p.error });
      changed = true;
    }
    for (const project of timedOutClaims) releaseNextOffline(project);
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
    const released = p.status === "queued" && p.offlineUntil;
    p.status = "cancelled";
    p.outcome = "cancelled";
    p.cancelledAt = now();
    if (released) releaseNextOffline(p.project);
    unlinkAttachments(p);
    markDirty();
    appendEvent("chat.prompt.failed", p.project, by, { promptId: p.id, outcome: "cancelled" });
  }
  const promptSweep = () => {
    sweepAttachments();
    if (state.sessionPrompts.some(isLivePrompt)) expireQueued();
  };
  const sweep = setInterval(promptSweep, PROMPT_SWEEP_MS);
  sweep.unref?.();

  function releaseHeld(project) {
    expireQueued();
    const held = state.sessionPrompts.filter(p => {
      if (p.project !== project || p.status !== "held") return false;
      if (p.outcome === "offline") return false;
      const count = Number(p.heldCount || 0);
      const backoff = Math.min(2 ** count * 1000, 60000);
      return now() - (p.heldAt || p.ts || 0) >= backoff;
    }).sort((a, b) => (a.heldAt || a.ts || 0) - (b.heldAt || b.ts || 0) || a.id - b.id);
    for (const p of held) release(p);
    releaseNextOffline(project);
  }

  // Desktop claims race, even on one Mac. Offer only the oldest live offline row until it finishes.
  function releaseNextOffline(project) {
    const mirror = mirrors.get(project);
    if (!mirror || mirror.meta.blocked) return;
    const first = state.sessionPrompts.find(p => p.project === project && p.offlineUntil && isLivePrompt(p));
    if (first?.status === "held" && first.outcome === "offline" && now() < first.offlineUntil) release(first);
  }

  function release(p) {
    const project = p.project;
    const mirror = mirrors.get(project);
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
    markDirty();
  }

  return { findPrompt, phonePromptView, isLivePrompt, attachmentPath, unlinkAttachments,
    parseAttachments, storeAttachments, expireQueued, trimPrompts, queueFull, queueProjectStart,
    cancelPrompt, releaseHeld, releaseNextOffline };
}

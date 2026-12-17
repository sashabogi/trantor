import { asString } from "../lib/decode.mjs";
import { askCard, captureThread, openQuestion } from "./capture-thread.mjs";
import { captureKey, findCapture, rememberCapture } from "./capture-keys.mjs";
import { stampContractDelivery } from "../lib/contract-delivery.mjs";

// Check the key and expected question in the same synchronous hub turn as the send. A lost
// response can be retried even after a second ask, without answering that ask by mistake.
export function sendCaptureReply(ctx, auth, b) {
  const project = ctx.canon(b.project);
  const task = ctx.state.tasks.find(t => t.id === b.card && t.project === project && t.source === "capture");
  if (!task) return { code: 404, payload: { error: "Capture card not found" } };
  const key = asString(b.key)?.toLowerCase() ?? "";
  const by = asString(b.by)?.trim();
  const text = ctx.stripNulText(asString(b.text)).trim();
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(key) || !by || /[\r\n\0]/.test(by) || !text) {
    return { code: 400, payload: { error: "A UUID key, recorder name and non-empty answer are required" } };
  }
  const prior = task.captureReplyKeys?.[key];
  if (prior) return { code: 200, payload: { ok: true, id: prior, deduped: true } };
  const thread = captureThread(task, ctx.state.messages);
  const question = openQuestion(thread);
  if (!question) return { code: 409, payload: { error: "No open question on this ticket" } };
  if (question.id !== b.re) return { code: 409, payload: { error: "The open question changed. Refresh the ticket before replying." } };
  const from = auth?.identity?.name || b.from;
  if (from === question.by) return { code: 409, payload: { error: "The asking session cannot wake itself" } };
  return sendMessage(ctx, auth, { project, from, to: question.by, kind: "delivery", re: question.id,
    text: `Capture reply on #${task.id} from ${by}: ${text}` }, { card: task.id, key, by, text, thread });
}

export function sendMessage(ctx, auth, b, recorder) {
  const { state, stripNulText, crossProjectGuard, touch, pushToStreams,
    appendEvent, now, markDirty, assertNoSecrets } = ctx;
  const reply = (code, payload) => ({ code, payload });
  const text = stripNulText(b.text);
  if (!b.from || !text.trim()) return reply(400, { error: "from and non-empty text required" });
  const secretCheck = assertNoSecrets(text);
  if (!secretCheck.ok) return reply(400, { error: "secret detected", kinds: secretCheck.kinds || [] });
  if (auth?.identity && String(b.from) !== String(auth.identity.name || "")) return reply(403, { error: "from must match signer" });
  const cpg = crossProjectGuard(auth, "/send", b);
  if (!cpg.ok) return reply(cpg.code, { error: cpg.error });
  touch(b.from, undefined, undefined, undefined, auth);
  const fromProj = state.peers[b.from]?.project || (b.from && b.from.includes(":") ? b.from.split(":").pop() : "");
  const re = Number.isFinite(Number(b.re)) && Number(b.re) > 0 ? Number(b.re) : 0;
  const kind = String(b.kind || "").slice(0, 40);
  const key = captureKey(b.key || text.split(/\r?\n/, 1)[0]);
  const rawProject = String(b.project || fromProj || "").slice(0, 80);
  const project = key ? ctx.canon(rawProject) : rawProject;
  const priorCapture = findCapture(state, project, "message", key, now());
  if (priorCapture) return reply(200, { ok: true, id: priorCapture.id, deduped: true });
  const msg = { id: ++state.seq, ts: now(), from: b.from || "anon", to: b.to || "all", text, project };
  if (re) msg.re = re;
  if (kind) msg.kind = kind;
  if (b.wake === false) msg.wake = false;
  stampContractDelivery(msg, state.messages);
  const peer = state.peers[msg.from];
  if (msg.to === "all" && msg.kind === "status" && peer?.status === "crew member booting" && /^[A-Za-z0-9_.-]+ reporting — ready for a contract\b/.test(msg.text.trim())) {
    peer.status = "idle";
    peer.phase = "idle";
    peer.phaseSince = msg.ts;
  }
  rememberCapture(state, project, "message", key, msg.id, now());
  state.messages.push(msg); if (state.messages.length > 5000) state.messages.splice(0, 1000);
  markDirty(); pushToStreams(msg);
  const refs = [...new Set((msg.text.match(/#(\d{1,7})(?![0-9])/g) || []).map(s => Number(s.slice(1))))].slice(0, 8);
  appendEvent("message", msg.project, msg.from, { msgId: msg.id, toSession: msg.to, text: msg.text.slice(0, 2000), refs });
  applyAsk(ctx, msg, refs, re, recorder);
  const result = { ok: true, id: msg.id };
  if (msg.kind === "delivery") result.delivery = true;
  return reply(200, result);
}

function applyAsk(ctx, msg, refs, re, recorder) {
  const { kind, text } = msg;
  const { state, copyTask, now, appendTaskLog, appendCardEvent, markDirty } = ctx;
  const askCardMove = (cardId, to, noteText) => {
    const found = cardId && state.tasks.find(x => x.id === cardId && x.project === msg.project);
    if (!found) return;
    const moving = found.status !== to && (to !== "doing" || found.status === "blocked");
    if (!moving && found.source !== "capture") return;
    const t = copyTask(found);
    if (t.source === "capture") {
      if (recorder) {
        // The send itself can trim an older question off the bus. Use the thread we validated.
        t.captureThread = [...recorder.thread, { id: msg.id, from: "recorder", by: recorder.by, kind: "answer",
          text: recorder.text, at: new Date(msg.ts).toISOString(), re }];
        (t.captureReplyKeys ||= {})[recorder.key] = msg.id;
      } else {
        t.captureThread = captureThread(t, state.messages);
        if (!t.captureThread.some(row => row.id === msg.id)) return;
      }
      if (!moving) {
        appendTaskLog(t, msg.from, noteText);
        t.updated = now();
        markDirty();
        return;
      }
    }
    const from = t.status;
    (t.history ||= []).push({ from, to, by: msg.from, ts: now() });
    if (t.history.length > 40) t.history.splice(0, 10);
    t.status = to; t.updated = now();
    appendTaskLog(t, msg.from, noteText); appendCardEvent("moved", t, msg.from, from, to); markDirty();
  };
  if (kind === "ask") askCardMove(refs[0] || 0, "blocked", msg.text);
  else if (re) {
    const opened = state.messages.find(m => m.id === re && m.kind === "ask");
    const card = recorder?.card ?? (opened && askCard(opened.text));
    if (card) askCardMove(card, "doing", `answered: ${text}`);
  }
}

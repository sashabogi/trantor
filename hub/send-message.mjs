import { z } from "zod";
import { recordPersonQuestion, resolvePerson } from "./people.mjs";
import { projectOrchestrator } from "./project-lead.mjs";
import { asString } from "../lib/decode.mjs";
import { askCard, captureThread, openQuestion } from "./capture-thread.mjs";
import { captureKey, findCapture, rememberCapture } from "./capture-keys.mjs";
import { stampContractDelivery } from "../lib/contract-delivery.mjs";
import { hasContractText } from "../lib/turn-policy.mjs";
import { isLasting, readRequestId, rememberRequest, repeatedRequest } from "./request-ids.mjs";
import { nextMessageId } from "./message-ids.mjs";
import { lateNote } from "../lib/outbox.mjs";
import { leaveTesting } from "./card-try.mjs";
import { DISMISSED_TEXT } from "../lib/inbox-question.mjs";
import { addToQuestion, endQuestion, repeatedAnswer, replyTo } from "./question-answer.mjs";
import { maySettle } from "./question-rights.mjs";
import { openQuestionRequest, requestFor, trimMessages } from "./requests.mjs";

const askOptions = z.array(z.string().trim().min(1).max(500)).min(2).max(4).optional();

// Check the key and expected question in the same synchronous hub turn as the send. A lost
// response can be retried even after a second ask, without answering that ask by mistake.
export function captureMessageInput(ctx, b, { allowEmptyText = false } = {}) {
  const key = asString(b.key)?.toLowerCase() ?? "";
  const by = asString(b.by)?.trim();
  const text = ctx.stripNulText(asString(b.text)).trim();
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(key) || !by || /[\r\n\0]/.test(by) || (!text && !allowEmptyText)) {
    throw new Error("A UUID key, recorder name and non-empty text are required");
  }
  return { key, by, text };
}

export function sendCaptureMessage(ctx, auth, b, ask, request = false) {
  const project = ctx.canon(b.project);
  const task = ctx.state.tasks.find(t => t.id === b.card && t.project === project && (request ? t.kind === "request" : t.source === "capture"));
  if (!task) return { code: 404, payload: { error: request ? "Request card not found" : "Capture card not found" } };
  let input;
  try { input = captureMessageInput(ctx, b); }
  catch (error) { return { code: 400, payload: { error: error.message } }; }
  const { key, by, text } = input;
  const operationKey = ask ? `ask:${key}` : key;
  const prior = task.captureReplyKeys?.[operationKey];
  if (prior) return { code: 200, payload: { ok: true, id: prior, deduped: true }, lasting: ask };
  const thread = captureThread(task, ctx.state.messages);
  const from = auth?.identity?.name || b.from;
  if (!ask && !maySettle(ctx, auth, { project, to: request ? `person:${task.to?.id}` : "recorder" }, from)) {
    return { code: 403, payload: { error: "only a person can answer this question" } };
  }
  let author = "recorder";
  if (request) {
    const recipient = task.to;
    author = recipient?.id === by || recipient?.name?.toLowerCase() === by.toLowerCase() ? "person" : "operator";
  }
  const recorder = { card: task.id, key: operationKey, by, text, thread, ask, author };
  if (ask) {
    const to = projectOrchestrator(ctx, project, { except: from }).session;
    if (!to) return { code: 409, payload: { error: "No orchestrator registered for this project" } };
    return sendMessage(ctx, auth, { project, from, to, kind: "contract",
      text: `Capture bump on #${task.id}. Check the card and reply this turn with relay_send to the sender, re set to this message id. Explain the current state and what it waits on in plain words.
${by} asks: ${text}` }, recorder);
  }
  const question = openQuestion(thread);
  if (!question) return { code: 409, payload: { error: "No open question on this ticket" } };
  if (question.id !== b.re && !(request && b.re === undefined)) return { code: 409, payload: { error: "The open question changed. Refresh the ticket before replying." } };
  if (from === question.by) return { code: 409, payload: { error: "The asking session cannot wake itself" } };
  return sendMessage(ctx, auth, { project, from, to: request ? question.by : auth?.captureHolder || question.by, kind: "delivery", re: question.id,
    text: `${request ? "Request answer" : "Capture reply"} on #${task.id} from ${by}: ${text}` }, recorder);
}

/// `lasting` on the result: the route answers 200 only once the message is stored.
/// `settleAs` is how a person's reply ends the question it names: answered, declined or dismissed.
export function sendMessage(ctx, auth, b, recorder, settleAs = "answered") {
  const { state, stripNulText, crossProjectGuard, touch, pushToStreams,
    appendEvent, now, markDirty, assertNoSecrets } = ctx;
  const text = stripNulText(b.text);
  const kind = String(b.kind || "").slice(0, 40);
  const lastingKind = isLasting(kind) || (!kind && hasContractText(text));
  const request = readRequestId(b, lastingKind);
  const lasting = lastingKind || !!request.id;
  const reply = (code, payload) => ({ code, payload, lasting });
  if (!b.from || !text.trim()) return reply(400, { error: "from and non-empty text required" });
  const choices = askOptions.safeParse(b.options);
  if (!choices.success || (b.options !== undefined && b.kind !== "ask")) {
    return reply(400, { error: "Ask options must contain two to four non-empty choices" });
  }
  if (request.error) return reply(400, { error: request.error });
  const secretCheck = assertNoSecrets([text, ...(choices.data ?? [])].join("\n"));
  if (!secretCheck.ok) return reply(400, { error: "secret detected", kinds: secretCheck.kinds || [] });
  if (auth?.identity && String(b.from) !== String(auth.identity.name || "")) return reply(403, { error: "from must match signer" });
  const cpg = crossProjectGuard(auth, "/send", b);
  if (!cpg.ok) return reply(cpg.code, { error: cpg.error });
  touch(b.from, undefined, undefined, undefined, auth);
  const repeated = repeatedRequest(state, b.from, request, now());
  if (repeated) return reply(repeated.code, repeated.payload);
  const fromProj = state.peers[b.from]?.project || (b.from && b.from.includes(":") ? b.from.split(":").pop() : "");
  const re = Number.isFinite(Number(b.re)) && Number(b.re) > 0 ? Number(b.re) : 0;
  const key = captureKey(b.key || text.split(/\r?\n/, 1)[0]);
  const rawProject = String(b.project || fromProj || "").slice(0, 80);
  const project = key ? ctx.canon(rawProject) : rawProject;
  let person;
  if (kind === "ask" && String(b.to).startsWith("person:")) {
    try { person = resolvePerson(ctx, b.to, project); }
    catch (error) { return reply(400, { error: error.message }); }
    if (!state.tasks.some(task => task.id === askCard(text) && task.project === project)) {
      return reply(400, { error: "Person questions require a card in this project" });
    }
  }
  if (kind === "ask" && b.to === "recorder") {
    const peer = state.peers[b.from];
    if (peer?.kind !== "orch" || peer.project !== project) return reply(403, { error: "Only the project orchestrator can ask the recorder" });
    const card = askCard(text);
    if (!state.tasks.some(t => t.id === card && t.project === project && t.source === "capture")) {
      return reply(400, { error: "Recorder questions require a Capture card" });
    }
  }
  if (auth?.checkOrchestrator && re && state.tasks.some(t => t.project === project && t.captureBumps?.[re] &&
      t.captureThread?.some(answer => answer.re === re))) return reply(409, { error: "bump already answered" });
  const priorCapture = findCapture(state, project, "message", key, now());
  if (priorCapture) return reply(200, { ok: true, id: priorCapture.id, deduped: true });
  auth?.checkOrchestrator?.();
  const named = replyTo(ctx, auth, { re, kind, from: b.from, to: b.to });
  const answers = named?.does === "answer";
  const again = answers && repeatedAnswer(named.row, { from: b.from, text });
  if (again) return { ...again, lasting };
  const to = answers ? named.row.asker : b.to || "all";
  const msg = { id: nextMessageId(state), ts: now(), from: b.from || "anon", to: person ? `person:${person.id}` : to,
    text: text + lateNote(b.writtenAt, now()), project };
  // Left on, `re` would read as an answer to every client and to the card.
  if (re && !["nothing", "add"].includes(named?.does)) msg.re = re;
  if (kind) msg.kind = kind;
  if (choices.data) msg.options = choices.data;
  if (b.wake === false) msg.wake = false;
  stampContractDelivery(msg, state.messages);
  const peer = state.peers[msg.from];
  if (msg.to === "all" && msg.kind === "status" && peer?.status === "crew member booting" && /^[A-Za-z0-9_.-]+ reporting — ready for a contract\b/.test(msg.text.trim())) {
    peer.status = "idle";
    peer.phase = "idle";
    peer.phaseSince = msg.ts;
  }
  rememberCapture(state, project, "message", key, msg.id, now());
  rememberRequest(state, msg.from, request, msg.id, now());
  state.messages.push(msg); trimMessages(state);
  markDirty(); pushToStreams(msg);
  const refs = [...new Set((msg.text.match(/#(\d{1,7})(?![0-9])/g) || []).map(s => Number(s.slice(1))))].slice(0, 8);
  const row = { msgId: msg.id, toSession: msg.to, text: msg.text.slice(0, 2000), refs, ...(kind && { kind }), ...(msg.wake === false && { wake: false }), ...(msg.text.length > 2000 && { cut: true }) };
  // What a receipt answers, so a seat can read back what it finished, also for a sender whose ledger it may not see.
  if (kind === "receipt" && re) Object.assign(row, { re, done: b.done === true, covers: (Array.isArray(b.covers) ? b.covers : []).map(Number).filter(Number.isInteger).slice(0, 50) });
  appendEvent("message", msg.project, msg.from, row);
  if (kind === "ask") openQuestionRequest(state, msg, { card: refs[0] ?? null });
  applyAsk(ctx, msg, refs, msg.re, recorder, !!auth?.checkOrchestrator);
  if (named?.does === "add") addToQuestion(ctx, named.row, msg);
  if (msg.re && named?.row) {
    const dismissed = b.wake === false && text === DISMISSED_TEXT;
    endQuestion(ctx, named.row, { state: answers ? dismissed ? "dismissed" : settleAs : "withdrawn",
      text, message: msg.id, from: msg.from, by: recorder?.by });
  }
  ctx.duty?.wakeForAnswer?.(msg);
  if (auth?.identity?.kind === "human" && !auth.warning && msg.project) {
    ctx.live?.settleFromChat?.(msg.project, text, { by: msg.from, at: msg.ts, requestId: request });
  }
  const result = { ok: true, id: msg.id };
  if (answers && b.to !== msg.to) result.to = msg.to;
  if (msg.to !== "all" && msg.wake !== false && (msg.kind === "contract" || hasContractText(msg.text))) {
    const target = state.peers[msg.to];
    if (!target?.lastSeen || target.lastSeen <= msg.ts - ctx.ONLINE_MS || ctx.healthOf?.(target.status) === "down") {
      result.seatDown = true;
    } else if (target.machine && target.adapterVersion && target.kind === "agent") result.runnerMachine = target.machine;
  }
  if (person) result.request = recordPersonQuestion(ctx, msg, person);
  if (msg.kind === "delivery") result.delivery = true;
  return reply(200, result);
}

function applyAsk(ctx, msg, refs, re, recorder, holder) {
  const { kind, text } = msg;
  const { state, copyTask, now, appendTaskLog, appendCardEvent, markDirty } = ctx;
  // A bump is a status inquiry. Neither side of it moves the card or resolves a seat's ask.
  if (recorder?.ask) {
    const task = copyTask(state.tasks.find(t => t.id === recorder.card));
    task.captureThread = [...recorder.thread, { id: msg.id, from: "recorder", by: recorder.by,
      kind: "question", text: recorder.text, at: new Date(msg.ts).toISOString() }];
    (task.captureReplyKeys ||= {})[recorder.key] = msg.id;
    (task.captureBumps ||= {})[msg.id] = { from: msg.from, to: msg.to };
    appendTaskLog(task, msg.from, `Capture bump from ${recorder.by}: ${recorder.text}`);
    task.updated = now();
    markDirty();
    return;
  }
  if (re && kind !== "ask" && kind !== "receipt" && kind !== "status") {
    const card = state.tasks.find(t => t.project === msg.project && t.captureBumps?.[re]);
    if (card) {
      const bump = card.captureBumps[re];
      if ((!holder && msg.from !== bump.to) || msg.to !== bump.from) return;
      const task = copyTask(card);
      task.captureThread.push({ id: msg.id, from: "agent", by: msg.from, kind: "answer",
        text, at: new Date(msg.ts).toISOString(), re });
      task.updated = now();
      markDirty();
      return;
    }
  }
  const askCardMove = (cardId, to, noteText) => {
    const found = cardId && state.tasks.find(x => x.id === cardId && x.project === msg.project);
    if (!found) return;
    const moving = found.status !== to && (to !== "doing" || found.status === "blocked");
    if (!moving && found.source !== "capture" && found.kind !== "request") return;
    const t = copyTask(found);
    if (t.source === "capture" || t.kind === "request") {
      if (ctx.leases?.policies.has(t.project) && kind === "ask" && msg.from === t.assignee && msg.to !== "recorder") {
        t.crewQuestion = { id: msg.id, text, to: msg.from };
      }
      if (holder && t.crewQuestion && t.crewQuestion.id === re && t.crewQuestion.to === msg.to) delete t.crewQuestion;
      if (recorder && recorder.card === t.id) {
        // The send itself can trim an older question off the bus. Use the thread we validated.
        t.captureThread = [...recorder.thread, { id: msg.id, from: recorder.author, by: recorder.by, kind: "answer",
          text: recorder.text, at: new Date(msg.ts).toISOString(), re }];
        (t.captureReplyKeys ||= {})[recorder.key] = msg.id;
      } else {
        t.captureThread = captureThread(t, state.messages);
      }
      if (t.kind === "request") {
        t.open_question = openQuestion(t.captureThread)?.id ?? null;
        to = t.open_question ? "todo" : "done";
        if (to === "done") t.doneAt = now();
      }
      if (!moving && t.kind !== "request") {
        appendTaskLog(t, msg.from, noteText);
        t.updated = now();
        markDirty();
        return;
      }
    }
    const from = t.status;
    (t.history ||= []).push({ from, to, by: msg.from, ts: kind === "ask" ? msg.ts : now() });
    if (t.history.length > 40) t.history.splice(0, 10);
    t.status = to; t.updated = now();
    leaveTesting(t, { state, now, by: msg.from });
    appendTaskLog(t, msg.from, noteText); appendCardEvent("moved", t, msg.from, from, to); markDirty();
  };
  if (kind === "ask") askCardMove(refs[0] || 0, "blocked", msg.text);
  else if (re) {
    const opened = state.messages.find(m => m.id === re && m.kind === "ask");
    // A recorder question can outlive the rolling bus window.
    const card = recorder?.card ?? (opened ? askCard(opened.text) : requestFor(state, "question", re)?.card ?? state.tasks.find(t =>
      t.project === msg.project && t.captureThread?.some(row => row.id === re && row.to === "recorder"))?.id);
    if (card) {
      askCardMove(card, "doing", `answered: ${text}`);
      const request = state.tasks.find(task => task.id === card && task.kind === "request");
      if (request?.requestCard) askCardMove(request.requestCard, "doing", `answered: ${text}`);
    }
  }
}

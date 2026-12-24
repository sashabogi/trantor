import { captureMessageInput, sendMessage } from "./send-message.mjs";
import { captureThread, openQuestion } from "./capture-thread.mjs";
import { requestFor } from "./requests.mjs";
import { recordPersonQuestion, requestView, resolvePerson } from "./people.mjs";

export function redirectRequest(ctx, auth, b) {
  const { state, copyTask, appendTaskLog, appendCardEvent, now, markDirty } = ctx;
  const found = state.tasks.find(task => task.id === b.card && task.project === ctx.canon(b.project));
  if (!found || (found.kind !== "request" && found.source !== "capture")) {
    return { code: 404, payload: { error: "Request or Capture card not found" } };
  }
  let input;
  try { input = captureMessageInput(ctx, b, { allowEmptyText: true }); }
  catch (error) { return { code: 400, payload: { error: error.message } }; }
  const { key, by, text } = input;
  const prior = found.captureRedirectKeys?.[key];
  if (prior) {
    const request = state.tasks.find(task => task.id === prior.request);
    if (!request) return { code: 409, payload: { error: "Redirected request no longer exists" } };
    return { code: 200, payload: { ok: true, deduped: true, entry: prior.entry, request: requestView(request, state.messages) } };
  }
  let person;
  try { person = resolvePerson(ctx, `person:${b.to || ""}`, found.project, { idOnly: true }); }
  catch (error) { return { code: 400, payload: { error: error.message } }; }
  const thread = captureThread(found, state.messages);
  const question = openQuestion(thread);
  if (!question) return { code: 409, payload: { error: "No open question on this card" } };
  if (b.re !== undefined && b.re !== question.id) return { code: 409, payload: { error: "The open question changed. Refresh before redirecting." } };
  const forwarding = found.kind !== "request";
  const from = auth?.identity?.name || b.from;
  // No reply reference: a redirect must not settle the original held ask contract.
  const sent = sendMessage(ctx, auth, { project: found.project, from, to: question.by, kind: "status", wake: false,
    text: `${forwarding ? "Capture" : "Request"} #${found.id} passed to ${person.name}. Still waiting for their answer. ${text}` });
  if (sent.code !== 200) return sent;
  const task = copyTask(found);
  const at = now();
  const entry = { id: sent.payload.id, from: forwarding ? "recorder" : "operator", by, kind: "redirect",
    to: { id: person.id, name: person.name }, text, at: new Date(at).toISOString() };
  let request = task;
  if (forwarding) {
    const id = recordPersonQuestion(ctx, { id: question.id, from: question.by, project: task.project,
      text: `❓ ask on #${task.id}: ${question.text}`, ts: at }, person);
    request = state.tasks.find(row => row.id === id);
    request.title = `Capture #${task.id}: ${question.text}`.slice(0, 200);
    request.captureThread[0].at = question.at;
    entry.re = question.id;
    entry.request = request.id;
    entry.text = `passed to ${person.name}: ${text}`;
  } else {
    task.to = entry.to;
    const waiting = requestFor(state, "question", question.id);
    if (waiting) waiting.to = `person:${person.id}`;
    task.assignee = `person:${person.id}`;
  }
  task.captureThread = [...thread, entry];
  task.open_question = openQuestion(task.captureThread)?.id ?? null;
  (task.captureRedirectKeys ||= {})[key] = { request: request.id, entry };
  task.updated = at;
  appendTaskLog(task, from, `Question passed to ${person.name}${forwarding ? ` on request #${request.id}` : ""}: ${text}`);
  appendCardEvent("updated", task, from, null, null);
  markDirty();
  return { code: 200, payload: { ok: true, entry, request: requestView(request, state.messages) } };
}

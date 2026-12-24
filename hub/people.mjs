import { z } from "zod";
import { askCard, captureThread, openQuestion } from "./capture-thread.mjs";
import { fileCard } from "./routes/cards.mjs";
import { openQuestionRequest } from "./requests.mjs";

const personSchema = z.object({ id: z.string().trim().min(1), name: z.string().trim().min(1),
  roles: z.array(z.string()), about: z.string(), projects: z.array(z.string()),
  identities: z.array(z.string().trim().min(1)).max(20).optional() });
const rosterSchema = z.union([z.array(personSchema), z.object({ people: z.array(personSchema) })]);

export function validateRoster(input) {
  const parsed = rosterSchema.parse(input);
  const people = Array.isArray(parsed) ? parsed : parsed.people;
  const ids = new Set();
  for (const person of people) {
    if (ids.has(person.id)) throw new Error(`Duplicate person id: ${person.id}`);
    ids.add(person.id);
  }
  return people;
}

export function resolvePerson(ctx, target, project, { idOnly = false } = {}) {
  const value = target.slice("person:".length).trim();
  const people = ctx.state.capturePeople || [];
  const exact = people.find(person => person.id === value);
  const matches = exact ? [exact] : idOnly ? [] : people.filter(person => person.name.toLowerCase() === value.toLowerCase());
  if (!matches.length) throw new Error(`Unknown person: ${value}`);
  if (matches.length !== 1) throw new Error(`Ambiguous person: ${value}; use a person id`);
  const person = matches[0];
  if (person.projects.length && !person.projects.some(name => ctx.canon(name) === ctx.canon(project))) {
    throw new Error(`Person ${person.name} (${person.id}) is outside project ${project}`);
  }
  return person;
}

export function recordPersonQuestion(ctx, msg, person) {
  const parent = ctx.state.tasks.find(task => task.id === askCard(msg.text) && task.project === msg.project);
  const task = parent.kind === "request" ? ctx.copyTask(parent) : fileCard(ctx,
    { title: msg.text.replace(/^❓\s*ask on #\d+:\s*/, ""), by: msg.from, assignee: `person:${person.id}` },
    { project: msg.project, status: "todo", ts: msg.ts });
  task.kind = "request";
  task.to = { id: person.id, name: person.name };
  task.assignee = `person:${person.id}`;
  if (task.id !== parent.id) task.requestCard = parent.id;
  task.captureThread = [...(task.captureThread || []), { id: msg.id, from: "agent", by: msg.from,
    kind: "question", text: msg.text.replace(/^❓\s*ask on #\d+:\s*/, ""), at: new Date(msg.ts).toISOString() }];
  task.open_question = msg.id;
  task.status = "todo";
  delete task.doneAt;
  task.updated = msg.ts;
  openQuestionRequest(ctx.state, { ...msg, to: `person:${person.id}` }, { card: parent.id, request: task.id });
  ctx.markDirty();
  return task.id;
}

export function requestView(task, messages) {
  const thread = captureThread(task, messages);
  return { id: task.id, kind: "request", project: task.project, title: task.title, assignee: task.assignee,
    to: task.to, card: task.requestCard ?? null, status: task.status, thread,
    open_question: openQuestion(thread)?.id ?? null, done_at: task.doneAt ? new Date(task.doneAt).toISOString() : null };
}

export async function routePeople({ req, res, P, q, auth, ctx }) {
  if (P !== "/people" && P !== "/requests") return false;
  const { state, json, body, markDirty, canRead, now } = ctx;
  if (P === "/people" && req.method === "POST") {
    let people;
    try { people = validateRoster(await body(req)); }
    catch (error) { return json(res, 400, { error: error.message }); }
    state.capturePeople = people;
    markDirty();
    return json(res, 200, { people });
  }
  if (P === "/people" && req.method === "GET") return json(res, 200, { people: state.capturePeople || [] });
  if (P === "/requests" && req.method === "GET") {
    const card = q.card === undefined ? null : Number(q.card);
    if (card !== null && (!Number.isInteger(card) || card < 1)) return json(res, 400, { error: "Invalid request card" });
    const requests = state.tasks.filter(task => task.kind === "request" && canRead(auth, task.project) &&
      (card === null ? task.status !== "done" || task.doneAt >= now() - 7 * 86400000 : task.id === card));
    return json(res, 200, { requests: requests.map(task => requestView(task, state.messages)) });
  }
  return false;
}

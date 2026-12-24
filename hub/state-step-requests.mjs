// State step 6: everything that waited on a person when the state was saved gets its stored request. Frozen with
// the step: these are the shapes and the rules of the hubs before it, so nothing here is shared with the running
// hub. After a time under older code the step runs again: a known request keeps its row and is only closed from
// the record it stands for.
const CLOSED = new Set(["done", "failed", "stale", "cancelled"]);
const DAY_MS = 24 * 60 * 60 * 1000;
const DISMISSED = "Dismissed without an answer here.";

const isQuestion = message => message.kind === "ask" && (message.to === "owner" || /^person:.+/.test(message.to));
const refsOf = message => message.refs?.length ? message.refs : [...new Set(
  (String(message.text).match(/#(\d{1,7})(?![0-9])/g) ?? []).map(ref => Number(ref.slice(1))))];
const repliesTo = (message, messages) => messages.filter(row => row.re === message.id && row.to === message.from &&
  !["receipt", "status", "ask"].includes(row.kind));
const movedSince = (card, message) => card.history?.some(move => move.ts > message.ts && move.from !== move.to &&
  move.by !== message.from && move.by !== "reaper") ?? false;

function judge(message, questions, cards, now) {
  const refs = refsOf(message);
  const cited = cards.filter(row => refs.includes(row.id) && row.project === message.project);
  const allKnown = refs.length > 0 && cited.length === refs.length;
  const ids = cited.map(card => `#${card.id}`).join(", ");
  if (allKnown && cited.every(card => CLOSED.has(card.status))) {
    return { state: "withdrawn", text: `${ids} ${cited.length > 1 ? "are" : "is"} ${cited[0].status}` };
  }
  const answerable = cited.filter(card => !CLOSED.has(card.status) && !movedSince(card, message));
  if (allKnown && !answerable.length) return { state: "withdrawn", text: `${ids} moved since this question` };
  const newer = questions.some(row => row.from === message.from && row.to === message.to &&
    row.project === message.project && row.id > message.id && refsOf(row)[0] === refs[0]);
  if (newer) return { state: "withdrawn", text: `${message.from} asked again since` };
  if (!answerable.length && now - message.ts >= DAY_MS) return { state: "expired", text: "No answerable subject after 24 hours" };
  return null;
}

function book(state) {
  const rows = [...(state.requests || [])];
  let seq = Math.max(Number(state.requestSeq) || 0, 0, ...rows.map(row => row.id));
  const find = (type, ref) => rows.findLast(row => row.type === type && row.ref === ref);
  return {
    rows, find, last: () => seq,
    open(type, ref, { project, card = null, asker, to = "owner", input = {}, options = null, at }) {
      const row = { id: ++seq, type, ref, project: project || "", card, asker: asker || "", to, input, options,
        state: "open", outcome: null, by: "", at: null, askedAt: at };
      rows.push(row);
      return row;
    },
    end(row, state_, { outcome = null, by = "", at }) {
      if (row.state === "open") Object.assign(row, { state: state_, outcome, by, at });
    },
  };
}

// A question put to a named person also has a request card, which outlives the message.
function questionsOf(state) {
  const cards = new Map();
  const questions = state.messages.filter(isQuestion).map(message => ({ ...message }));
  const known = new Map(questions.map(message => [message.id, message]));
  for (const task of state.tasks) {
    if (task.kind !== "request") continue;
    const thread = task.captureThread || [];
    const answered = new Set(thread.filter(row => row.kind === "answer").map(row => row.re));
    for (const row of thread) {
      if (row.kind !== "question" || row.from !== "agent") continue;
      cards.set(row.id, { task, closed: answered.has(row.id) || task.status === "done" });
      if (known.has(row.id) || cards.get(row.id).closed || !task.to?.id) continue;
      questions.push({ id: row.id, ts: Date.parse(row.at), from: row.by, to: `person:${task.to.id}`, project: task.project,
        kind: "ask", text: row.text, refs: [task.requestCard ?? task.id] });
    }
  }
  return { questions, cards };
}

// A request card whose last question ended here ends with it, or Capture lists it as waiting for good.
function closeCards(state, requests, ended, now) {
  for (const task of ended) {
    const rows = requests.rows.filter(row => row.type === "question" && row.input.request === task.id);
    if (task.status === "done" || rows.some(row => row.state === "open")) continue;
    const answered = new Set(task.captureThread.filter(entry => entry.kind === "answer").map(entry => entry.re));
    for (const { ref, by, outcome } of rows.filter(row => !answered.has(row.ref))) {
      const id = outcome?.message ?? (state.seq = Number(state.seq || 0) + 1);
      task.captureThread.push({ id, from: "operator", by, kind: "answer", text: outcome?.text || "", re: ref, at: new Date(now).toISOString() });
    }
    (task.history ||= []).push({ from: task.status, to: "done", by: "hub", ts: now });
    Object.assign(task, { status: "done", doneAt: now, updated: now, open_question: null });
  }
}

/// Returns the request cards on which a question ended.
function convertQuestions(state, requests, now) {
  const ended = new Set();
  const agents = new Set(Object.values(state.identities || {}).filter(row => row.kind !== "human").map(row => row.name));
  const { questions, cards } = questionsOf(state);
  for (const message of questions) {
    const known = requests.find("question", message.id);
    if (known && known.state !== "open") continue;
    const { task, closed } = cards.get(message.id) || {};
    const input = { text: message.text };
    if (task) input.request = task.id;
    const row = known ?? requests.open("question", message.id, { project: message.project, asker: message.from, at: message.ts,
      card: refsOf(message)[0] ?? null, to: task?.to?.id ? `person:${task.to.id}` : message.to, input, options: message.options ?? null });
    const replies = repliesTo(message, state.messages);
    const person = replies.find(reply => reply.from !== message.from && !agents.has(reply.from));
    const own = replies.find(reply => reply.from === message.from);
    const end = (how, { from, ts, id, text }) => requests.end(row, how, { outcome: { text, message: id, from }, by: from, at: ts });
    if (person) end(person.wake === false && person.text.startsWith(DISMISSED) ? "dismissed" : "answered", person);
    else if (own) end("withdrawn", own);
    else if (closed) requests.end(row, "withdrawn", { outcome: { text: "The request was closed" }, at: now });
    else if (!known) {
      // Older hubs took any reply for the answer. Nobody waits on it now, but the person has not answered.
      const old = replies.length ? { state: "withdrawn", text: `${replies[0].from} replied` } : judge(message, questions, state.tasks, now);
      if (old) requests.end(row, old.state, { outcome: { text: old.text }, at: now });
    }
    if (task && row.state !== "open") ended.add(task);
  }
  return ended;
}

function convertTries(state, requests, now) {
  const open = (card, ref, input, asker, at) => requests.open("try", ref, { project: card.project, card: card.id, asker, input, at });
  for (const card of state.tasks) {
    const last = card.tryAnswer;
    if (last) {
      requests.end(requests.find("try", last.id) ?? open(card, last.id, {}, last.told, last.at), "answered",
        { outcome: { ok: last.ok, text: last.text, told: last.told, message: last.message }, by: last.by, at: last.at });
    }
    if (card.tryIt && card.status === "testing" && !requests.find("try", card.tryIt.id)) {
      const { id, by, at, ...input } = card.tryIt;
      open(card, id, input, by, at);
    }
  }
  for (const row of requests.rows) {
    if (row.type !== "try" || state.tasks.find(card => card.id === row.card)?.tryIt?.id === row.ref) continue;
    requests.end(row, "withdrawn", { outcome: { text: "no longer waiting to be tried" }, at: now });
  }
}

function convertProposals(state, requests) {
  const ends = { approved: "answered", revoked: "answered", denied: "declined", withdrawn: "withdrawn" };
  for (const { id, project, session, scope, condition, exclusions, key, status, note, ts, decidedBy, decidedTs } of state.proposals || []) {
    const row = requests.find("proposal", id);
    if (status !== "pending") {
      if (row) requests.end(row, ends[status] || "withdrawn", { outcome: { text: note || "" }, by: decidedBy, at: decidedTs });
    } else if (row?.state !== "open") {
      requests.open("proposal", id, { project, asker: session, input: { scope, condition, exclusions, key }, at: ts });
    }
  }
}

function convertTicketsAndHolds(state, requests, now) {
  const holds = (state.overseerState?.holds || []).map(([, hold]) => hold);
  for (const card of state.tasks) {
    if (card.needsApproval !== true || requests.find("approval", card.id)) continue;
    requests.open("approval", card.id, { project: card.project, card: card.id, asker: card.by, input: { text: card.title }, at: card.ts });
  }
  for (const { id, project, session, other, file, status, ts } of holds) {
    if (status === "pending" && !requests.find("hold", id)) requests.open("hold", id, { project, asker: session, input: { file, session, other }, at: ts });
  }
  for (const row of requests.rows) {
    if (row.type === "approval") {
      const card = state.tasks.find(task => task.id === row.ref);
      if (card?.approvedBy) requests.end(row, "answered", { by: card.approvedBy, at: card.approvedAt });
      else if (!card) requests.end(row, "withdrawn", { outcome: { text: `#${row.ref} was deleted` }, at: now });
    } else if (row.type === "hold") {
      const hold = holds.find(item => item.id === row.ref);
      if (!hold) requests.end(row, "expired", { at: now });
      else if (hold.status !== "pending") requests.end(row, hold.status === "go" ? "answered" : "declined", { by: hold.decidedBy, at: hold.decidedTs });
    }
  }
}

export function storeRequests(state) {
  const now = Date.now();
  const from = { ...state, messages: state.messages || [], tasks: (state.tasks || []).filter(Boolean) };
  const requests = book(state);
  closeCards(state, requests, convertQuestions(from, requests, now), now);
  convertTries(from, requests, now);
  convertProposals(from, requests);
  convertTicketsAndHolds(from, requests, now);
  if (requests.rows.length) Object.assign(state, { requests: requests.rows, requestSeq: requests.last() });
}

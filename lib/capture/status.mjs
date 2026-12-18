import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { asRecord } from "../decode.mjs";

function lastNote(log) {
  const entry = Array.isArray(log) ? log[log.length - 1] : null;
  const text = String(entry?.text ?? "");
  // Questions and answers have their own filtered thread. Raw bus notes can include private crew text.
  if (text.startsWith("capture:") || text.startsWith("❓ ask on #") || text.startsWith("answered: ")) return "";
  const line = text.split(/\r?\n/).find(part => part.trim()) ?? "";
  return line.trim().slice(0, 240);
}

// workedBy is the signed seat that moved the card; assignee is only the filing intent.
export function cardRow(task) {
  const done = task.status === "done";
  const completed = done && (task.doneAt ?? task.history?.findLast(move => move.to === "done")?.ts);
  const move = task.status === "stale" && task.history?.at(-1);
  const prior = move?.to === "stale" && move.from;
  const waiting = done ? null : task.needsApproval ? "approval" : task.assignee ? "seat" : "nobody";
  const row = { waiting_on: waiting, waiting_since: null, waiting_request: null, checked: done ? task.checked ?? null : null, id: task.id, status: prior || task.status, drill: task.drill || null,
    needs_approval: task.needsApproval === true, approved_by: task.approvedBy ?? null,
    approved_at: task.approvedAt ? new Date(task.approvedAt).toISOString() : null,
    done_at: completed ? new Date(completed).toISOString() : null,
    live: done && task.live?.at ? new Date(task.live.at).toISOString() : null,
    assignee: task.workedBy || task.assignee || null, updated: task.updated || 0, note: lastNote(task.log) };
  if (prior) row.stalled = true;
  return row;
}

function readStatusReceipt(bundle) {
  const path = join(bundle, "handoff.json");
  if (!existsSync(path)) throw new Error(`No handoff.json receipt in ${bundle}`);
  const receipt = asRecord(JSON.parse(readFileSync(path, "utf8")));
  if (!asRecord(receipt?.tickets) || Array.isArray(receipt.tickets)) throw new Error(`Invalid handoff.json receipt in ${bundle}`);
  return receipt;
}

async function hubStatus(request, project, cards, message) {
  const query = `project=${encodeURIComponent(project)}`;
  if (!cards.length && message === null) return { cards: [], message: null };
  const one = await request(`/capture/status?${query}&cards=${cards.join(",")}${message === null ? "" : `&message=${message}`}`);
  if (one.status !== 404) {
    // Older status endpoints omit history. Fetch only the stale cards to recover their prior lanes.
    const stale = one.body.cards.filter(card => card.status === "stale");
    if (stale.length) {
      const ids = stale.map(card => card.id).join(",");
      const { body } = await request(`/tasks?${query}&fields=slim&card=${ids}`);
      for (const card of stale) {
        const task = body.tasks.find(row => row.id === card.id);
        if (task) Object.assign(card, cardRow(task));
      }
    }
    return one.body;
  }
  // Hubs older than the /capture/status route: the same facts from three existing reads.
  const tasks = cards.length ? (await request(`/tasks?${query}&fields=slim&card=${cards.join(",")}`)).body.tasks : [];
  const found = tasks.filter(task => cards.includes(task.id)).map(cardRow);
  if (message === null) return { cards: found, message: null };
  const peers = (await request(`/peers?${query}`)).body.peers ?? [];
  let read = false;
  // Without the message row, the project orchestrator is the only recipient a hand-off has.
  for (const peer of peers.filter(entry => entry.project === project && entry.kind === "orch")) {
    const mark = await request(`/peer?session=${encodeURIComponent(peer.session)}`);
    if (mark.status === 200 && Number(mark.body.deliveredUpTo || 0) >= message) read = true;
  }
  return { cards: found, message: { id: message, read } };
}

function cardStatus(id, card, hub, read) {
  const task = hub.cards.find(entry => entry.id === card);
  const conversation = { waiting_on: task?.waiting_on ?? (task?.status === "done" ? null : "nobody"),
    waiting_since: task?.waiting_since ?? null, waiting_request: task?.waiting_request ?? null, needs_approval: task?.needs_approval ?? false, approved_by: task?.approved_by ?? null,
    approved_at: task?.approved_at ?? null, checked: task?.checked ?? null, live: task?.live ?? null, drill: task?.drill ?? null, done_at: task?.done_at ?? null,
    thread: task?.thread ?? [], open_question: task?.open_question ?? null };
  if (!task) return { id, card, ...conversation, status: null, assignee: null, seen: false, updated_at: null, note: card === null ? "not filed yet" : "card not found on the hub" };
  if (task.stalled) conversation.stalled = true;
  return { id, card, ...conversation, status: task.status, assignee: task.assignee || null, seen: read || task.status !== "todo",
    updated_at: task.updated ? new Date(task.updated).toISOString() : null, note: task.note || "" };
}

// A receipt bound to the hub intake (#16685). The hub knows whether the owner has filed a ticket
// since; when it cannot be asked, the receipt's last word stands and the note says so.
async function intakeStatus(request, entries) {
  let rows = null;
  let unread = "";
  try {
    const read = await request("/intake?all=1");
    if (read.status === 200 && Array.isArray(read.body.tickets)) rows = read.body.tickets;
    else unread = "hub has no intake";
  } catch (error) { unread = `hub intake not read: ${error.message}`; }
  const tickets = entries.map(([id, ticket]) => {
    const intake_id = Number.isInteger(ticket?.intake) ? ticket.intake : null;
    if (ticket?.state === "pending") return { id, intake_id, status: null, note: "not submitted yet" };
    const row = rows?.find(entry => entry.id === id);
    if (row?.state === "filed") return { id, intake_id: row.intake_id, status: "filed", project: row.project, card: row.card };
    if (row) return { id, intake_id: row.intake_id, status: "intake" };
    const known = Number.isInteger(ticket?.card) ? { id, intake_id, status: "filed", project: null, card: ticket.card } : { id, intake_id, status: "intake" };
    return { ...known, note: rows ? "not in the hub intake" : unread };
  });

  for (const ticket of tickets) {
    ticket.waiting_on = ticket.status === "intake" ? "operator" : "nobody";
    const row = rows?.find(entry => entry.id === ticket.id);
    ticket.waiting_since = row?.ts ? new Date(row.ts).toISOString() : null;
    ticket.waiting_request = null;
    ticket.needs_approval = false;
    ticket.approved_by = null;
    ticket.approved_at = null;
    ticket.checked = null;
    ticket.live = null;
    ticket.drill = null;
    ticket.done_at = null;
    ticket.thread = [];
    ticket.open_question = null;
  }
  const projects = new Set(tickets.map(ticket => ticket.project));
  for (const project of projects) {
    if (!project) continue;
    const filed = tickets.filter(ticket => ticket.project === project);
    const hub = await hubStatus(request, project, filed.map(ticket => ticket.card), null);
    for (const ticket of filed) {
      Object.assign(ticket, cardStatus(ticket.id, ticket.card, hub, false));
    }
  }
  return { project: projects.size === 1 ? tickets[0].project ?? null : null, tickets };
}

// Read-only: never locks or writes the bundle.
export async function captureStatus({ bundle, request }) {
  const receipt = readStatusReceipt(bundle);
  const entries = Object.entries(receipt.tickets);
  if (receipt.project === null || receipt.project === undefined) return intakeStatus(request, entries);
  const cards = entries.map(([, ticket]) => ticket?.card).filter(Number.isInteger);
  const message = Number.isInteger(receipt.message?.id) ? receipt.message.id : null;
  const hub = await hubStatus(request, receipt.project, cards, message);
  const read = hub.message?.read === true;
  const tickets = entries.map(([id, ticket]) => {
    const card = Number.isInteger(ticket?.card) ? ticket.card : null;
    return cardStatus(id, card, hub, read);
  });
  return { project: receipt.project, tickets, message: { id: message, read } };
}

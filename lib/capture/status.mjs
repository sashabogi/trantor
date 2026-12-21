import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { asRecord } from "../decode.mjs";

function noteFields(note, text = note) {
  const marks = [];
  const hollow = /^HOLLOW: (.+?) — /.exec(text);
  if (hollow) {
    marks.push({ kind: "hollow", text: hollow[1] });
    text = text.slice(hollow[0].length);
  }
  const deploy = /(?:^|\r?\n)(deploy-failed|deploy-pending|deploy): ([^\r\n]*)(?:\r?\n)?$/.exec(text);
  if (deploy) {
    marks.push({ kind: deploy[1], text: deploy[2] });
    text = text.slice(0, deploy.index);
  }
  const blast = /(?:^|\r?\n)blast: ([^\r\n]*)(?:\r?\n)?$/.exec(text);
  if (blast) {
    marks.push({ kind: "blast", text: blast[1] });
    text = text.slice(0, blast.index);
  }
  return { note, note_plain: preview(text), marks };
}

function preview(text) {
  const line = text.split(/\r?\n/).find(part => part.trim()) ?? "";
  return line.trim().slice(0, 240);
}

function lastNote(log) {
  const entry = Array.isArray(log) ? log[log.length - 1] : null;
  const text = String(entry?.text ?? "");
  // Questions and answers have their own filtered thread. Raw bus notes can include private crew text.
  if (text.startsWith("capture:") || text.startsWith("❓ ask on #") || text.startsWith("answered: ")) return noteFields("");
  return noteFields(preview(text), text);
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
    assignee: task.workedBy || task.assignee || null, updated: task.updated || 0, ...lastNote(task.log) };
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
  if (cards.length > 200) {
    const hub = await hubStatus(request, project, cards.slice(0, 200), message);
    for (let i = 200; i < cards.length; i += 200) {
      const chunk = await hubStatus(request, project, cards.slice(i, i + 200), null);
      hub.cards.push(...chunk.cards);
    }
    return hub;
  }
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
  const board = cards.length ? await request(`/tasks?${query}&fields=slim&card=${cards.join(",")}`) : null;
  if (board?.status === 404) return { cards: [], message: null };
  const tasks = board ? board.body.tasks : [];
  const found = tasks.filter(task => cards.includes(task.id)).map(cardRow);
  if (message === null) return { cards: found, message: null };
  const peers = (await request(`/peers?${query}`)).body.peers ?? [];
  let read = false;
  // Without the message row, the project orchestrator is the only recipient a hand-off has.
  for (const peer of peers.filter(entry => entry.project === project && entry.kind === "orch")) {
    const mark = await request(`/peer?session=${encodeURIComponent(peer.session)}&${query}`);
    if (mark.status === 200 && Number(mark.body.deliveredUpTo || 0) >= message) read = true;
  }
  return { cards: found, message: { id: message, read } };
}

// Project deletion purges its events. An empty directory records the first poll
// atomically across CLI invocations without modifying the read-only bundle.
function firstMissing(project, id, card) {
  const key = createHash("sha256").update(JSON.stringify([project, id, card])).digest("hex");
  const path = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "trantor", "removed", key);
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return statSync(path).mtime.toISOString();
  } catch {
    // A read-only home must not prevent the rest of the session from loading.
    return new Date().toISOString();
  }
}

function cardStatus(id, card, hub, read, project) {
  const task = hub.cards.find(entry => entry.id === card);
  if (card !== null && (!task || task.status === "removed")) {
    return { id, status: "removed", card, removed_at: task?.removed_at ?? firstMissing(project, id, card) };
  }
  const conversation = { waiting_on: task?.waiting_on ?? (task?.status === "done" ? null : "nobody"),
    waiting_since: task?.waiting_since ?? null, waiting_request: task?.waiting_request ?? null, needs_approval: task?.needs_approval ?? false, approved_by: task?.approved_by ?? null,
    approved_at: task?.approved_at ?? null, checked: task?.checked ?? null, live: task?.live ?? null, drill: task?.drill ?? null, done_at: task?.done_at ?? null,
    thread: task?.thread ?? [], open_question: task?.open_question ?? null };
  if (!task) return { id, card, ...conversation, status: null, assignee: null, seen: false, updated_at: null, ...noteFields("not filed yet") };
  if (task.stalled) conversation.stalled = true;
  return { id, card, ...conversation, status: task.status, assignee: task.assignee || null, seen: read || task.status !== "todo",
    updated_at: task.updated ? new Date(task.updated).toISOString() : null, ...(task.note_plain == null ? noteFields(task.note || "") :
      { note: task.note, note_plain: task.note_plain, marks: task.marks }) };
}

// A receipt bound to the hub intake (#16685). The hub knows whether the owner has filed a ticket
// since; when it cannot be asked, the receipt's last word stands and the note says so.
async function intakeStatus(request, entries, readHub = hubStatus) {
  let rows = null;
  let unread = "";
  try {
    const read = await request("/intake?all=1");
    if (read.status === 200 && Array.isArray(read.body.tickets)) rows = read.body.tickets;
    else unread = "hub has no intake";
  } catch (error) { unread = `hub intake not read: ${error.message}`; }
  const tickets = entries.map(([id, ticket]) => {
    const intake_id = Number.isInteger(ticket?.intake) ? ticket.intake : null;
    if (ticket?.state === "pending") return { id, intake_id, status: null, ...noteFields("not submitted yet") };
    const row = rows?.find(entry => entry.id === id);
    if (row?.state === "filed") return { id, intake_id: row.intake_id, status: "filed", project: row.project, card: row.card };
    if (row) return { id, intake_id: row.intake_id, status: "intake" };
    const known = Number.isInteger(ticket?.card) ? { id, intake_id, status: "filed", project: null, card: ticket.card } : { id, intake_id, status: "intake" };
    return { ...known, ...noteFields(rows ? "not in the hub intake" : unread) };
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
    const hub = await readHub(request, project, filed.map(ticket => ticket.card), null);
    for (const ticket of filed) {
      const status = cardStatus(ticket.id, ticket.card, hub, false, project);
      if (status.status === "removed") tickets[tickets.indexOf(ticket)] = status;
      else Object.assign(ticket, status);
    }
  }
  return { project: projects.size === 1 ? tickets[0].project ?? null : null, tickets };
}

// Read-only: never locks or writes the bundle.
export async function captureStatus({ bundle, receipt = readStatusReceipt(bundle), request, readHub = hubStatus }) {
  const entries = Object.entries(receipt.tickets);
  if (receipt.project === null || receipt.project === undefined) return intakeStatus(request, entries, readHub);
  const cards = entries.map(([, ticket]) => ticket?.card).filter(Number.isInteger);
  const message = Number.isInteger(receipt.message?.id) ? receipt.message.id : null;
  const hub = await readHub(request, receipt.project, cards, message);
  const read = hub.message?.read === true;
  const tickets = entries.map(([id, ticket]) => {
    const card = Number.isInteger(ticket?.card) ? ticket.card : null;
    return cardStatus(id, card, hub, read, receipt.project);
  });
  return { project: receipt.project, tickets, message: { id: message, read } };
}

// Group simultaneous session reads by project; intake reads are shared for the entire call.
export async function captureStatuses({ bundles = [], request, sessions = bundles, receipts = bundles.map(readStatusReceipt) }) {
  const pending = new Map();
  let intake;
  const sharedRequest = path => path === "/intake?all=1" ? (intake ??= request(path)) : request(path);
  if (receipts.some(receipt => receipt.project == null)) {
    // Resolve intake first so newly filed tickets join the same project card read.
    await sharedRequest("/intake?all=1").catch(() => {});
  }
  const readHub = (_request, project, cards, message) => new Promise((resolve, reject) => {
    if (!pending.has(project)) {
      const group = [];
      pending.set(project, group);
      setImmediate(async () => {
        pending.delete(project);
        try {
          const ids = [...new Set(group.flatMap(row => row.cards))];
          const messages = [...new Set(group.map(row => row.message).filter(Number.isInteger))];
          const combined = { cards: [], messages: [] };
          // The endpoint accepts at most 200 cards per read.
          for (let offset = 0; offset < Math.max(ids.length, 1); offset += 200) {
            const chunk = ids.slice(offset, offset + 200);
            const path = `/capture/status?project=${encodeURIComponent(project)}&cards=${chunk.join(",")}&messages=${messages.join(",")}`;
            const response = await request(path);
            if (response.status === 404) {
              combined.cards.push(...(await hubStatus(request, project, chunk, null)).cards);
            } else {
              combined.cards.push(...response.body.cards);
              if (Array.isArray(response.body.messages)) combined.messages = response.body.messages;
            }
          }
          // Older hubs only understand one delivery mark at a time.
          for (const id of messages) {
            if (!combined.messages.some(row => row.id === id)) {
              combined.messages.push((await hubStatus(request, project, [], id)).message);
            }
          }
          const stale = combined.cards.filter(card => card.status === "stale");
          if (stale.length) {
            const { body } = await request(`/tasks?project=${encodeURIComponent(project)}&fields=slim&card=${stale.map(card => card.id).join(",")}`);
            for (const card of stale) {
              const task = body.tasks.find(row => row.id === card.id);
              if (task) Object.assign(card, cardRow(task));
            }
          }
          for (const row of group) row.resolve({ cards: combined.cards, message: combined.messages.find(mark => mark?.id === row.message) ?? null });
        } catch (error) { for (const row of group) row.reject(error); }
      });
    }
    pending.get(project).push({ cards, message, resolve, reject });
  });
  const results = await Promise.all(receipts.map(receipt => captureStatus({ receipt, request: sharedRequest, readHub })));
  return { sessions: results.map((status, i) => ({ session: sessions[i], ...status })) };
}

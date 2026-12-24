import { wakeApprovedCapture } from "../capture-handoff.mjs";
// Hub intake routes (#16685). Every one is hub-owner only (hub/auth.mjs HUB_OWNER_ENDPOINTS):
// an unassigned Capture ticket belongs to no project, so no project scope can admit it.
import { captureKey, findCapture } from "../capture-keys.mjs";
import { fileCard } from "./cards.mjs";
import { requestFor, settleRequest } from "../requests.mjs";
import { captureApproval } from "../capture-approval.mjs";
import { asRecord, asString } from "../../lib/decode.mjs";
import {
  INTAKE_PROMPT, INTAKE_TEXT_MAX, addIntakeTicket, intakeView, fromAgent, markFiled, recorder, rememberAnnouncement, selectWaiting, waitingForSession,
} from "../../lib/capture/intake-state.mjs";

function sessionOf(value) {
  const session = asRecord(value) ?? {};
  const id = asString(session.id) ?? "";
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(id) ? { id, title: (asString(session.title) ?? "").slice(0, 200) } : null;
}

// Events can cover several sessions. Share display names only, never account email.
function attribution(rows) {
  const names = new Set(rows.map(row => row.recorded_by?.name || row.by).filter(Boolean));
  const machines = new Set(rows.map(row => row.machine));
  return { recorders: [...names], machine: machines.size === 1 ? rows[0].machine : undefined };
}

// A project the hub has never heard of is a typo, not a destination: starting one is genesis's job.
function knownProject(state, project) {
  return !!state.projectMeta[project] || state.tasks.some(task => task.project === project) ||
    Object.values(state.peers).some(peer => peer.project === project);
}

// The owner's decision: the waiting tickets become ordinary Capture cards of one project.
function fileIntake(ctx, b, by) {
  const { state, canon, now, appendEvent, markDirty } = ctx;
  const project = canon(String(b.project || "").slice(0, 80));
  if (!project || !knownProject(state, project)) return { code: 404, error: `unknown project ${b.project || ""}; start it with: trantor intake start <name>` };
  const ids = Array.isArray(b.ids) ? b.ids.map(Number) : null;
  const { rows, missing } = selectWaiting(state.captureIntake, ids);
  if (missing.length) return { code: 409, error: `not waiting in the intake: ${missing.join(", ")}` };
  if (!rows.length) return { code: 409, error: "no tickets are waiting in the intake" };
  const bundles = asRecord(b.bundles) ?? {};
  const filed = new Map();
  const tickets = rows.map(row => {
    const key = captureKey(`capture:${row.ticket}`);
    const copied = asString(bundles[row.session.id]);
    const remote = /^https?:\/\//.test(copied ?? row.bundle);
    const where = copied ?? (remote ? row.bundle : `${row.bundle} (on ${row.machine})`);
    const drill = remote ? `Reproduce the steps using the Capture bundle: ${where}.` :
      `Reproduce the steps; screenshots, if on this Mac, are in ${where}.`;
    const bundleLabel = remote ? "Bundle (Trantor Tickets)" : "Bundle";
    const prior = findCapture(state, project, "card", key, now());
    const card = prior
      ? state.tasks.find(task => task.id === prior.id) ?? { id: prior.id }
      : fileCard(ctx, { project, by, title: row.title, source: "capture", recorded_by: row.recorded_by, hearsay: row.hearsay, machine: row.machine, drill, note: `capture:${row.ticket}\n${row.text}\n\n${bundleLabel}: ${where}\nDrill: ${drill}` },
        { project, status: "todo", ts: now(), capture: key, signer: row.by });
    filed.set(row.id, card.id);
    return { intake_id: row.id, id: row.ticket, card: card.id, state: "filed", needs_approval: card.needsApproval === true };
  });
  state.captureIntake = markFiled(state.captureIntake, filed, project, now());
  appendEvent("intake.filed", project, by, { ...attribution(rows), started: b.started === true, tickets: tickets.map(ticket => ({ intake_id: ticket.intake_id, card: ticket.card })) });
  markDirty();
  return { code: 200, ok: true, project, started: b.started === true, approval: captureApproval(state, project, ctx.leases), tickets };
}

// Approval releases the ticket: from here it is an ordinary card anyone may assign.
export function approveCapture(ctx, id, by, { wake = true } = {}) {
  const { state, copyTask, appendTaskLog, appendCardEvent, appendEvent, markDirty, now } = ctx;
  const found = state.tasks.find(task => task.id === id);
  if (!found) return { code: 404, error: `no such card #${id}` };
  const answer = { code: 200, ok: true, card: found.id, project: found.project, approved: true };
  if (found.approvedBy) return { ...answer, by: found.approvedBy, already: true };
  if (found.needsApproval !== true) return { code: 409, ok: false, error: `card #${id} is not waiting for approval` };
  const card = copyTask(found);
  delete card.needsApproval;
  card.approvedBy = by; card.approvedAt = now(); card.updated = now();
  settleRequest(requestFor(state, "approval", card.id), { state: "answered", by, at: card.approvedAt });
  appendTaskLog(card, by, "Capture ticket approved; it can be assigned now", now());
  appendCardEvent("updated", card, by, null, null, { approved: true });
  appendEvent("capture.approved", card.project, by, { ...attribution([card]), taskId: card.id, title: card.title });
  markDirty();
  if (wake) wakeApprovedCapture(ctx, card.project, [card.id]);
  return { ...answer, by };
}

export async function routeIntake({ req, res, q, P, auth, ctx }) {
  if (P !== "/intake" && P !== "/intake/announce" && P !== "/intake/file" && P !== "/capture/approve") return false;
  const { state, body, json, markDirty, appendEvent, now, stripNulText } = ctx;

  if (req.method === "GET" && P === "/intake") {
    const rows = state.captureIntake.tickets.filter(row => q.all === "1" || row.state === "intake");
    return json(res, 200, { tickets: rows.map(intakeView) });
  }
  if (req.method !== "POST") return false;
  const b = await body(req);
  const by = String(auth?.identity?.name || b.by || "").slice(0, 120);
  if (P === "/intake/file") {
    const { code, ...answer } = fileIntake(ctx, b, by);
    return json(res, code, answer);
  }
  if (P === "/capture/approve") {
    const { code, ...answer } = approveCapture(ctx, Number(b.id), by || "operator");
    return json(res, code, answer);
  }
  const session = sessionOf(b.session);
  if (!session) return json(res, 400, { error: "session.id required" });

  if (P === "/intake") {
    const ticket = asString(b.ticket) ?? "";
    if (!captureKey(`capture:${ticket}`) || !ticket.startsWith(`${session.id}/`)) return json(res, 400, { error: "ticket must be a Capture ticket id of this session" });
    const title = stripNulText(asString(b.title) ?? "").slice(0, 200);
    const text = stripNulText(asString(b.text) ?? "");
    if (!title || !text) return json(res, 400, { error: "title and text required" });
    if (text.length > INTAKE_TEXT_MAX) return json(res, 400, { error: `ticket text over the ${INTAKE_TEXT_MAX} character intake limit` });
    const added = addIntakeTicket(state.captureIntake, {
      ticket, title, text, session, by, recorded_by: recorder(b.recorded_by, by), ...(fromAgent(auth) ? { hearsay: true } : {}),
      revision: String(b.revision || "").slice(0, 128),
      machine: String(b.machine || "").slice(0, 64),
      bundle: String(b.bundle || "").slice(0, 1024),
    }, now());
    state.captureIntake = added.intake;
    markDirty();
    return json(res, 200, { ok: true, intake: intakeView(added.row), deduped: added.deduped });
  }

  // One prompt per hand-off, however many times a crashed client retries it.
  const key = `capture:${session.id}`;
  const prior = state.captureIntake.announced.find(entry => entry.key === key);
  if (prior) return json(res, 200, { ok: true, id: prior.id, deduped: true });
  const waiting = waitingForSession(state.captureIntake, session.id);
  if (!waiting.length) return json(res, 409, { error: `no waiting intake tickets for session ${session.id}` });
  const event = appendEvent("intake.pending", "", by, {
    ...attribution(waiting), session, count: waiting.length, prompt: INTAKE_PROMPT,
    tickets: waiting.map(row => ({ intake_id: row.id, id: row.ticket, title: row.title })),
  });
  state.captureIntake = rememberAnnouncement(state.captureIntake, key, event.id, now());
  markDirty();
  return json(res, 200, { ok: true, id: event.id });
}

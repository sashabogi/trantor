import { randomBytes } from "node:crypto";

export function notificationReference(state, pubkey, target, markDirty) {
  state.notificationRefs ||= [];
  const existing = state.notificationRefs.find(row => row.pubkey === pubkey &&
    row.kind === target.kind && row.id === target.id && row.project === target.project &&
    row.toolId === target.toolId);
  if (existing) return existing.ref;
  const row = { ref: randomBytes(24).toString("base64url"), pubkey,
    kind: target.kind, id: target.id, project: target.project };
  if (target.toolId) row.toolId = target.toolId;
  state.notificationRefs.push(row);
  markDirty();
  return row.ref;
}

export function notificationTarget(row, ctx) {
  const { state } = ctx;
  let target;
  switch (row.kind) {
    case "capture.new":
    case "capture.picked_up":
    case "capture.stuck":
    case "capture.done": target = state.tasks.find(card => card.id === row.id && card.source === "capture"); break;
    case "capture.approved": target = state.tasks.find(card => card.id === row.id && card.approvedBy); break;
    case "capture.session_needed":
    case "capture.session_started":
    case "handoff.stranded":
    case "intake.pending":
    case "intake.filed": target = state.events.find(event => event.id === row.id && event.type === row.kind); break;
    case "hold": target = ctx.overseer.listHolds().find(item => item.id === row.id); break;
    case "gate": target = state.verifyGates.find(item => item.id === row.id); break;
    case "proposal": target = state.proposals.find(item => item.id === row.id); break;
    case "message": target = state.messages.find(item => item.id === row.id &&
      item.to === state.identities[row.pubkey]?.name); break;
    case "presence": target = state.events.find(item => item.id === row.id && item.type === "presence.offline"); break;
    case "seat": target = state.peers[row.id]?.kind === "agent" ? state.peers[row.id] : null; break;
    case "ask": target = ctx.findNotificationAsk(row.project, row.toolId); break;
    default: return null;
  }
  if (!target || target.project !== row.project) return null;
  const result = { kind: row.kind, id: row.id, project: row.project };
  if (row.toolId) result.toolId = row.toolId;
  if (row.kind === "capture.session_needed") {
    result.cards = target.cards; result.request = target.request; result.proposal = target.proposal;
  } else if (row.kind === "capture.session_started") {
    result.cards = target.cards;
  } else if (row.kind === "intake.pending") {
    result.session = target.session.id;
    result.intakeIds = target.tickets.map(ticket => ticket.intake_id);
  } else if (row.kind === "intake.filed") {
    result.started = target.started;
    result.cards = target.tickets.map(ticket => ticket.card);
  } else if (target.session) result.session = target.session;
  if (row.kind === "seat") result.session = row.id;
  return result;
}

export async function routeNotifications({ req, res, P, q, auth, ctx }) {
  if (req.method !== "GET" || P !== "/notification/resolve") return false;
  const { state, json, canRead, markDirty } = ctx;
  const identity = state.identities[auth?.pubkey];
  if (!identity || identity.revoked || !auth?.identity) return json(res, 401, { error: "signed identity required" });
  const row = (state.notificationRefs || []).find(item => item.ref === q.ref && item.pubkey === auth.pubkey);
  if (!row || !canRead({ identity }, row.project)) return json(res, 404, { error: "notification unavailable" });
  const target = notificationTarget(row, ctx);
  if (!target) {
    state.notificationRefs = state.notificationRefs.filter(item => item !== row);
    markDirty();
    return json(res, 404, { error: "notification unavailable" });
  }
  return json(res, 200, target);
}

const TELEMETRY = /^(?:relay\.|telemetry\.|metrics?\.|heartbeat(?:\.|$)|file\.(?:read|claim)$)/u;

export function isActivityEvent(event) {
  return !TELEMETRY.test(event.type);
}

export function activitySentence(event) {
  const who = event.by || "The hub";
  const ids = event.taskId ? [event.taskId] : event.refs || [];
  const card = ids.length ? ids.map(id => `#${id}`).join(", ") : "";
  const subject = card ? `card ${card}${event.title ? `: ${event.title}` : ""}` : event.title || "a card";
  switch (event.type) {
    case "created": return `${who} created ${subject}`;
    case "moved": return `${who} moved ${subject} to ${event.to || event.status || "a new status"}`;
    case "updated": return `${who} updated ${subject}`;
    case "deleted": return `${who} deleted ${subject}`;
    case "message": return `${who} messaged ${event.toSession || "the crew"}${card ? ` about card ${card}` : ""}: ${event.text || ""}`;
    case "presence.online": return `${who} came online`;
    case "presence.offline": return `${who} went offline`;
    case "focus": return `${who} started working on ${event.title || "the project"}`;
    case "hold.opened": return `${who} opened a hold on ${event.file || subject}`;
    case "hold.decided": return `${who} decided ${event.status || "the outcome"} for the hold on ${event.file || subject}`;
    case "hold.expired": return `The hold on ${event.file || subject} expired`;
    case "verify.gate.opened": return `${who} requested verification: ${event.claim || event.reason || subject}`;
    case "verify.gate.resolved": return `${who} resolved verification${event.status ? ` as ${event.status}` : ""}: ${event.claim || subject}`;
    case "proposal.filed": return `${who} proposed ${event.title || event.scope || "a change"}`;
    case "proposal.decided": return `${who} decided ${event.status || "the outcome"} on ${event.title || event.scope || "a proposal"}`;
    case "proposal.withdrawn": return `${who} withdrew ${event.title || "a proposal"}`;
    case "handoff.written": return `${who} wrote a handoff${card ? ` for card ${card}` : ""}`;
    case "capture.session_started":
    case "capture.session_needed": return event.text;
    case "handoff.stranded": return event.text || "No session came back after a handoff";
    case "overseer.warn": return `The overseer flagged ${event.detail || "overlapping work"}`;
    case "file.conflict": return `${who} reported conflicting edits to ${event.file || "a file"}`;
    default: return `${who} reported ${event.type.replace(/[._-]/gu, " ")}${card ? ` for card ${card}` : ""}${event.title || event.text || event.detail ? `: ${event.title || event.text || event.detail}` : ""}`;
  }
}

export function activityEvent(event) {
  return { ...event, activityText: activitySentence(event) };
}

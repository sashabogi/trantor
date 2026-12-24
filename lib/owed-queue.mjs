// #15362: an owed contract ends when its work is over — card done or reassigned after the contract,
// older than the TTL, or cancelled by its sender or the orchestrator.
// An unreadable card keeps the entry: dropping a live contract is worse than one extra turn.
import { contractCards } from "./turn-policy.mjs";

export const OWED_TTL_MS = 24 * 3600_000;

/// A cancel names the contract in `re` and says so in its kind, as relay_send does with `cancel`. Before there was that
/// kind it was the one word alone. Any longer text may be an order that only begins that way, so it is delivered.
export function isCancel(message) {
  if (!(Number(message?.re) > 0)) return false;
  return message.kind ? message.kind === "cancel" : /^\s*(?:cancel|drop)\s*[.!]?\s*$/i.test(String(message.text || ""));
}

function ageWords(ms) {
  return ms >= 3600_000 ? `${Math.round(ms / 3600_000)}h` : `${Math.max(1, Math.round(ms / 60_000))}m`;
}

/// The verdict for ONE owed message against its card (null when the card could not be read).
export function owedDropReason(message, task, { session, nowMs = Date.now(), ttlMs = OWED_TTL_MS } = {}) {
  const ts = Number(message?.ts);
  if (Number.isFinite(ts) && ts > 0 && ttlMs > 0 && nowMs - ts > ttlMs) return `expired after ${ageWords(nowMs - ts)}`;
  if (!task) return "";
  const changed = Number(task.updated || task.ts || 0);
  const afterContract = !(Number.isFinite(ts) && ts > 0) || changed >= ts;
  if (task.status === "done" && afterContract) return `card #${task.id} is done`;
  const owner = String(task.assignee || "");
  // #17851: a failed check comes from the seat itself, for the assigners it names.
  const senders = [message?.from, ...(message?.owedTo || []).map(a => a.from)];
  if (owner && owner !== session && !senders.includes(owner) && afterContract) return `card #${task.id} now belongs to ${owner}`;
  return "";
}

/// Splits the owed queue into what still owes a turn and what ends here. `cardOf(id)` resolves a
/// card (a throw or null keeps the entry); each distinct card is read once per call. A contract that
/// names several cards is over when all of them are.
export async function pruneOwedWake(messages, { session, cardOf, nowMs = Date.now(), ttlMs = OWED_TTL_MS } = {}) {
  const kept = [], dropped = [];
  const cache = new Map();
  const read = async card => {
    if (!cache.has(card)) cache.set(card, await Promise.resolve().then(() => cardOf(card)).catch(() => null));
    return cache.get(card);
  };
  for (const message of Array.isArray(messages) ? messages : []) {
    const cards = cardOf ? contractCards(message) : [];
    const reasons = [];
    for (const card of cards) reasons.push(owedDropReason(message, await read(card), { session, nowMs, ttlMs }));
    if (!cards.length) reasons.push(owedDropReason(message, null, { session, nowMs, ttlMs }));
    if (reasons.every(Boolean)) dropped.push({ message, card: cards[0] || 0, reason: reasons[0] });
    else kept.push(message);
  }
  return { kept, dropped };
}

/// The owed ids a batch of fresh messages cancels. Only the owed message's own sender, or the
/// named orchestrator, may cancel it.
export function cancelledOwedIds(fresh, owed, { session, orchestrator = "" } = {}) {
  const byId = new Map((Array.isArray(owed) ? owed : []).map(m => [String(m?.id), m]));
  const ids = new Set();
  for (const m of Array.isArray(fresh) ? fresh : []) {
    if (m?.to !== session || !isCancel(m)) continue;
    const target = byId.get(String(m.re));
    if (!target) continue;
    if (m.from === target.from || (orchestrator && m.from === orchestrator)) ids.add(String(m.re));
  }
  return ids;
}

/// The one bus line a prune posts.
export function owedDropNote(session, dropped, when) {
  const items = dropped.map(d => `#${d.message?.id ?? "?"} (${d.reason})`).join(", ");
  return `🧹 ${session} dropped ${dropped.length} owed contract(s) ${when}: ${items}`;
}

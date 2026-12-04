import { servedContractCard } from "./turn-policy.mjs";

export const TURNLESS_AFTER_MS = 5 * 60e3;
export const NON_RUNNABLE_CARD_STATUSES = new Set(["blocked", "testing", "done", "failed", "paused"]);

export function stampWakeDelivery(messages, nowMs = Date.now()) {
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message && !(Number(message.deliveredAt) > 0)) message.deliveredAt = nowMs;
  }
  return messages;
}

export function turnlessContract({
  messages = [], session, nowMs, lastTurnStartedAt = 0, activeTurn = false,
  awaitingAsk = false, parked = false, pausedCards = [], cardStatuses = {},
  stuckAfterMs = TURNLESS_AFTER_MS,
}) {
  if (activeTurn || awaitingAsk || parked) return null;
  const paused = new Set(pausedCards.map(Number));
  const candidates = (Array.isArray(messages) ? messages : []).filter(message => {
    if (!message || message.to !== session || message.from === session || message.wake === false) return false;
    if (message.kind === "status" || message.kind === "receipt") return false;
    const deliveredAt = Number(message.deliveredAt ?? message.ts);
    if (!Number.isFinite(deliveredAt) || nowMs - deliveredAt <= stuckAfterMs) return false;
    if (Number(lastTurnStartedAt) > 0 && nowMs - Number(lastTurnStartedAt) <= stuckAfterMs) return false;
    const card = Number(message.card) || servedContractCard([message], { session });
    if (paused.has(card) || NON_RUNNABLE_CARD_STATUSES.has(String(cardStatuses[card] || ""))) return false;
    return true;
  }).sort((a, b) => Number(a.deliveredAt ?? a.ts) - Number(b.deliveredAt ?? b.ts));
  const message = candidates[0];
  if (!message) return null;
  const deliveredAt = Number(message.deliveredAt ?? message.ts);
  return {
    message,
    wakeId: Number(message.id) || 0,
    card: Number(message.card) || servedContractCard([message], { session }),
    deliveredAt,
    ageMs: Math.max(0, nowMs - deliveredAt),
    lastTurnStartedAt: Number(lastTurnStartedAt) || 0,
  };
}

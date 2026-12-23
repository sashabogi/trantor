import { asString } from "../lib/decode.mjs";

// Longer than a runner keeps trying (lib/outbox.mjs), so a late retry still finds its message.
export const REQUEST_ID_KEPT_MS = 48 * 60 * 60 * 1000;
export const REQUEST_IDS_PER_SENDER = 500;
const LASTING_KINDS = new Set(["contract", "ask", "alert"]);

export const isLasting = kind => LASTING_KINDS.has(kind);

/// { id } or { error }. `_op` counts for a lasting kind: that client may repeat the call when the save failed.
export function readRequestId(b, lasting) {
  if (b.requestId === undefined || b.requestId === null) {
    const op = lasting ? asString(b._op) : "";
    return { id: op ? `op:${op.slice(0, 80)}` : "" };
  }
  const id = asString(b.requestId) || "";
  return /^[^\s\x00-\x1f\x7f]{1,200}$/.test(id) ? { id }
    : { error: "requestId must be 1 to 200 characters without spaces" };
}

export function findRequest(state, from, key, now) {
  if (!key) return null;
  return state.sendIds?.find(row => row.key === key && row.from === from && now - row.ts < REQUEST_ID_KEPT_MS) ?? null;
}

export function rememberRequest(state, from, key, id, now) {
  if (!key) return;
  const kept = (state.sendIds ?? []).filter(row => now - row.ts < REQUEST_ID_KEPT_MS);
  const own = kept.filter(row => row.from === from);
  const oldest = own.length >= REQUEST_IDS_PER_SENDER ? own[0] : null;
  state.sendIds = [...kept.filter(row => row !== oldest), { from, key, id, ts: now }];
}

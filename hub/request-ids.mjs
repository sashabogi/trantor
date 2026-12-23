import { createHash } from "node:crypto";
import { asString } from "../lib/decode.mjs";

// Longer than a runner keeps trying (lib/outbox.mjs), so a late retry still finds its message.
export const REQUEST_ID_KEPT_MS = 48 * 60 * 60 * 1000;
export const REQUEST_IDS_PER_SENDER = 500;
const LASTING_KINDS = new Set(["contract", "ask", "alert"]);

export const isLasting = kind => LASTING_KINDS.has(kind);

/// { id, sum } or { error }. `_op` counts for a lasting kind: that client may repeat the call when the save failed.
export function readRequestId(b, lasting) {
  const sum = createHash("sha256").update(`${asString(b.to) || "all"}\n${asString(b.text) || ""}`).digest("base64url").slice(0, 16);
  if (b.requestId === undefined || b.requestId === null) {
    const op = lasting ? asString(b._op) : "";
    return { id: op ? `op:${op.slice(0, 80)}` : "", sum };
  }
  const id = asString(b.requestId) || "";
  return /^[^\s\x00-\x1f\x7f]{1,200}$/.test(id) ? { id, sum }
    : { error: "requestId must be 1 to 200 characters without spaces" };
}

export function findRequest(state, from, key, now) {
  if (!key) return null;
  return state.sendIds?.find(row => row.key === key && row.from === from && now - row.ts < REQUEST_ID_KEPT_MS) ?? null;
}

/// The answer for an id that was used before, or null for a new one.
export function repeatedRequest(state, from, request, now) {
  const sent = findRequest(state, from, request.id, now);
  if (!sent) return null;
  if (sent.sum && sent.sum !== request.sum) {
    return { code: 409, payload: { error: `This requestId belongs to message #${sent.id}, which has another text or reader. Nothing was sent. Use a new requestId.` } };
  }
  return { code: 200, payload: { ok: true, id: sent.id, deduped: true } };
}

export function rememberRequest(state, from, request, id, now) {
  if (!request.id) return;
  const kept = (state.sendIds ?? []).filter(row => now - row.ts < REQUEST_ID_KEPT_MS);
  const own = kept.filter(row => row.from === from);
  const oldest = own.length >= REQUEST_IDS_PER_SENDER ? own[0] : null;
  state.sendIds = [...kept.filter(row => row !== oldest), { from, key: request.id, sum: request.sum, id, ts: now }];
}

// Sends for a caller that is a model: it may repeat a call after an error, so a repeat of the same text to
// the same reader keeps its id until the hub has given a final answer.
import { randomUUID } from "node:crypto";

const OPEN_MS = 10 * 60_000;

/// post(payload) resolves to the hub's answer or throws an error with status and body.
/// knowsIds() resolves to true when the hub keeps one copy per requestId.
export function createSender({ post, knowsIds, now = Date.now }) {
  const open = new Map();
  return async payload => {
    for (const [key, held] of open) if (now() - held.at > OPEN_MS) open.delete(key);
    const key = JSON.stringify([payload.to, payload.text, payload.kind || "", payload.re || 0]);
    const held = open.get(key) || { id: randomUUID(), at: now() };
    open.set(key, held);
    try {
      const sent = await post({ ...payload, requestId: held.id });
      open.delete(key);
      return sent;
    } catch (error) {
      if (error.body?.saved === false && error.body.id) return { id: error.body.id, unsaved: true };
      if (error.status >= 400 && error.status < 500) { open.delete(key); throw error; }
      const safe = await knowsIds().catch(() => false);
      error.message += safe
        ? ". It is not known whether the message arrived. You may repeat this call with exactly the same text and reader: the hub keeps one copy. Do not reword it."
        : ". It is not known whether the message arrived. Do not send it again before you have checked with the reader.";
      throw error;
    }
  };
}

export const unsavedNote = sent => sent.unsaved
  ? " It is delivered. The hub has not saved it yet and keeps trying by itself. This counts as sent: do NOT send it again." : "";

// An answer that hands out, replaces or ends a key goes out once the change is stored: the one who hears yes puts the
// new key in place of the old, and a hub that forgot it would let neither in. A change that can't be saved is undone.
import { setTimeout, clearTimeout } from "node:timers";

const ANSWER_MS = 3000;   // before a client gives up, so it hears "not saved" instead of nothing
const FOREVER_MS = 2 ** 31 - 1;
const books = new WeakMap();   // both listeners of a hub share its state

export const KEY_BUSY = "a change of this key is not saved yet. Try again with the same key";

function within(promise, ms) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, ms), "late"); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/// stored: resolves when everything changed so far is saved, and throws when that failed (hub/store.mjs).
export function createKeyChanges({ state, markDirty, stored }) {
  if (!books.has(state)) books.set(state, { open: null });
  const book = books.get(state);

  /// False when a change of this key is still open. Nobody can say then whether the hub knows it.
  async function settled(pubkey) {
    const until = Date.now() + ANSWER_MS;
    while (book.open?.keys.has(pubkey)) if (await within(book.open.done, until - Date.now()) === "late") return false;
    return true;
  }

  /// One change at a time. make() changes the state without waiting and returns { code, payload }, and for a change
  /// also the keys it touches, undo() and holds(), which tells whether it is still there. unheard() runs when it was
  /// saved after the caller had been told 503.
  async function change(make) {
    const until = Date.now() + ANSWER_MS, busy = { code: 503, payload: { error: KEY_BUSY } };
    while (book.open) if (await within(book.open.done, until - Date.now()) === "late") return busy;
    const made = make();
    if (!made.undo) return made;
    let close, late = false;
    book.open = { keys: new Set(made.keys), done: new Promise(resolve => { close = resolve; }) };
    markDirty();
    // Answered late or not, the change stays open until it is known whether it was saved.
    const saved = stored({ limitMs: FOREVER_MS }).then(() => {
      if (late && made.holds()) made.unheard?.();
      return made.holds();
    }, error => {
      made.undo();
      markDirty();
      process.stderr.write(`[trantor] a key change could not be saved and was undone: ${error.message}\n`);
      return false;
    }).finally(() => { book.open = null; close(); });
    const answer = await within(saved, until - Date.now());
    late = answer === "late";
    return answer === true ? made : busy;
  }

  return { settled, change };
}

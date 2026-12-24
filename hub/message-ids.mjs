// Message ids are never handed out twice, also when the hub dies before a message is saved: a reader who
// saw the lost one would skip the next with its number. The store keeps an upper bound instead of the last
// id, and a small file next to the data moves it on while the store cannot be reached.
import { readFileSync, renameSync, writeFileSync } from "node:fs";

const AHEAD = 500;
const books = new WeakMap();

const readBound = file => {
  try { return Number(JSON.parse(readFileSync(file, "utf8")).upTo) || 0; }
  catch (error) {
    if (error.code !== "ENOENT") process.stderr.write(`[trantor] cannot read ${file}: ${error.message}\n`);
    return 0;
  }
};

export function trackMessageIds(state, file) {
  const loaded = Number(state.seq) || 0;
  state.seq = Math.max(loaded, readBound(file), Number(state.messages?.at(-1)?.id) || 0);
  books.set(state, { file, safe: state.seq, bound: 0 });
}

export function nextMessageId(state) {
  const book = books.get(state);
  if (!book) return ++state.seq;
  const id = state.seq + 1;
  if (id > book.safe) {
    book.bound = book.safe = id + AHEAD;
    try {
      writeFileSync(book.file + ".tmp", JSON.stringify({ upTo: book.safe }), { mode: 0o600 });
      renameSync(book.file + ".tmp", book.file);
    } catch (error) { process.stderr.write(`[trantor] cannot reserve message ids: ${error.message}\n`); }
  }
  state.seq = id;
  return id;
}

/// The number a snapshot carries as its last id.
export function idBound(state) {
  const book = books.get(state);
  if (!book?.bound) return state.seq;
  if (book.bound - state.seq < AHEAD / 2) book.bound = state.seq + AHEAD;
  return Math.max(book.bound, state.seq);
}

export function boundSaved(state, upTo) {
  const book = books.get(state);
  if (book?.bound) book.safe = Math.max(book.safe, upTo);
}

/// After a reload: carry on from the own last id, unless another writer has gone past what this hub reserved.
export function keepCounting(state, own, loaded) {
  const book = books.get(state);
  state.seq = loaded > (book?.safe ?? own) ? loaded : Math.max(own, state.messages.at(-1)?.id || 0);
}

import { mkdirSync, chmodSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { asString } from '../decode.mjs';
import { busDirFor, checkoutFor, isProjectId } from '../project.mjs';
import { children, readJson } from './sources.mjs';
import { Storage } from './storage.mjs';
import { updateHistory } from './update.mjs';
import { lifecycle, ended } from './lifecycle.mjs';
import { queryTerms, snippet } from './text.mjs';
import { exclusive } from './lock.mjs';
function historyScope(project, env) {
  const home = env.HOME || homedir(), bus = busDirFor(env), checkout = checkoutFor(project, env);
  const root = join(bus, 'worktrees', project);
  const roots = [...(checkout ? [resolve(checkout)] : []), ...children(root).filter(e => e.isDirectory()).map(e => join(root, e.name))];
  return { project, home, bus, roots };
}
function limit(value, fallback = 50) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error('History limit must be between 1 and 1000');
  return n;
}
function withSeat(row, chat) {
  if (chat?.seat) row.seat = chat.seat;
  return row;
}
const publicChat = (chat, state) => withSeat({ chat: chat.chat, agent: chat.agent, title: chat.title, startedAt: chat.startedAt, endedAt: chat.endedAt, turns: chat.turns, ended: ended(chat, state) }, chat);
export function openHistory(project, options = {}) { return new History(project, options); }
class History {
  constructor(project, { env = process.env, ...options } = {}) {
    if (!isProjectId(project)) throw new Error('A valid project name is required');
    this.options = options;
    this.scope = historyScope(project, env);
    this.enabled = readJson(join(this.scope.bus, 'config.json'))?.history?.enabled !== false;
    this.path = join(this.scope.bus, 'history', `${project}.db`);
    if (this.enabled) {
      mkdirSync(join(this.scope.bus, 'history'), { recursive: true, mode: 0o700 });
      chmodSync(join(this.scope.bus, 'history'), 0o700);
      this.store = new Storage(this.path, options);
    }
  }
  off() { return { enabled: false, message: 'History is off (history.enabled=false).' }; }
  progress() { return this.store?.get('meta', 'progress') || { indexing: false, done: 0, of: 0 }; }
  ready() { return this.enabled && (this.store.get('meta', 'ready') === true || this.store.entries('source').length > 0); }
  update(options) { return updateHistory(this, options); }
  list({ before, limit: requested, excludeSeats = false } = {}) {
    if (!this.enabled) return this.off();
    const count = limit(requested), state = lifecycle(this.scope);
    let chats = this.store.entries('chat').filter(([, chat]) => !excludeSeats || !chat.seat).map(([, chat]) => publicChat(chat, state)).sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.chat.localeCompare(b.chat));
    const total = chats.length;
    if (before) {
      let cursor;
      try { cursor = JSON.parse(Buffer.from(before, 'base64url').toString()); } catch { throw new Error('Invalid history cursor'); }
      if (!Array.isArray(cursor) || cursor.length !== 2 || cursor.some(v => asString(v) === null)) throw new Error('Invalid history cursor');
      chats = chats.filter(c => c.startedAt < cursor[0] || (c.startedAt === cursor[0] && c.chat.localeCompare(cursor[1]) > 0));
    }
    const page = chats.slice(0, count), last = page.at(-1);
    return { chats: page, total, next: chats.length > count ? Buffer.from(JSON.stringify([last.startedAt, last.chat])).toString('base64url') : null, ...this.progress() };
  }
  show({ chat, around, limit: requested } = {}) {
    if (!this.enabled) return this.off();
    if (!chat) throw new Error('A chat ID is required');
    const count = limit(requested, 100), center = around === undefined ? 1 : Number(around);
    if (!Number.isInteger(center) || center < 1) throw new Error('Around must be a positive turn number');
    const rows = this.store.rows(chat), start = Math.max(0, center - 1 - Math.floor(count / 2));
    return { chat, total: rows.length, turns: rows.slice(start, start + count).map(({ turn, role, at, text }) => ({ turn, role, at, text })), ...this.progress() };
  }
  search({ query = '', limit: requested, allowStale = false, excludeSeats = false } = {}) {
    if (!this.enabled) return this.off();
    const count = limit(requested), terms = queryTerms(query), progress = this.progress();
    if (progress.indexing && !allowStale) return { hits: [], total: 0, chats: 0, ...progress };
    if (!terms.length) return { hits: [], total: 0, chats: 0, ...progress };
    const titles = new Map(this.store.entries('chat').map(([id, chat]) => [id, chat]));
    const result = this.store.search(terms, count, { excludeSeats });
    return { hits: result.rows.map(({ chat, turn, role, at, text }) => withSeat({ chat, turn, role, at, text: snippet(text, terms), title: titles.get(chat)?.title || 'Untitled chat' }, titles.get(chat))), total: result.total, chats: result.chats, ...progress };
  }
  async forget(chat) {
    if (!this.enabled && !existsSync(this.path)) return this.off();
    return exclusive(this.path + '.lock', async () => {
      const store = this.store || new Storage(this.path, this.options);
      try {
        const ids = chat ? [chat] : store.entries('chat').map(([id]) => id);
        const entries = ids.map(id => ['forgotten', id, true]);
        // Clear the index and retain every deletion in one write, even on a repeated forget.
        if (!chat) for (const [id] of store.entries('forgotten')) entries.push(['forgotten', id, true]);
        store.write({ clear: !chat, removeChat: chat, entries });
        store.compact();
        return { forgotten: ids.length };
      } finally { if (!this.store) store.close(); }
    });
  }
  close() { this.store?.close(); }
}
export async function removeHistory(project, env = process.env) {
  if (!isProjectId(project)) throw new Error('A valid project name is required');
  const path = join(busDirFor(env), 'history', `${project}.db`);
  if (!existsSync(path)) return;
  await exclusive(path + '.lock', async () => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
  });
}

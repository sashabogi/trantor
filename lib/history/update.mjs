import { statSync } from 'node:fs';
import { Storage, FORMAT } from './storage.mjs';
import { discover, openCodeSources, openCodeRows } from './sources.mjs';
import { acceptRow, readRows, readerState } from './readers.mjs';
import { acquire } from './lock.mjs';
import { historyTitle, observeTitle } from './text.mjs';
import { applyHandoffTitles } from './handoff-titles.mjs';
function catalog(source) {
  const chat = { chat: source.chat, agent: source.agent, project: source.project, title: 'Untitled chat', startedAt: '', endedAt: '', turns: 0 };
  if (source.seat) chat.seat = source.seat;
  return chat;
}
function addTurns(chat, turns, state) {
  for (const turn of turns) {
    if (turn.at) { chat.startedAt ||= turn.at; chat.endedAt = turn.at; }
    const title = historyTitle(turn);
    if (title && turn.role === 'person' && !chat.personTitle) { chat.title = title; chat.personTitle = true; }
    else if (title && chat.title === 'Untitled chat' && turn.role === 'agent') chat.title = title;
  }
  if (state.seat) {
    chat.seat = state.seat;
    chat.title = state.contractTitle || `${state.seat}, no task yet`;
  }
  Object.assign(chat, { contractTitle: state.contractTitle, titleStarted: state.titleStarted, turns: state.turns, lastRole: state.lastRole, question: state.question, pending: [...state.pending], lastAt: state.lastAt });
}
function resetsFile(source, previous) {
  return previous?.stamp !== source.stamp || source.size < previous?.offset || (source.size === previous?.size && source.mtime !== previous?.mtime);
}
function pendingBytes(source, previous) {
  if (!source.chat) return 0;
  // OpenCode's size is a timestamp, so use the database size as a conservative upper bound.
  if (source.agent === 'opencode') return statSync(source.dbPath).size;
  return source.size - (resetsFile(source, previous) ? 0 : previous?.offset || 0);
}
async function updateFile(store, source, previous) {
  const reset = resetsFile(source, previous);
  const chat = reset ? catalog(source) : store.get('chat', source.chat) || catalog(source);
  const state = readerState(chat, source.mtime);
  let replaceChat = reset ? source.chat : undefined;
  const offset = reset ? 0 : previous?.offset || 0;
  const committed = await readRows(source, offset, async (rows, offset) => {
    const turns = rows.map(row => acceptRow(row, source.agent, source.chat, state)).filter(Boolean);
    addTurns(chat, turns, state);
    store.write({ replaceChat, turns, entries: [['chat', source.chat, chat], ['source', source.path, { ...source, offset }]] });
    replaceChat = undefined;
    await new Promise(resolve => setImmediate(resolve));
  });
  store.write({ replaceChat, entries: [['chat', source.chat, chat], ['source', source.path, { ...source, offset: committed }]] });
}
function updateOpenCode(store, source, previous, backend) {
  const reset = previous?.stamp !== source.stamp;
  const rows = openCodeRows(source, reset ? 0 : previous?.size || 0, backend);
  const chat = reset ? catalog(source) : store.get('chat', source.chat) || catalog(source);
  const messages = new Map(), saved = reset ? {} : previous?.messages || {};
  for (const row of rows) {
    const message = JSON.parse(row.data), part = JSON.parse(row.part);
    if (!messages.has(row.id)) messages.set(row.id, { ...message, timestamp: row.time_created, content: [], pending: [] });
    const value = messages.get(row.id);
    if (part.type === 'tool' && ['pending', 'running'].includes(part.state?.status)) value.pending.push(part.id || row.id);
    if (part.type === 'text' && !part.synthetic && !part.ignored) value.content.push(part);
  }
  const state = readerState(chat, source.mtime), turns = [], removeTurns = [];
  for (const [id, row] of messages) {
    const previousTurn = saved[id]?.turn;
    const turn = acceptRow(row, 'opencode', source.chat, state);
    if (turn && previousTurn) { turn.turn = previousTurn; state.turns--; }
    if (turn) turns.push(turn);
    else if (previousTurn) removeTurns.push([source.chat, previousTurn]);
    saved[id] = { turn: turn?.turn || null, pending: row.pending };
  }
  const updates = new Map(turns.map(t => [t.turn, t]));
  const all = (reset ? [] : store.rows(source.chat)).filter(t => !removeTurns.some(([, n]) => n === t.turn)).map(t => updates.get(t.turn) || t);
  const existing = new Set(all.map(t => t.turn));
  all.push(...turns.filter(t => !existing.has(t.turn)));
  all.sort((a, b) => a.turn - b.turn);
  state.pending = new Set(Object.values(saved).flatMap(m => m.pending));
  const last = all.filter(t => t.role !== 'note').at(-1);
  state.lastRole = last?.role || '';
  state.question = /[?？]\s*$/.test(last?.text || '');
  chat.title = 'Untitled chat'; chat.personTitle = false; chat.startedAt = ''; chat.endedAt = '';
  addTurns(chat, all, state);
  store.write({ replaceChat: reset ? source.chat : undefined, turns, removeTurns, entries: [['chat', source.chat, chat], ['source', source.path, { ...source, messages: saved }]] });
}
const TITLES = 2;
function migrateTitles(store, scope, sources) {
  const byChat = new Map([...store.entries('source').map(([, source]) => source), ...sources].map(source => [source.chat, source]));
  for (const [id, old] of store.entries('chat')) {
    const source = byChat.get(id) || { chat: id, agent: old.agent };
    const chat = { ...old, ...catalog({ ...source, project: scope.project }), personTitle: false };
    const state = readerState({ ...old, seat: source.seat, project: scope.project, contractTitle: '', titleStarted: false });
    const turns = store.rows(id);
    for (const turn of turns) observeTitle(turn.role === 'person' ? 'user' : turn.role === 'agent' ? 'assistant' : '', turn.text, false, state);
    addTurns(chat, turns, state);
    store.write({ entries: [['chat', id, chat]] });
  }
}
export async function updateHistory(history, { catalogOnly = false, onProgress, maxFiles = Infinity, maxBytes = Infinity } = {}) {
  if (!history.enabled) return history.off();
  const release = acquire(history.path + '.lock');
  if (!release) return { ...history.progress(), indexing: true, locked: true };
  const store = new Storage(history.path, history.options);
  try {
    const version = store.get('meta', 'format');
    const known = new Map(store.entries('source'));
    const sources = [...discover(history.scope, known), ...openCodeSources(history.scope, history.options.backend)].map(s => ({ ...s, project: history.scope.project }));
    const migrating = version !== FORMAT || store.get('meta', 'titles') !== TITLES;
    const forgotten = new Set(store.entries('forgotten').map(([id]) => id));
    const changed = sources.filter(s => !forgotten.has(s.chat) && (migrating || !known.has(s.path) || known.get(s.path).size !== s.size || known.get(s.path).mtime !== s.mtime || known.get(s.path).stamp !== s.stamp));
    if (changed.length > maxFiles || (Number.isFinite(maxBytes) && changed.reduce((sum, source) => sum + pendingBytes(source, migrating ? undefined : known.get(source.path)), 0) > maxBytes)) {
      return { ...history.progress(), indexing: true, deferred: true };
    }
    const chats = new Set(store.entries('chat').map(([id]) => id));
    const entries = changed.filter(s => s.chat && !chats.has(s.chat)).map(s => ['chat', s.chat, catalog(s)]);
    let done = 0;
    store.write({ entries: [...entries, ['meta', 'progress', { indexing: changed.length > 0, done, of: changed.length }], ['meta', 'format', FORMAT]] });
    if (catalogOnly) {
      if (!changed.length) store.write({ entries: [['meta', 'ready', true]] });
      return { indexing: changed.length > 0, done, of: changed.length };
    }
    if (migrating) migrateTitles(store, history.scope, sources);
    for (const source of changed) {
      if (!source.chat) store.write({ entries: [['source', source.path, source]] });
      else if (source.agent === 'opencode') updateOpenCode(store, source, migrating ? undefined : known.get(source.path), history.options.backend);
      else await updateFile(store, source, migrating ? undefined : known.get(source.path));
      const progress = { indexing: true, done: ++done, of: changed.length };
      store.write({ entries: [['meta', 'progress', progress]] });
      await onProgress?.(progress);
    }
    applyHandoffTitles(store, history.scope);
    const progress = { indexing: false, done, of: changed.length };
    store.write({ entries: [['meta', 'progress', progress], ['meta', 'ready', true], ['meta', 'titles', TITLES]] });
    return progress;
  } catch (error) {
    store.write({ entries: [['meta', 'progress', { indexing: false, error: 'Could not update local history.' }]] });
    throw error;
  } finally { store.close(); release(); }
}

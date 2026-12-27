import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync, openSync, closeSync, readSync } from 'node:fs';
import { scoreNormalized, words } from './text.mjs';
import { sqlite, quote } from './sqlite.mjs';
export const FORMAT = 5;
export class Storage {
  constructor(path, options = {}) {
    this.path = path;
    try { closeSync(openSync(path, 'wx', 0o600)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    chmodSync(path, 0o600);
    const fd = openSync(path, 'r');
    const header = Buffer.alloc(1);
    readSync(fd, header, 0, 1, 0);
    closeSync(fd);
    const isJson = options.backend === 'scan' || header.toString() === '{';
    this.db = isJson ? null : sqlite(path, options);
    if (!this.db) {
      const body = readFileSync(path, 'utf8');
      if (body && !body.startsWith('{')) throw new Error('SQLite is required to open this history index');
      this.data = body ? JSON.parse(body) : { entries: {}, turns: [] };
      return;
    }
    this.initialize();
    try {
      this.db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(chat UNINDEXED,turn UNINDEXED,normalized);');
      this.hasFts = true;
      this.fts = options.fts !== false;
    } catch { this.fts = false; }
  }
  initialize() {
    const until = Date.now() + 5000;
    while (true) {
      try {
        this.db.exec('PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS entries(kind TEXT,id TEXT,value TEXT,PRIMARY KEY(kind,id)); CREATE TABLE IF NOT EXISTS turns(chat TEXT,turn INTEGER,role TEXT,at TEXT,text TEXT,normalized TEXT,PRIMARY KEY(chat,turn));');
        return;
      } catch (error) {
        if (![5, 6].includes(error.errcode) || Date.now() >= until) { this.db.close(); throw error; }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  }
  entries(kind) {
    if (this.db) return this.db.rows(`SELECT id,value FROM entries WHERE kind=${quote(kind)}`).map(r => [r.id, JSON.parse(r.value)]);
    this.reload();
    return Object.entries(this.data.entries[kind] || {});
  }
  get(kind, id) { return this.entries(kind).find(row => row[0] === id)?.[1]; }
  rows(chat) {
    if (this.db) return this.db.rows(`SELECT * FROM turns${chat ? ` WHERE chat=${quote(chat)}` : ''} ORDER BY chat,turn`);
    this.reload();
    return this.data.turns.filter(row => !chat || row.chat === chat);
  }
  search(terms, limit, { excludeSeats = false } = {}) {
    if (!this.db || !this.fts) {
      const seats = excludeSeats ? new Set(this.entries('chat').filter(([, chat]) => chat.seat).map(([id]) => id)) : new Set();
      const hits = this.rows().filter(row => !seats.has(row.chat)).map(row => ({ ...row, score: scoreNormalized(row.normalized, terms) })).filter(row => row.score);
      hits.sort((a, b) => b.score - a.score || b.at.localeCompare(a.at) || a.chat.localeCompare(b.chat) || a.turn - b.turn);
      return { rows: hits.slice(0, limit), total: hits.length, chats: new Set(hits.map(h => h.chat)).size };
    }
    const match = terms.map(t => '"' + t.replaceAll('"', '""') + '"').join(' AND ');
    const seatFilter = excludeSeats ? " AND chat NOT IN (SELECT id FROM entries WHERE kind='chat' AND coalesce(json_extract(value,'$.seat'),'') <> '')" : '';
    const where = `rowid IN (SELECT rowid FROM search WHERE search MATCH ${quote(match)})${seatFilter}`;
    const score = terms.map(term => {
      const needle = ' ' + term + ' ';
      return `(length(normalized)-length(replace(normalized,${quote(needle)},'')))/${[...needle].length}`;
    }).join('+');
    const counts = this.db.rows(`SELECT count(*) AS total,count(DISTINCT chat) AS chats FROM turns WHERE ${where}`)[0];
    const rows = this.db.rows(`SELECT *,(${score}) AS score FROM turns WHERE ${where} ORDER BY score DESC,at DESC,chat,turn LIMIT ${limit}`);
    return { rows, ...counts };
  }
  write({ entries = [], turns = [], removeTurns = [], replaceChat, removeChat, clear = false }) {
    if (!this.db) return this.writeScan({ entries, turns, removeTurns, replaceChat, removeChat, clear });
    const sql = ['BEGIN IMMEDIATE;'];
    if (clear) sql.push('DELETE FROM entries; DELETE FROM turns;', ...(this.hasFts ? ['DELETE FROM search;'] : []));
    for (const chat of [replaceChat, removeChat].filter(Boolean)) {
      if (this.hasFts) sql.push(`DELETE FROM search WHERE rowid IN (SELECT rowid FROM turns WHERE chat=${quote(chat)});`);
      sql.push(`DELETE FROM turns WHERE chat=${quote(chat)};`);
    }
    if (removeChat) sql.push(`DELETE FROM entries WHERE kind='chat' AND id=${quote(removeChat)};`);
    for (const [kind, id, value] of entries) sql.push(`INSERT OR REPLACE INTO entries VALUES(${quote(kind)},${quote(id)},${quote(JSON.stringify(value))});`);
    for (const [chat, turn] of removeTurns) {
      if (this.hasFts) sql.push(`DELETE FROM search WHERE rowid=(SELECT rowid FROM turns WHERE chat=${quote(chat)} AND turn=${quote(turn)});`);
      sql.push(`DELETE FROM turns WHERE chat=${quote(chat)} AND turn=${quote(turn)};`);
    }
    for (const row of turns) {
      if (this.hasFts) sql.push(`DELETE FROM search WHERE rowid=(SELECT rowid FROM turns WHERE chat=${quote(row.chat)} AND turn=${quote(row.turn)});`);
      sql.push(`INSERT OR REPLACE INTO turns VALUES(${[row.chat, row.turn, row.role, row.at, row.text, row.normalized].map(quote).join(',')});`);
      if (this.hasFts) sql.push(`INSERT INTO search(rowid,chat,turn,normalized) SELECT rowid,chat,turn,normalized FROM turns WHERE chat=${quote(row.chat)} AND turn=${quote(row.turn)};`);
    }
    sql.push('COMMIT;');
    try { this.db.exec(sql.join('\n')); }
    catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }
  reload() { if (existsSync(this.path)) { const body = readFileSync(this.path, 'utf8'); if (body) this.data = JSON.parse(body); } }
  writeScan({ entries, turns, removeTurns, replaceChat, removeChat, clear }) {
    this.reload();
    if (clear) this.data = { entries: {}, turns: [] };
    if (replaceChat || removeChat) this.data.turns = this.data.turns.filter(row => row.chat !== replaceChat && row.chat !== removeChat);
    if (removeChat) delete this.data.entries.chat?.[removeChat];
    for (const [kind, id, value] of entries) { this.data.entries[kind] ||= {}; this.data.entries[kind][id] = value; }
    this.data.turns = this.data.turns.filter(row => !removeTurns.some(([chat, turn]) => row.chat === chat && row.turn === turn));
    const updated = new Set(turns.map(row => `${row.chat}:${row.turn}`));
    this.data.turns = this.data.turns.filter(row => !updated.has(`${row.chat}:${row.turn}`));
    this.data.turns.push(...turns);
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(this.data), { mode: 0o600 });
    renameSync(temp, this.path);
  }
  rebuild() {
    const turns = this.rows().map(row => ({ ...row, normalized: ' ' + words(row.text).join(' ') + ' ' }));
    if (this.hasFts) this.db.exec('DELETE FROM search');
    const sources = this.entries('source').map(([id, source]) => ['source', id, { ...source, stamp: '' }]);
    this.write({ turns, entries: [...sources, ['meta', 'format', FORMAT]] });
  }
  compact() { if (this.db) this.db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);'); }
  close() { this.db?.close(); }
}

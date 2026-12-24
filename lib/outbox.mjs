// Messages of one runner that the hub has not confirmed: one file each, written before the first try and
// sent with the same requestId until the hub answers. So a lost answer or a killed runner neither loses
// nor doubles one, and two runners of one seat never overwrite each other.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { discard, removeLeftovers, running } from "./temp-files.mjs";

// The hub remembers an id for 48 hours and 500 ids per sender (hub/request-ids.mjs). Stay below both.
export const OUTBOX_AGE_MS = 24 * 60 * 60 * 1000;
export const OUTBOX_MAX = 200;
const PAUSE_MS = 5000;
const PAUSE_MAX_MS = 60_000;
const LATE_MS = 2 * 60_000;
const ABANDONED_MS = 10 * 60_000;
const KNOWN_MS = 5 * 60_000;
const BROKEN_TRIES = 10;   // a 500 that repeats is about this message, not about a busy hub

// 401: the seat is not enrolled yet, or its key is being replaced. Either can still come right.
const unanswered = status => !status || status === 401 || status === 429 || status >= 500;
const untouched = status => status === 401 || status === 429;   // answered before the message was looked at

/// Appended when the message reaches the hub long after it was written.
export function lateNote(writtenAt, now) {
  const at = Number(writtenAt);
  return at > 0 && now - at > LATE_MS && now - at < 2 * OUTBOX_AGE_MS
    ? `\n(written ${new Date(at).toISOString()}, delivered late)` : "";
}

// <written at>-<count>-<request id>.<runner>.json, so the names sort in the order of writing.
const NAME = /^(\d+)-\d+-([0-9a-f-]{36})\.(\d+)\.(json|done|bad)$/;

class Outbox {
  /// send answers { status, json }; it throws or answers status 0 when there is no answer.
  /// knowsIds resolves to true when the hub keeps one copy per requestId, and throws when it does not answer.
  /// delivered(payload, json) runs for every message the hub took. A helper process works for `owner` and
  /// leaves that call to it.
  constructor(options) {
    this.o = { owner: process.pid, helper: false, log: () => {}, delivered: () => {}, now: Date.now, alive: running,
      maxAgeMs: OUTBOX_AGE_MS, max: OUTBOX_MAX, ...options };
    this.count = 0;
    this.tries = 0;
    this.retryAt = 0;
    this.knownAt = 0;
    this.answers = new Map();
    this.last = Promise.resolve();
    removeLeftovers(this.o.dir);
  }

  names() { try { return readdirSync(this.o.dir).filter(name => NAME.test(name)).sort(); } catch { return []; } }

  owes() { return this.names().some(name => name.endsWith(".json")); }

  dueIn() { return Math.max(0, this.retryAt - this.o.now()); }

  /// Never throws. The hub's answer, or status 0 when the message is kept for later.
  async post(payload) {
    const id = randomUUID();
    const at = this.o.now();
    const row = { name: `${String(at).padStart(14, "0")}-${String(++this.count).padStart(6, "0")}-${id}.${this.o.owner}.json`, id, at, payload };
    this.answers.set(id, null);
    if (!this.write(row)) { this.answers.delete(id); return this.sendOnce(row); }
    await this.pass();
    const answer = this.answers.get(id);
    this.answers.delete(id);
    return answer || { status: 0, json: null };
  }

  /// Tries again on its own while the process has time for it.
  start(everyMs = 1000) {
    this.timer ||= setInterval(() => { void this.retry(); }, everyMs);
    this.timer.unref();
    return this;
  }

  /// Does nothing until the pause is over.
  async retry() { if (!this.dueIn() && this.names().length) await this.pass(); }

  pass() {
    this.last = this.last.then(() => this.sendAll()).catch(error => this.o.log(`outbox: ${error.stack || error}`));
    return this.last;
  }

  // Oldest first. A message never overtakes an older one to the same reader: "parked" after "recovered"
  // would tell them the opposite of what is true.
  async sendAll() {
    const rows = this.rows();
    if (!rows.length) return this.pace("");
    let safe;
    try { safe = await this.hubKnowsIds(rows.some(row => row.sent)); }
    catch (error) { return this.pace(error.message); }
    const held = new Set();
    let why = "";
    for (const row of rows) {
      if (held.has(row.payload.to)) continue;
      if (row.sent && !safe) { this.drop(row, "it may have arrived, and this hub could not tell a second copy"); continue; }
      row.sent = true;
      this.write(row);
      const answer = await this.sendOnce(row);
      if (!unanswered(answer.status)) { this.settle(row, answer); continue; }
      why = answer.json?.error || answer.error || `status ${answer.status}`;
      if (untouched(answer.status)) row.sent = false;
      if (answer.status === 500) row.broken = (row.broken || 0) + 1;
      if (row.broken >= BROKEN_TRIES) { this.drop(row, `the hub fails on it: ${why}`); continue; }
      this.write(row);
      if (!answer.status || untouched(answer.status)) break;
      held.add(row.payload.to);
    }
    this.pace(why);
  }

  async sendOnce({ id, at, payload }) {
    try { return await this.o.send({ ...payload, requestId: id, writtenAt: at }); }
    catch (error) { return { status: 0, json: null, error: error.message }; }
  }

  // Asked again before every repeat: the hub may have been replaced by an older one meanwhile.
  async hubKnowsIds(repeating) {
    if (!repeating && this.o.now() - this.knownAt < KNOWN_MS) return true;
    const knows = await this.o.knowsIds() === true;
    this.knownAt = knows ? this.o.now() : 0;
    return knows;
  }

  rows() {
    const rows = this.names().map(name => this.take(name)).filter(Boolean);
    const spare = rows.length - this.o.max;
    return rows.filter((row, i) => {
      const why = this.o.now() - row.at > this.o.maxAgeMs ? "too old" : i < spare ? `more than ${this.o.max} are waiting` : "";
      if (why) this.drop(row, why);
      return !why;
    });
  }

  // The messages of a runner that is gone are taken over, by one runner only: a rename works once.
  take(name) {
    const [, at, id, owner, kind] = NAME.exec(name);
    if (kind === "bad") { if (this.o.now() - Number(at) > this.o.maxAgeMs) this.remove(name); return null; }
    if (Number(owner) !== this.o.owner) {
      if (this.o.alive(Number(owner)) && !this.abandoned(name)) return null;
      const mine = name.replace(`.${owner}.`, `.${this.o.owner}.`);
      try { renameSync(join(this.o.dir, name), join(this.o.dir, mine)); } catch { return null; }
      name = mine;
    }
    if (kind === "done" && this.o.helper) return null;
    let row;
    try { row = JSON.parse(readFileSync(join(this.o.dir, name), "utf8")); }
    catch (error) { if (error.code !== "ENOENT") this.setAside(name, error); return null; }
    if (kind === "done") { this.remove(name); this.o.delivered(row.payload, row.json); return null; }
    if (!row?.payload) { this.setAside(name, new Error("no message in it")); return null; }
    return { ...row, name, id, at: Number(at) };
  }

  abandoned(name) {
    try { return this.o.now() - statSync(join(this.o.dir, name)).mtimeMs > ABANDONED_MS; } catch { return false; }
  }

  setAside(name, error) {
    const aside = join(this.o.dir, name.replace(/\.\w+$/, ".bad"));
    this.o.log(`outbox: a kept message cannot be read (${error.message}), it is not sent and stays in ${aside}`);
    try { renameSync(join(this.o.dir, name), aside); } catch {}
  }

  settle(row, answer) {
    if (this.answers.has(row.id)) this.answers.set(row.id, answer);
    const taken = answer.status < 300;
    if (!taken) this.o.log(`outbox: the hub refused a message to ${row.payload.to}: ${answer.json?.error || answer.status}`);
    if (taken && this.o.helper) {
      const done = row.name.replace(/json$/, "done");
      this.write({ ...row, name: done, json: answer.json });
    }
    this.remove(row.name);
    if (taken && !this.o.helper) this.o.delivered(row.payload, answer.json);
  }

  pace(why) {
    if (!why) { this.tries = 0; this.retryAt = 0; return; }
    const pause = Math.min(PAUSE_MS * 2 ** this.tries++, PAUSE_MAX_MS);
    this.retryAt = this.o.now() + pause;
    this.o.log(`outbox: ${this.names().length} message(s) wait for the hub (${why}), next try in ${Math.round(pause / 1000)}s`);
  }

  drop(row, why) {
    this.remove(row.name);
    this.o.log(`outbox: gave up on a message to ${row.payload.to} from ${new Date(row.at).toISOString()}, ${why}: ${String(row.payload.text).slice(0, 200)}`);
  }

  write({ name, payload, sent, broken, json }) {
    const path = join(this.o.dir, name);
    const temp = `${path}.${process.pid}.tmp`;
    try {
      mkdirSync(this.o.dir, { recursive: true, mode: 0o700 });
      writeFileSync(temp, JSON.stringify({ payload, sent, broken, json }), { mode: 0o600 });
      renameSync(temp, path);
      return true;
    } catch (error) {
      discard(temp);
      this.o.log(`outbox: could not write ${path}: ${error.message}`);
      return false;
    }
  }

  remove(name) { rmSync(join(this.o.dir, name), { force: true }); }
}

export const createOutbox = options => new Outbox(options);

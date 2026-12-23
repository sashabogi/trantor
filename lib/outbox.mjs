// Messages of one runner that the hub has not confirmed. On disk before the first try, then sent with the
// same requestId until the hub answers, so a lost answer or a killed runner neither loses nor doubles one.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// The hub remembers an id for 48 hours and 500 ids per sender (hub/request-ids.mjs). Stay below both.
export const OUTBOX_AGE_MS = 24 * 60 * 60 * 1000;
export const OUTBOX_MAX = 200;
const PAUSE_MS = 5000;
const PAUSE_MAX_MS = 60_000;
const LATE_MS = 2 * 60_000;
const BROKEN_TRIES = 10;   // a 500 that repeats is about this message, not about a busy hub

const unanswered = status => !status || status === 429 || status >= 500;

function readRows(file) {
  try {
    const rows = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(rows) ? rows.filter(row => row?.id && row.payload) : [];
  } catch { return []; }
}

class Outbox {
  /// send answers { status, json } and throws when there is no answer.
  /// delivered(payload, json) runs for every message the hub took, also a late one.
  constructor(options) {
    this.o = { log: () => {}, delivered: () => {}, now: Date.now, maxAgeMs: OUTBOX_AGE_MS, max: OUTBOX_MAX, ...options };
    this.rows = readRows(this.o.file);
    this.tries = 0;
    this.retryAt = 0;
    this.last = Promise.resolve();
  }

  owes() { return this.rows.length > 0; }

  dueIn() { return Math.max(0, this.retryAt - this.o.now()); }

  /// Never throws. The hub's answer, or status 0 when the message is kept for later.
  async post(payload) {
    const row = { id: randomUUID(), at: this.o.now(), payload };
    this.rows.push(row);
    if (this.rows.length > this.o.max) this.drop(this.rows[0], `more than ${this.o.max} are waiting`);
    this.save();
    await this.pass();
    return row.answer || { status: 0, json: null };
  }

  /// From the runner's main loop. Does nothing until the pause is over.
  async retry() { if (this.owes() && !this.dueIn()) await this.pass(); }

  pass() {
    this.last = this.last.then(() => this.sendAll()).catch(error => this.o.log(`outbox: ${error.stack || error}`));
    return this.last;
  }

  // Oldest first. A message never overtakes an older one to the same reader: "parked" after "recovered"
  // would tell them the opposite of what is true.
  async sendAll() {
    for (const row of [...this.rows]) {
      if (this.o.now() - row.at > this.o.maxAgeMs) this.drop(row, "too old");
    }
    const held = new Set();
    let why = "";
    for (const row of [...this.rows]) {
      if (held.has(row.payload.to)) continue;
      const answer = await this.o.send(this.wire(row)).catch(error => ({ status: 0, json: null, error: error.message }));
      if (!unanswered(answer.status)) { this.settle(row, answer); continue; }
      why = answer.json?.error || answer.error || `status ${answer.status}`;
      if (answer.status === 500) row.broken = (row.broken || 0) + 1;
      if (row.broken >= BROKEN_TRIES) { this.drop(row, `the hub fails on it: ${why}`); continue; }
      if (!answer.status || answer.status === 429) break;
      held.add(row.payload.to);
    }
    this.pace(why);
    this.save();
  }

  wire({ id, at, payload }) {
    const late = this.o.now() - at > LATE_MS ? `\n(written ${new Date(at).toISOString()}, delivered late)` : "";
    return { ...payload, text: payload.text + late, requestId: id };
  }

  settle(row, answer) {
    row.answer = answer;
    this.rows = this.rows.filter(other => other !== row);
    this.save();
    if (answer.status < 300) this.o.delivered(row.payload, answer.json);
    else this.o.log(`outbox: the hub refused a message to ${row.payload.to}: ${answer.json?.error || answer.status}`);
  }

  pace(why) {
    if (!this.owes()) { this.tries = 0; this.retryAt = 0; return; }
    const pause = Math.min(PAUSE_MS * 2 ** this.tries++, PAUSE_MAX_MS);
    this.retryAt = this.o.now() + pause;
    this.o.log(`outbox: ${this.rows.length} message(s) wait for the hub (${why}), next try in ${Math.round(pause / 1000)}s`);
  }

  drop(row, why) {
    this.rows = this.rows.filter(other => other !== row);
    this.o.log(`outbox: gave up on a message to ${row.payload.to} from ${new Date(row.at).toISOString()}, ${why}: ${String(row.payload.text).slice(0, 200)}`);
  }

  save() {
    try {
      if (!this.rows.length) return rmSync(this.o.file, { force: true });
      mkdirSync(dirname(this.o.file), { recursive: true });
      const temp = `${this.o.file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(this.rows), { mode: 0o600 });
      renameSync(temp, this.o.file);
    } catch (error) { this.o.log(`outbox: could not write ${this.o.file}: ${error.message}`); }
  }
}

export const createOutbox = options => new Outbox(options);

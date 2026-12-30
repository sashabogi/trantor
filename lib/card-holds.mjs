// #19011: contracts the hub would not let this seat ask about, mostly because the card belongs to somebody else.
// They wait here without a model turn until the card is assigned, the sender writes again or the contract ends.
import { OWED_TTL_MS, owedDropReason } from "./owed-queue.mjs";
import { servedContractCard } from "./turn-policy.mjs";

// The answers of the hub that are the same next time; a busy or restarting one is asked again instead.
const LASTING = new Set([400, 403, 404, 409]);
export const lastingRefusal = error => LASTING.has(error?.status);

const CHECK_MAX_MS = 120_000;   // an assigned card starts at most this much later

/// `readCard(id)` answers the card, or null when it cannot be read. `save(rows)` runs after every change.
export class CardHolds {
  constructor({ session, readCard, save, waits, saved = [], ttlMs = OWED_TTL_MS, now = Date.now }) {
    Object.assign(this, { session, readCard, save, waits, ttlMs, now, rows: saved });
  }

  has(message) { return this.rows.some(row => row.waiting && row.ids.includes(message.id)); }

  free(messages) { return messages.filter(m => !this.has(m)); }

  get waiting() { return this.rows.filter(row => row.waiting); }

  /// The messages that wait with this card: those that name it, and the sender's that name none.
  about({ card, to }, messages) {
    return messages.filter(m => {
      const named = servedContractCard([m], { session: this.session });
      return named === card || (!named && m.from === to);
    });
  }

  /// Answers the messages whose sender has not been told yet.
  add({ card, to, messages, foreign }) {
    let row = this.rows.find(r => r.card === card);
    if (!row) this.rows.push(row = { card, ids: [], told: [], tries: 0 });
    const own = this.about({ card, to }, messages);
    const ids = (own.length ? own : messages).map(m => m.id);
    Object.assign(row, { to, foreign, waiting: true, ids: [...new Set([...row.ids, ...ids])] });
    this.later(row);
    this.save(this.rows);
    return ids.filter(id => !row.told.includes(id));
  }

  told(card, ids, notice) {
    const row = this.rows.find(r => r.card === card);
    row.told.push(...ids);
    row.notice = notice || row.notice || 0;
    this.save(this.rows);
  }

  later(row) {
    row.nextAt = this.now() + Math.min(CHECK_MAX_MS, this.waits[Math.min(row.tries++, this.waits.length - 1)]);
  }

  /// News from a sender ends the wait, so the next turn takes it together with the contract.
  heard(messages) {
    for (const row of this.waiting) {
      if (!messages.some(m => m.to === this.session && ((row.notice && Number(m.re) === row.notice) || this.about(row, [m]).length))) continue;
      row.waiting = false;
      this.save(this.rows);
    }
  }

  dueAt() { return Math.min(...this.waiting.map(row => row.nextAt)); }

  /// Looks at each card whose time has come. A contract that ended is let go too: the queue drops it and says why.
  /// Answers the cards that were looked at and still belong to somebody else.
  async check(pending) {
    const still = [];
    for (const row of this.waiting.filter(r => r.nextAt <= this.now())) {
      const task = row.foreign ? await this.readCard(row.card) : null;
      const over = pending.filter(m => row.ids.includes(m.id))
        .every(m => owedDropReason(m, null, { session: this.session, nowMs: this.now(), ttlMs: this.ttlMs }));
      if (!row.foreign || over || task?.assignee === this.session || task?.status === "done") row.waiting = false;
      else { this.later(row); still.push(row.card); }
      this.save(this.rows);
    }
    return still;
  }

  /// Forgets what left the queue. True when the last wait ended that way.
  keep(pending) {
    const before = this.waiting.length, queued = new Set(pending.map(m => m.id));
    if (this.rows.every(row => row.ids.every(id => queued.has(id)))) return false;
    this.rows = this.rows.map(row => ({ ...row, ids: row.ids.filter(id => queued.has(id)) })).filter(row => row.ids.length);
    this.save(this.rows);
    return before > 0 && !this.waiting.length;
  }
}

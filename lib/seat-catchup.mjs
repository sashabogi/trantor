// #17932: a seat name can work without its record: under an older release, or on another machine. The hub then knows
// more than the record. This finds what the seat was handed since the record's position and has already finished.

// Only the runner's own mark counts: `done` on its receipt. No tool of the model can send a receipt, so the words in one are
// the runner's too, and a release before that mark is known by how it opened the report of a clean turn.
// Whatever else a message says, the contract is still owed: a repeat is the smaller harm.
const finishes = (receipt, session) => receipt.done === true || String(receipt.text || "").startsWith(`✅ done on ${session} (exit 0, `);
const STARTED = /^\S+ reporting — /;
const at = m => Math.max(Number(m.id) || 0, Number(m.transferSeq) || 0);

/// Null when the hub has nothing under that name or does not show it to this seat. Anything else that goes wrong throws,
/// and the caller asks again.
async function told(api, path, hidden = [403, 404]) {
  try { return await api(path); }
  catch (error) { if (hidden.includes(error.status)) return null; throw error; }
}

const handedUpTo = async (api, session) =>
  Number((await told(api, `/peer?session=${encodeURIComponent(session)}`, [404]))?.deliveredUpTo) || 0;

async function ledgerOf(api, sender, session, since) {
  const answer = await told(api, `/contracts?session=${encodeURIComponent(sender)}&windowMs=${since}`);
  const rows = ["contracts", "abandonedContracts", "supersededContracts"].flatMap(key => answer?.[key] || []).filter(row => row.to === session);
  return { rows, done: rows.filter(({ id, answer }) => answer?.kind === "receipt" && answer.re === id && finishes(answer, session)).map(row => ({ to: sender, id: row.id, covers: [], ts: row.answer.ts })) };
}

// The seat's own receipts, which it may read also when a sender's ledger is closed to it. An older hub does
// not say which message a receipt answers, so there the ledger is all there is.
const receiptsIn = (events, session) => events.filter(e => e.re && finishes(e, session))
  .map(e => ({ to: e.toSession, id: e.re, covers: e.covers || [], ts: e.ts }));

// A runner answers only the newest message of each sender in a turn, and an older release does not name the others. One of
// those was in that turn, or in one before, when the runner was already up as it was sent. Before that start nobody may
// ever have seen it.
function coveredBy(done, message, starts) {
  const start = Math.max(...starts.filter(ts => ts <= done.ts));
  return done.id > message.id && Number.isFinite(start) && start < message.ts;
}

/// `ids`: what this seat already finished, among `queue` and what the hub handed out after `cursor`. `emptied`: an older
/// runner on this machine went on from this position and left an empty queue, so what came before its receipts is done.
/// It was the first to start after message `startId`. A later start may be another machine that began at the newest message.
/// `upTo`: how far the hub had handed messages to this name before this start.
export async function finishedSince({ api, session, cursor, queue = [], emptied = false, startId = 0, now = Date.now() }) {
  const upTo = await handedUpTo(api, session);
  const inbox = upTo > cursor ? await told(api, `/inbox?session=${encodeURIComponent(session)}&since=${cursor}&peek=1`) : null;
  const handed = (inbox?.messages || []).filter(m => at(m) <= upTo && m.from !== session);
  const asked = [...queue, ...handed].filter(m => m.to === session && m.from && m.from !== session && !m.from.startsWith("hub:"));
  const oldest = Math.min(now, ...asked.map(m => Number(m.ts) || 0));
  if (!asked.length && !handed.length) return { upTo, ids: [] };
  const rows = [], done = [];
  for (const sender of new Set(asked.map(m => m.from))) {
    const ledger = await ledgerOf(api, sender, session, now - oldest + 60_000);
    rows.push(...ledger.rows);
    done.push(...ledger.done);
  }
  const log = await told(api, `/events?by=${encodeURIComponent(session)}&type=message&limit=2000`);
  const events = log?.events || [];
  done.push(...receiptsIn(events, session));
  const started = events.filter(e => STARTED.test(e.text || ""));
  const starts = started.map(e => e.ts);
  const sure = emptied && startId > 0 && !!log;
  const second = started.filter(e => e.msgId > startId)[1]?.ts ?? Infinity;

  const exact = m => done.some(d => d.id === m.id || d.covers.includes(m.id));
  const covered = m => done.some(d => d.to === m.from && (sure && d.ts < second ? d.id > m.id : coveredBy(d, m, starts)));
  const open = m => rows.some(row => row.id === m.id);
  return { upTo, ids: [...queue.filter(exact), ...handed.filter(m => exact(m) || covered(m) || (sure && second === Infinity && !open(m)))].map(m => m.id) };
}

/// Where a seat without a position starts: at the hub's newest message, or, when its record was lost, after the last
/// message it was handed. Throws when the hub gives no position, since 0 would mean the whole history.
export async function firstPosition({ api, session, lost = false }) {
  const handed = lost ? await handedUpTo(api, session) : 0;
  if (handed > 0) return handed;
  const { cursor } = await api(`/inbox?session=${encodeURIComponent(session)}&since=0`);
  if (!Number.isFinite(cursor)) throw new Error("the hub named no position");
  return cursor;
}

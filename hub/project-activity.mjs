import { createHash } from 'node:crypto';

const TURN_CAP = 40;
// Sort object keys so a transport's JSON key order cannot make an unchanged turn look new.
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  }
  return value;
}
const fingerprint = turn => createHash('sha256').update(JSON.stringify(stable({ role: turn.role, blocks: turn.blocks }))).digest('base64').slice(0, 12);

// Only hashes of the retained window survive restarts, never the conversation itself.
export function recordChatActivity(state, project, session, turns, at) {
  state.projectMeta ||= {};
  if (!state.projectMeta[project]?.chatActivity && !turns.length) return false;
  const meta = state.projectMeta[project] ||= {};
  const baseline = !meta.chatActivity;
  let changed = baseline;
  const activity = meta.chatActivity ||= { at: 0, session, turns: {}, prior: [], high: -1 };
  // Trim older saved formats as well, retaining the newest indices rather than an index range.
  const kept = Object.keys(activity.turns).map(Number).sort((a, b) => b - a).slice(0, TURN_CAP);
  const compact = Object.fromEntries(kept.map(idx => [idx, activity.turns[idx].slice(0, 12)]));
  const priorHashes = [...new Set(activity.prior.map(hash => hash.slice(0, 12)))].slice(0, TURN_CAP);
  if (JSON.stringify(compact) !== JSON.stringify(activity.turns) || JSON.stringify(priorHashes) !== JSON.stringify(activity.prior)) changed = true;
  activity.turns = compact;
  activity.prior = priorHashes;
  if (activity.session !== session) {
    changed = true;
    activity.prior = [...new Set([...kept.map(idx => compact[idx]), ...activity.prior])].slice(0, TURN_CAP);
    activity.session = session;
    activity.turns = {};
    activity.high = -1;
  }
  // The transcript's own times tell how old a quiet conversation is, also at first sight and after a restart.
  const said = Math.max(0, ...turns.map(turn => turn.ts > 0 && turn.ts <= at ? turn.ts : 0));
  if (said > activity.at) { activity.at = said; changed = true; }
  const oldHigh = activity.high;
  const prior = new Set(activity.prior);
  const incoming = new Map(turns.map(turn => [turn.idx, turn]));
  const eligible = [...incoming.keys()].filter(idx => idx > oldHigh || Object.hasOwn(activity.turns, idx));
  const indices = [...new Set([...Object.keys(activity.turns).map(Number), ...eligible])]
    .sort((a, b) => b - a).slice(0, TURN_CAP);
  for (const idx of indices) {
    const turn = incoming.get(idx);
    if (!turn) continue;
    const previous = activity.turns[idx];
    if (previous === undefined && idx <= oldHigh) continue;
    const hash = fingerprint(turn);
    if (!baseline && previous !== hash && (previous !== undefined || !prior.has(hash))) activity.at = Math.max(activity.at, at);
    if (previous !== hash) changed = true;
    activity.turns[idx] = hash;
  }
  for (const idx of Object.keys(activity.turns)) {
    if (!indices.includes(Number(idx))) delete activity.turns[idx];
  }
  if (indices.length && indices[0] > activity.high) { activity.high = indices[0]; changed = true; }
  return changed;
}

// A trailing write preserves the last streamed turn when the conversation becomes quiet.
export function createChatActivityRecorder({ state, markDirty, now = Date.now, schedule = setTimeout, cancel = clearTimeout }) {
  const writes = new Map();
  function record(project, session, turns) {
    const at = now();
    if (!recordChatActivity(state, project, session, turns, at)) return;
    let write = writes.get(project);
    if (!write) { write = { at: -Infinity, timer: null }; writes.set(project, write); }
    const flush = () => { write.at = now(); write.timer = null; markDirty(); };
    const remaining = 60_000 - (at - write.at);
    if (remaining <= 0) {
      if (write.timer !== null) cancel(write.timer);
      flush();
    } else if (write.timer === null) {
      write.timer = schedule(flush, remaining);
      write.timer?.unref?.();
    }
  }
  function forget(project) {
    const write = writes.get(project);
    if (write?.timer != null) cancel(write.timer);
    writes.delete(project);
  }
  return { record, forget };
}

export function cardActivityAt(card) {
  // Legacy cards have history but no project watermark; same-status history entries are notes.
  return (card.history || []).reduce((at, row) => row.to && row.to !== row.from ? Math.max(at, row.ts || 0) : at, card.history?.length ? 0 : card.ts || 0);
}

export function projectActivityAt(state, project) {
  const meta = state.projectMeta[project];
  return Math.max(meta?.chatActivity?.at || 0, meta?.cardActiveAt || 0);
}

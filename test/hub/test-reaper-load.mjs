import '../isolate-bus.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
const { createReaper } = await import(process.env.TRANTOR_REAPER_MODULE || new URL('../../hub/reaper.mjs', import.meta.url).href);

// Wall time measures the machine: a busy one stretches any piece past the limit (#19109). This clock
// moves only when the reaper reads a card, a message or a note, 1 µs each, so a piece's length is the
// work done between two breaths, the same on every machine.
const READ_MS = 0.001;
let worked = 0;
const counted = list => new Proxy(list, { get(target, key) {
  if (key !== 'length') worked += READ_MS;
  return target[key];
} });
class Note {
  #text;
  constructor(text) { this.#text = text; this.ts = 1; }
  get text() { worked += READ_MS; return this.#text; }
}

// Old finished commits are essential: the prior minute-job fixture omitted them.
test('reaper slices testing and unmerged reminders on a retained board', async t => {
  const at = 10 * 86400000, phases = {}, alerts = [];
  let stalls = 0, pieces = 0;
  const state = { messages: [], projectMeta: {}, contractReap: {}, peers: {}, tasks: [] };
  // One card in 61 is testing: each makes the reaper look through the whole board, so more only take longer.
  for (let i = 0; i < 9000; i++) state.tasks.push({ id: i + 1, project: `p${i % 3}`,
    status: i % 61 === 0 ? 'testing' : 'done', source: 'capture', ts: 1, history: [],
    log: Array.from({ length: 40 }, (_, j) => new Note(`Note ${i}/${j} ` + 'x'.repeat(1024))) });
  for (let i = 0; i < 3; i++) state.peers[`lead:p${i}`] = { project: `p${i}`, kind: 'orch', lastSeen: at };
  for (let i = 0; i < 12; i++) state.peers[`seat-${i}:p${i % 3}`] = { project: `p${i % 3}`, lastSeen: at,
    unmerged: { project: `p${i % 3}`, commits: Array.from({ length: 10 }, (_, j) => ({
      sha: (i * 10 + j + 1).toString(16).padStart(40, '0'), cards: [], finished: true, committedAt: 1 })) } };
  state.messages = Array.from({ length: 5000 }, (_, i) => ({ id: i + 1, ts: 1, from: 'seat:p0', to: 'lead:p0', text: 'Synthetic report', project: 'p0' }));
  state.tasks = counted(state.tasks);
  state.messages = counted(state.messages);
  const ctx = { state, now: () => at, ONLINE_MS: 300000, REAP_INTERVAL_MS: 60000,
    diagnostics: { recordStep() {}, recordDuration(name, ms) { pieces++; if (ms > 500) stalls++; phases[name] = Math.max(phases[name] || 0, ms); } },
    hubSend: (...args) => alerts.push(args), markDirty() {}, sweepPresence() {} };
  const reaper = createReaper(ctx);
  try {
    const start = Date.now();
    t.mock.method(performance, 'now', () => worked);
    await reaper.maintenance.reapStaleCards();
    const elapsed = Date.now() - start;
    const maxPieceMs = Math.max(...Object.values(phases));
    console.log(JSON.stringify({ cards: 9000, notesPerCard: 40, noteBytes: 1024, messages: 5000, unmerged: 120, elapsed, workMs: worked, pieces, maxPieceMs, stallsPerTick: stalls, phases, alerts: alerts.length }));
    assert.equal(alerts.length, 15);
    await reaper.maintenance.reapStaleCards();
    assert.equal(alerts.length, 15, 'unchanged reminders stay deduplicated');
    assert.ok(worked > 1000, `the clock saw only ${worked}ms of work`);
    if (!process.env.TRANTOR_REAPER_BASELINE) assert.ok(maxPieceMs <= 25, `longest piece ${maxPieceMs}ms of counted work`);
  } finally { reaper.stop(); }
});

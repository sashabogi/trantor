import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordCardVerdict, projectCardVerdicts } from '../../lib/card-acceptance.mjs';
import { aggregateFitness, formatFitness } from '../../lib/fitness.mjs';
import { routeCards } from '../../hub/routes/cards.mjs';
import { taskExtra, taskFromRow } from '../../lib/store-pg.mjs';
import { routeInsights } from '../../hub/routes/insights.mjs';

const now = Date.now();
const sha = 'a'.repeat(40);
const card = () => ({ id: 14891, project: 'trantor', revision: 3, status: 'testing', drill: 'Observe the result' });
const row = (id, extra = {}) => ({ ts: now - 1000, attempt: {
  id, card: 14891, project: 'trantor', cardRevision: 3, commit: sha,
  seat: 'worker:trantor', start: new Date(now - 2000).toISOString(), end: new Date(now - 1000).toISOString(),
  outcome: 'completed', contract: 'lean', clockProfile: 'patient', ...extra,
} });
const judge = (over = {}) => recordCardVerdict({ card: card(),
  move: { status: 'done', note: `Drill passed; verified at ${sha}` },
  rows: [row('latest')], verifier: 'reviewer:trantor', atMs: now, ...over });

test('only latest matching attempt is judged, and persistence replays the verdict', () => {
  const rows = [row('older', { end: new Date(now - 1500).toISOString() }), row('latest'), row('different', { commit: 'b'.repeat(40) })];
  const verdict = judge({ rows });
  assert.equal(verdict.acceptance.attemptId, 'latest');
  const saved = JSON.parse(JSON.stringify({ ...card(), attemptVerdicts: [verdict] }));
  const projection = projectCardVerdicts(rows, [saved]);
  const report = aggregateFitness(projection.rows.map(r => r.attempt), { nowMs: now });
  assert.equal(report.samples, 1);
  assert.equal(report.pending, 2);
  assert.equal(report.rows[0].contract, 'lean');
  assert.equal(report.rows[0].clockProfile, 'patient');
  assert.match(formatFitness(report), /clockProfile/);
});

test('missing SHA/revision, mismatches, producer and unsigned decisions remain unbound', () => {
  for (const over of [
    { card: { ...card(), revision: undefined } },
    { rows: [row('a', { cardRevision: undefined })] },
    { rows: [row('a', { cardRevision: 4 })] },
    { rows: [row('a', { commit: '' })] },
    { move: { status: 'done', note: 'Passed' } },
    { verifier: 'worker:trantor' }, { verifier: '' },
    { rows: [{ ...row('a'), executionAttemptId: 'managed' }] },
    { rows: [row('future', { end: new Date(now + 1000).toISOString() })] },
  ]) {
    const v = judge(over);
    assert.equal(v.acceptance, null);
    assert.equal(v.reason, 'no bound attempt');
  }
});

test('bounce rejects the same attempt while preserving the earlier decision', () => {
  const pass = judge();
  const c = { ...card(), status: 'done', attemptVerdicts: [pass] };
  const bounce = judge({ card: c, move: { status: 'doing', note: 'Drill regressed' },
    rows: [row('latest'), row('newer', { end: new Date(now - 100).toISOString() })] });
  assert.equal(bounce.acceptance.attemptId, 'latest');
  assert.equal(bounce.acceptance.result, 'fail');
  assert.equal(pass.acceptance.result, 'pass');
  const p = projectCardVerdicts([row('latest')], [{ ...c, attemptVerdicts: [pass, bounce] }]);
  const report = aggregateFitness(p.rows.map(r => r.attempt), { nowMs: now });
  assert.equal(report.cards[0].failures, 1);
  assert.equal(report.cards[0].status, 'failed');
});

test('unmatched decisions stay unbound even if telemetry arrives later', () => {
  const v = judge({ rows: [] });
  const projection = projectCardVerdicts([row('late')], [{ ...card(), attemptVerdicts: [v] }]);
  assert.equal(projection.rows[0].attempt.acceptance, undefined);
  const report = aggregateFitness(projection.rows.map(r => r.attempt), projection);
  assert.equal(report.unboundVerdicts, 1);
  assert.match(formatFitness(report), /1 unbound verdict/);
});

test('contract and clock profiles do not pool their judged samples together', () => {
  const a = { ...row('latest').attempt, acceptance: judge().acceptance };
  const attempts = Array.from({ length: 5 }, () => a);
  attempts.push({ ...a, contract: 'full' }, { ...a, clockProfile: 'fast' });
  const report = aggregateFitness(attempts, { nowMs: now });
  assert.equal(report.rows.length, 3);
  assert.equal(report.rows.find(r => r.contract === 'full').poolLevel, 'prior');
  assert.equal(report.rows.find(r => r.clockProfile === 'fast').poolLevel, 'prior');
});

test('card route persists verdict and both telemetry projections expose it', async () => {
  const c = card();
  const state = { tasks: [c] };
  let status;
  await routeCards({ req: { method: 'POST' }, res: {}, q: {}, P: '/task/update',
    auth: { identity: { name: 'reviewer:trantor' } }, ctx: {
      state, body: async () => ({ id: c.id, status: 'done', note: `verified at ${sha}` }),
      crossProjectGuard: () => ({ ok: true }), copyTask: t => t, stripNulText: s => s,
      hasDrillLine: () => true, now: () => now, appendTaskNote: () => {},
      appendCardEvent: () => {}, markDirty: () => {},
      turnTelemetry: { readRows: () => [row('latest')] },
      json: (_res, code) => { status = code; return true; },
    } });
  assert.equal(status, 200);
  assert.equal(c.attemptVerdicts[0].acceptance.attemptId, 'latest');
  for (const version of [undefined, '2']) {
    let result;
    await routeInsights({ req: { method: 'GET' }, res: {}, q: { version }, P: '/telemetry/attempts', auth: {}, ctx: {
      state, turnTelemetry: { readRows: () => [row('latest')] }, filterReadable: (_auth, values) => values,
      json: (_res, _code, value) => { result = value; return true; },
    } });
    assert.equal(result.unboundVerdicts, 0);
    assert.equal(version ? result.attempts[0].verification.status : result.attempts[0].acceptance.result,
      version ? 'accepted' : 'pass');
  }
});


test('SQL task extra round-trip preserves bound and unbound verdicts', () => {
  const c = { ...card(), attemptVerdicts: [judge(), judge({ rows: [] })] };
  const saved = taskFromRow({ id: c.id, project: c.project, status: c.status,
    extra: JSON.parse(JSON.stringify(taskExtra(c))) });
  assert.deepEqual(saved.attemptVerdicts, c.attemptVerdicts);
  assert.equal(projectCardVerdicts([row('latest')], [saved]).unboundVerdicts, 1);
});

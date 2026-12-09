import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { routeCards } from '../../hub/routes/cards.mjs';
import { routeInsights } from '../../hub/routes/insights.mjs';
import { aggregateFitness } from '../../lib/fitness.mjs';

const runner = readFileSync(new URL('../../bin/crew-runner.mjs', import.meta.url), 'utf8');
const sha = 'a'.repeat(40);
const now = Date.now();

async function emittedAttempt(task, contract, unavailable = false) {
  const sandbox = { sessionCard: task.id, PROJ: 'trantor', opts: {},
    api: async () => ({ task: unavailable ? null : task }), CONTRACT: contract,
    CLOCKS: { turnMaxMs: 600000, ceilingMs: 1200000, watchdogMs: 300000 },
    SESSION: 'worker:trantor', t0: now - 2000, endedAt: now - 1000, TURN: 1,
    DRIVER: 'codex', actualModel: 'gpt-5.5', turnEffort: { effort: 'high' },
    effortName: value => value, providerForModel: () => 'openai', MACHINE_LABEL: 'test',
    headAfter: sha, newCommit: false, finalOutcome: 'completed', failureReason: '',
    isInfraFailure: () => false, tokens: 42, telemetryRow: {},
  };
  const snapshot = runner.slice(runner.indexOf('  let cardStatusBefore ='), runner.indexOf('  // #9778: the docker snapshot'));
  const emission = runner.slice(runner.indexOf('    telemetryRow.attempt = {'), runner.indexOf('\n  if (usage) telemetryRow.usage'));
  const tags = runner.slice(runner.indexOf('ATTEMPT_TAGS = { contract:'), runner.indexOf('const TURN_MAX_MS ='));
  const revision = runner.split('\n').find(line => line.includes('telemetryRow.attempt.cardRevision ='));
  const enrichment = runner.split('\n').find(line => line.includes('row.attempt = { ...row.attempt'));
  return vm.runInNewContext(`(async () => { let ATTEMPT_TAGS; ${tags} ${snapshot}\n${emission.slice(0, emission.lastIndexOf('\n  }'))}\n${revision} const row = telemetryRow; ${enrichment} return row.attempt; })()`, sandbox);
}

function hub() {
  const state = { tasks: [], taskSeq: 0 };
  const rows = [];
  let response;
  const ctx = {
    state, touch: () => {}, now: () => now, canon: value => value, copyTask: value => value,
    crossProjectGuard: () => ({ ok: true }), stripNulText: value => value,
    hasDrillLine: () => true, cleanDrill: value => value, cleanChecklist: () => null,
    appendTaskNote: () => {}, appendCardEvent: () => {}, markDirty: () => {}, trimTasks: () => {},
    AUTH_MODE: 'enforce', scopeAllows: () => true, filterReadable: (_auth, values) => values,
    turnTelemetry: { readRows: () => rows, append: async values => {
      rows.push(...values); return { stored: values.length, duplicates: 0 };
    } },
    json: (_res, code, value) => { response = { code, ...value }; return true; },
  };
  return { state, async request(path, body, name = 'reviewer:trantor') {
    ctx.body = async () => body;
    const args = { req: { method: body ? 'POST' : 'GET' }, res: {}, P: path, q: {},
      auth: { identity: { name } }, ctx };
    await (path.startsWith('/task') ? routeCards(args) : routeInsights(args));
    assert.equal(response.code, 200);
    return response;
  } };
}

for (const legacy of [false, true]) {
  for (const contract of ['lean', 'full']) {
    test(`${legacy ? 'legacy' : 'new'} ordinary card binds emitted ${contract} attempt through hub`, async () => {
      const h = hub();
      const { task } = await h.request('/task', { title: 'Ordinary card', project: 'trantor', drill: 'Observe artifact' });
      assert.equal(task.revision, 0);
      if (legacy) delete task.revision;
      const attempt = await emittedAttempt(task, contract);
      assert.equal(attempt.cardRevision, 0);
      assert.equal(attempt.commit, sha);
      await h.request('/task/update', { id: task.id, status: 'doing' }, 'worker:trantor');
      await h.request('/task/update', { id: task.id, status: 'testing', note: `verified at ${sha}` }, 'worker:trantor');
      const result = await h.request('/telemetry/turns', { rows: [{
        id: '1'.repeat(32), v: 1, ts: now - 1000, persona: 'worker', agent: 'codex',
        project: 'trantor', machine: 'test', turn: 1, trigger: 'contract', card: task.id,
        model: 'gpt-5.5', duration_ms: 1000, tokens: 42, exit: 0, effExit: 0,
        outcome: 'completed', verdict: 'done', attempt,
      }] }, 'worker:trantor');
      assert.equal(result.stored, 1);
      await h.request('/task/update', { id: task.id, status: 'done', note: `verified at ${sha}` });
      assert.equal(task.history.at(-1).cardRevision, 0);
      const telemetry = await h.request('/telemetry/attempts');
      assert.equal(telemetry.unboundVerdicts, 0);
      assert.equal(telemetry.attempts[0].acceptance.attemptId, attempt.id);
      const fitness = aggregateFitness(telemetry.attempts, { nowMs: now });
      assert.equal(fitness.samples, 1);
      assert.equal(fitness.rows[0].contract, contract);
      assert.equal(fitness.rows[0].clockProfile, 'turn=600000;ceiling=1200000;watchdog=300000');
    });
  }
}

test('runner captures explicit starting revision and leaves unavailable cards unbound', async () => {
  assert.equal((await emittedAttempt({ id: 4, revision: 7 }, 'lean')).cardRevision, 7);
  assert.equal((await emittedAttempt({ id: 4, cardRevision: 3 }, 'full')).cardRevision, 3);
  assert.equal((await emittedAttempt({ id: 4 }, 'full', true)).cardRevision, undefined);
});

for (const mismatch of ['revision', 'sha', 'producer']) {
  test(`hub leaves ${mismatch} mismatch unbound`, async () => {
    const h = hub();
    const { task } = await h.request('/task', { title: 'Ordinary card', project: 'trantor' });
    const attempt = await emittedAttempt(task, 'lean');
    if (mismatch === 'revision') task.revision = 1;
    await h.request('/telemetry/turns', { rows: [{
      id: '2'.repeat(32), v: 1, ts: now - 1000, persona: 'worker', agent: 'codex',
      project: 'trantor', machine: 'test', turn: 1, trigger: 'contract', card: task.id,
      model: 'gpt-5.5', duration_ms: 1000, tokens: 42, exit: 0, effExit: 0,
      outcome: 'completed', verdict: 'done', attempt,
    }] }, 'worker:trantor');
    await h.request('/task/update', { id: task.id, status: 'done',
      note: `verified at ${mismatch === 'sha' ? 'b'.repeat(40) : sha}` },
    mismatch === 'producer' ? 'worker:trantor' : 'reviewer:trantor');
    const telemetry = await h.request('/telemetry/attempts');
    assert.equal(telemetry.unboundVerdicts, 1);
    assert.equal(aggregateFitness(telemetry.attempts, { nowMs: now }).samples, 0);
  });
}

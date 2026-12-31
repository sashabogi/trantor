import test from 'node:test';
import { restorePark, reviewQuotaPark } from '../../lib/runner-park.mjs';
import assert from 'node:assert/strict';
import { chooseQuotaContinuation } from '../../lib/quota-continuation.mjs';
import { resolveAutonomy, DEFAULTS } from '../../lib/autonomy.mjs';
import { createRunnerContext, RUNNER_SOURCE } from './runner-globals.mjs';
import { runInContext } from 'node:vm';

const now = 1800000000000;
const seat = { persona: 'kimi-1', agent: 'kimi', provider: 'kimi', subject: 's-one', model: 'kimi-k2', machine: 'studio-mac', difficulty: 'medium', project: 'drill' };
const quota = (machine, provider = 'kimi', extra = {}) => ({ provider, machine, ok: true, ageMs: 100, kind: 'quota', remainingPct: 80, ...extra });
const machines = ['studio-mac', 'linuxbox'].map(machine => ({ machine, ageMs: 100, stale: false }));
const fitness = { rows: [{ provider: 'moonshot', model: 'kimi-k2', difficulty: 'medium', probability: .8 },
  { provider: 'zai-coding-plan', model: 'zai-coding-plan/glm-5', difficulty: 'medium', probability: .9 }] };
const capacity = rows => ({ ts: now, machines, budgets: { providers: rows } });
const choose = (rows, extra = {}) => chooseQuotaContinuation({ seat, capacity: capacity(rows), fitness, nowMs: now, ...extra });

test('another account on the same machine takes priority over machine and provider', () => {
  const cap = capacity([quota('studio-mac', 'kimi', { subject: 's-two' }), quota('linuxbox'), quota('studio-mac', 'zai')]);
  cap.seats = [{ subject: 's-two', machine: 'studio-mac', project: 'drill', online: true, phase: 'idle', model: seat.model, persona: 'kimi-2' }];
  const d = choose([], { capacity: cap });
  assert.equal(d.branch, 'account');
  assert.match(d.command, /--to-seat kimi-2/);
});
test('same provider on machine with measured headroom beats another provider', () => {
  const d = choose([quota('studio-mac', 'kimi', { remainingPct: 0, subject: 's-one' }), quota('linuxbox', 'kimi', { subject: 's-two' }), quota('studio-mac', 'zai')]);
  assert.equal(d.branch, 'machine');
  assert.equal(d.command, 'trantor swap kimi-1 kimi:kimi-k2 --keep-parked --machine linuxbox --difficulty medium');
});
test('mirrored allowance and the exhausted same-machine account are excluded', () => {
  assert.equal(choose([quota('studio-mac'), quota('linuxbox')]).branch, 'none');
  assert.equal(choose([quota('studio-mac', 'kimi', { subject: 's-one' })]).branch, 'none');
});
test('the same account on another machine is no way out, whatever its reading there says (#19040)', () => {
  const rows = [quota('studio-mac', 'kimi', { remainingPct: 0, subject: 's-one' }), quota('linuxbox', 'kimi', { remainingPct: 75, subject: 's-one' })];
  assert.equal(choose(rows).branch, 'none');
  assert.equal(choose([...rows, quota('studio-mac', 'zai')]).branch, 'provider');
});
test('different verified accounts may have equal allowances; API credit is not CLI quota', () => {
  assert.equal(choose([quota('studio-mac', 'kimi', { subject: 's-one' }), quota('linuxbox', 'kimi', { subject: 's-two' })]).branch, 'machine');
  assert.equal(choose([quota('linuxbox', 'moonshot', { kind: 'prepaid', remaining: 20 })]).branch, 'none');
});
test('another provider meets the difficulty fitness floor', () => {
  assert.equal(choose([quota('studio-mac', 'zai')]).branch, 'provider');
  for (const probability of [.79]) {
    assert.equal(choose([quota('studio-mac', 'zai')], { fitness: { rows: [fitness.rows[0], { ...fitness.rows[1], probability }] } }).branch, 'none');
  }
  assert.equal(choose([quota('studio-mac', 'zai')], { fitness: { rows: [] } }).branch, 'provider');
});
test('stale, unknown, signed-out, zero and expired window evidence never admits', () => {
  for (const extra of [{ ageMs: 2700001 }, { ageMs: null }, { ok: false }, { remainingPct: 0 },
    { remainingPct: null }, { windows: [{ usedPct: 1, ageMs: 2700001 }] }, { windows: [{ usedPct: 1, resetsAt: now - 1 }] }]) {
    assert.equal(choose([quota('linuxbox', 'kimi', extra)]).branch, 'none', JSON.stringify(extra));
  }
  assert.equal(choose([quota('linuxbox')], { nowMs: now + 400000 }).branch, 'none');
});
test('prepaid balances qualify and stale/full machines do not', () => {
  assert.equal(choose([quota('studio-mac', 'zai', { kind: 'prepaid', remainingPct: null, remaining: 2 })]).branch, 'provider');
  for (const extra of [{ stale: true }, { ageMs: null }, { maxSeats: 2, seatsOnline: 2 }]) {
    const cap = capacity([quota('linuxbox')]); cap.machines = [{ ...machines[1], ...extra }];
    assert.equal(choose([], { capacity: cap }).branch, 'none');
  }
});
test('auto-swap follows mode by default and supports explicit overrides', () => {
  const cfg = { defaults: DEFAULTS, projects: {} };
  assert.equal(resolveAutonomy('drill', cfg, { mode: 'orchestrator' }).autoSwap, true);
  for (const mode of ['mixed', 'developer']) assert.equal(resolveAutonomy('drill', cfg, { mode }).autoSwap, false);
  assert.equal(resolveAutonomy('drill', { ...cfg, projects: { drill: { autoSwap: false } } }, { mode: 'orchestrator' }).autoSwap, false);
});

const helper = RUNNER_SOURCE.slice(RUNNER_SOURCE.indexOf('async function continueExhaustedCard('), RUNNER_SOURCE.indexOf('// #7914: the park is over'));
function harness({ allowed = true, rows = [quota('linuxbox')], fail = false } = {}) {
  const calls = [], writes = [], commands = [];
  const context = createRunnerContext({}, {
    sessionCard: 42, parkState: { reason: 'exhausted', until: now + 60000 }, PERSONA: seat.persona,
    AGENT: seat.agent, MODEL: seat.model, MACHINE_LABEL: seat.machine, PROJ: 'drill', SESSION: 'kimi-1:drill', DIR: '/fixture',
    cachedAccountIdentity: { provider: 'kimi', subject: 's-one' },
    chooseQuotaContinuation: args => chooseQuotaContinuation({ ...args, fitness, nowMs: now }),
    aggregateFitness: () => fitness,
    api: async (path, body) => {
      calls.push({ path, body });
      if (path === '/capacity') return capacity(rows);
      if (path.includes('/git-policy')) return { mode: 'orchestrator' };
      if (path.startsWith('/card?')) return { task: { id: 42, assignee: 'kimi-1:drill', difficulty: 'medium' } };
      return { ok: true, attempts: [] };
    },
    outbox: { post: async body => { calls.push({ path: '/send', body }); } },
    mayAct: (action, project, opts) => { assert.equal(action, 'auto-swap'); assert.equal(opts.mode, 'orchestrator'); return allowed; },
    persistPark: () => writes.push(JSON.parse(JSON.stringify(context.parkState))),
    runCrewCommand: async args => { commands.push(args); if (fail) throw new Error('unavailable'); return { ok: true, to: 'kimi-2', moved: [10] }; },
    orchestratorTarget: async () => 'orch:drill', registerStatus: async () => {},
  });
  runInContext(helper, context);
  return { context, calls, writes, commands, run: () => runInContext('continueExhaustedCard([])', context) };
}
test('runner performs one swap and records/posts one decision per episode', async () => {
  const h = harness();
  assert.equal((await h.run()).ok, true);
  await h.run();
  assert.equal(h.commands.length, 1);
  assert.equal(h.calls.filter(c => c.path === '/send').length, 1);
  assert.equal(h.calls.filter(c => c.path === '/task/update').length, 1);
  assert.equal(h.writes.at(-1).continuation.status, 'moved');
});
test('autonomy off suggests exact command; no headroom parks; failed command never loops', async () => {
  for (const options of [{ allowed: false }, { rows: [] }, { fail: true }]) {
    const h = harness(options); await h.run(); await h.run();
    const messages = h.calls.filter(c => c.path === '/send');
    assert.equal(messages.length, 1);
    assert.match(messages[0].body.text, options.rows ? /no headroom anywhere; resumes at/ : /trantor swap kimi-1/);
    assert.equal(h.commands.length, options.fail ? 1 : 0);
  }
});
test('moved queue is removed and reset resumes idle without replaying the contract', async () => {
  const h = harness();
  const begin = RUNNER_SOURCE.indexOf('          if (moved?.ok) {');
  const end = RUNNER_SOURCE.indexOf('\n        // RUNNER_PARK_MAX_MS', begin);
  const cleanup = RUNNER_SOURCE.slice(begin, end).replace(/\n        }$/, '');
  Object.assign(h.context, { moved: { ok: true, moved: [10] }, pendingWake: [{ id: 10 }], pendingBcast: [], awaitingAsk: {}, sid: 'old',
    savePending: () => {}, retryAt: 1, deliveryFails: 1 });
  runInContext(cleanup, h.context);
  assert.equal(h.context.pendingWake.length, 0);
  assert.equal(h.context.sessionCard, 0);
  let unparks = 0;
  Object.assign(h.context, { parkState: { reason: 'exhausted', until: 1 }, unpark: async () => { unparks++; h.context.parkState = null; },
    reviewQuotaPark, balanceRows: async () => [], unansweredContracts: [], lastTurnAt: 0 });
  const refresh = RUNNER_SOURCE.slice(RUNNER_SOURCE.indexOf('const quotaSeat ='), RUNNER_SOURCE.indexOf('// Receipts the hub refused'));
  const reset = refresh + RUNNER_SOURCE.slice(RUNNER_SOURCE.indexOf('    if (await refreshQuotaPark(pendingWake.length > 0'), RUNNER_SOURCE.indexOf('    // pulse first:'));
  await runInContext(`(async () => { ${reset} })()`, h.context);
  assert.equal(unparks, 1);
  assert.equal(h.context.retryAt, 0);
});

test('runner upgrades retain an exhaustion decision and deadline without changing other restart policy', () => {
  const stateLine = RUNNER_SOURCE.split('\n').find(line => line.startsWith('let parkState ='));
  const retryLine = RUNNER_SOURCE.split('\n').find(line => line.trimStart().startsWith('let retryAt ='));
  for (const reason of ['exhausted', 'auth']) {
    const context = createRunnerContext({}, { releaseState: { retryAt: Number.MAX_SAFE_INTEGER,
      parkState: { reason, until: Number.MAX_SAFE_INTEGER, continuation: { status: 'suggested' } } }, restartRetryAt: () => 0, restorePark, quotaReleasedAtBoot: false });
    runInContext(`${stateLine}\n${retryLine}`, context);
    assert.equal(runInContext('retryAt', context), reason === 'exhausted' ? Number.MAX_SAFE_INTEGER : 0);
    assert.equal(runInContext('parkState?.continuation?.status', context), reason === 'exhausted' ? 'suggested' : undefined);
  }
});

test('quota freshness follows collector cadence while heartbeat stays at 90 seconds', () => {
  for (const ageMs of [90001, 17 * 60000, 45 * 60000]) {
    const cap = { ...capacity([quota('linuxbox', 'kimi', { ageMs, stale: true, remainingPct: 20 })]), staleAfterMs: 90000 };
    assert.equal(choose([], { capacity: cap }).branch, 'machine');
    cap.machines = [{ ...machines[1], ageMs: 90001 }];
    assert.equal(choose([], { capacity: cap }).branch, 'none');
  }
  for (const [ageMs, remainingPct, expected] of [[299999, 1, 'machine'], [300000, 19, 'none'], [300000, 20, 'machine'], [2700001, 100, 'none']]) {
    assert.equal(choose([quota('linuxbox', 'kimi', { ageMs, remainingPct })]).branch, expected);
  }
  assert.equal(choose([quota('linuxbox', 'kimi', { ageMs: 600001 })], { config: { quotaHeadroomMaxAgeMs: 600000 } }).branch, 'none');
  assert.equal(choose([quota('linuxbox', 'kimi', { ageMs: 1001 })], { config: { quotaHeadroomMaxAgeMs: 1000 } }).branch, 'none');
});
test('older windows require clear room and a future reset, with seconds normalized', () => {
  const row = extra => quota('linuxbox', 'kimi', { ageMs: 17 * 60000, windows: [{ usedPct: 80, resetsAt: (now + 60000) / 1000, ...extra }] });
  assert.equal(choose([row({})]).branch, 'machine');
  for (const extra of [{ usedPct: 81 }, { resetsAt: null }, { resetsAt: now - 1 }, { locked: true }, { ageMs: 2700001 }]) {
    assert.equal(choose([row(extra)]).branch, 'none');
  }
  assert.equal(choose([quota('linuxbox', 'kimi', { ageMs: 600000, remainingPct: null, remaining: 100 })]).branch, 'none');
});
test('catalog capability scores compare models and enforce difficulty; unknown only permits easy/medium', () => {
  const capabilities = { catalog: { models: { 'kimi-k2': { aliases: ['kimi'] }, 'zai-coding-plan/glm-5': {} } },
    caps: { 'kimi-k2': { coding: 60 }, 'zai-coding-plan/glm-5': { coding: 65 } } };
  for (const difficulty of ['easy', 'medium', 'hard']) {
    const d = choose([quota('studio-mac', 'zai')], { fitness: {}, capabilities, seat: { ...seat, difficulty } });
    assert.equal(d.branch, 'provider');
    assert.match(d.reason, /capability catalog scores/);
    assert.equal(d.model, 'zai-coding-plan/glm-5');
  }
  capabilities.caps['zai-coding-plan/glm-5'].coding = 59;
  assert.equal(choose([quota('studio-mac', 'zai')], { fitness: {}, capabilities }).branch, 'none');
  for (const difficulty of ['easy', 'medium', 'hard', undefined]) {
    const d = choose([quota('studio-mac', 'zai')], { fitness: {}, seat: { ...seat, difficulty } });
    assert.equal(d.branch, ['easy', 'medium'].includes(difficulty) ? 'provider' : 'none');
    if (d.branch === 'provider') assert.match(d.reason, /capability unknown.*fallback allowed/);
  }
});

test('native catalog models yield native launch IDs, not API provider paths', () => {
  const capabilities = { catalog: { models: { 'codex/frontier': { aliases: ['codex'] }, 'kimi-code/default': { aliases: ['kimi'] } } } };
  const d = choose([quota('studio-mac', 'codex')], { fitness: {}, capabilities });
  assert.match(d.command, /codex:frontier /);
  const k = choose([quota('linuxbox')], { fitness: {}, capabilities, seat: { ...seat, agent: 'codex', provider: 'codex' } });
  assert.match(k.command, /kimi --keep-parked/);
  assert.equal(k.model, '');
});

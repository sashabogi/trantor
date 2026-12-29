import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { decodeAgyUsage, agyProbe, agyQuotaStatus } from '../../lib/agy-cli.mjs';
import { discover } from '../../lib/discovery/agy.mjs';
import { providerBudgetState, budgetsView } from '../../lib/capacity.mjs';
import { fmtBalance, ADAPTERS, fetchBalances } from '../../lib/balances.mjs';
import { quotaSpent, quotaResetAt } from '../../lib/turn-policy.mjs';
import { providerStatus, detectedCliBalanceRows } from '../../lib/providers.mjs';
import { nextPark, reviewQuotaPark } from '../../lib/runner-park.mjs';

const capture = JSON.parse(readFileSync(new URL('./fixtures/agy-1.6.5-usage.json', import.meta.url), 'utf8'));
const now = Date.parse('2026-12-29T05:48:00Z');
const decode = (value = capture, model = '') => decodeAgyUsage(JSON.stringify(value), { model, now });
const row = value => ({ provider: 'agy', label: 'Gemini (Antigravity)', ok: true, signedIn: true, ...value });
const bucket = (value, group, window) => value.command.data.groups[group].buckets.find(b => b.window === window);

test('real 1.6.5 capture decodes Gemini 5h and weekly; plan and account stay unknown', () => {
  const result = decode();
  assert.equal(result.kind, 'windows');
  assert.equal(result.quotaGroup, 'Gemini Models');
  assert.equal(result.plan, null);
  assert.equal(result.subject, undefined);
  assert.deepEqual(result.windows.map(w => [w.name, w.usedPct, w.resetsAt]), [
    ['5h', 0, '2026-12-29T10:47:50Z'], ['7d', 0, '2027-01-05T05:47:50Z'],
  ]);
  assert.equal(agyQuotaStatus(row(result), now).state, 'available');
});
test('fractions become used percentages and either active window can exhaust the seat', () => {
  const value = structuredClone(capture);
  bucket(value, 0, '5h').remaining_fraction = 0.25;
  bucket(value, 0, 'weekly').remaining_fraction = 0;
  const result = row(decode(value));
  assert.deepEqual(result.windows.map(w => w.usedPct), [75, 100]);
  assert.equal(providerBudgetState(result, { nowMs: now }).state, 'out_of_quota');
  assert.equal(quotaSpent([result], now), true);
  assert.equal(quotaResetAt([result], now), Date.parse('2027-01-05T05:47:50Z'));
});
test('partner exhaustion cannot exhaust Gemini; explicit partner model selects only its group', () => {
  const value = structuredClone(capture);
  for (const b of value.command.data.groups[1].buckets) b.remaining_fraction = 0;
  assert.equal(providerBudgetState(row(decode(value)), { nowMs: now }).usable, true);
  assert.equal(quotaSpent([row(decode(value))], now), false);
  for (const model of ['claude-fixture', 'gpt-fixture']) {
    const result = row(decode(value, model));
    assert.equal(result.quotaGroup, 'Claude and GPT models');
    assert.deepEqual(result.windows.map(w => w.usedPct), [100, 100]);
    assert.ok(result.windows.every(w => w.resetsAt === null));
    assert.equal(quotaResetAt([result], now), 0);
  }
  assert.equal(agyQuotaStatus(row(decode(value, 'unrecognized-model')), now).state, 'unknown');
});
test('absent, malformed or out-of-range fractions never become full or empty quota', () => {
  for (const invalid of [undefined, null, '0', false, -1, 2]) {
    const value = structuredClone(capture);
    bucket(value, 0, '5h').remaining_fraction = invalid;
    const result = row(decode(value));
    assert.equal(result.windows[0].usedPct, null);
    assert.equal(providerBudgetState(result, { nowMs: now }).state, 'unknown');
    assert.equal(providerBudgetState(result, { nowMs: now }).usable, false);
    assert.match(fmtBalance(result, now), /5h usage unknown/);
    assert.doesNotMatch(fmtBalance(result, now), /null%|undefined%/);
  }
});
test('unknown groups, windows and duplicate buckets preserve unknown quota', () => {
  for (const change of [
    v => { v.command.data.groups[0].name = 'New Group'; },
    v => { bucket(v, 0, '5h').window = 'new-window'; },
    v => { v.command.data.groups[0].buckets.push(structuredClone(bucket(v, 0, '5h'))); },
    v => { v.command.data.groups[0].buckets = []; },
  ]) {
    const value = structuredClone(capture); change(value);
    const result = row(decode(value));
    assert.equal(agyQuotaStatus(result, now).state, 'unknown');
    assert.equal(providerBudgetState(result, { nowMs: now }).usable, false);
    assert.ok(result.windows.some(w => w.usedPct === null));
  }
});
test('missing resets stay unknown and two exhausted windows wait for both resets', () => {
  const value = structuredClone(capture);
  for (const b of value.command.data.groups[0].buckets) b.remaining_fraction = 0;
  assert.equal(quotaResetAt([row(decode(value))], now), Date.parse('2027-01-05T05:47:50Z'));
  delete bucket(value, 0, 'weekly').reset_time;
  assert.equal(quotaResetAt([row(decode(value))], now), 0);
  bucket(value, 0, 'weekly').reset_time = 'tomorrow';
  assert.equal(decode(value).windows[1].resetsAt, null);
});
test('probe uses recorded command output and never returns unrecognized envelope data', async () => {
  const calls = [];
  const result = await agyProbe({}, { now, run: async args => {
    calls.push(args); return { status: 0, stdout: args[0] === 'login' ? 'Signed in (Google OAuth).' : JSON.stringify(capture) };
  } });
  assert.deepEqual(calls, [['login', '--status'], ['usage', '--json']]);
  assert.equal(result.plan, null);
  assert.equal(result.windows.length, 2);
  assert.equal(result.ok, true);
  for (const stdout of ['{}', '{', JSON.stringify({ ...capture, status: 'ERROR' })]) {
    const failed = await agyProbe({}, { now, run: async args => ({ status: 0, stdout: args[0] === 'login' ? '' : stdout }) });
    assert.equal(failed.signedIn, true);
    assert.equal(failed.ok, false);
    assert.equal(providerBudgetState(failed, { nowMs: now }).state, 'unknown');
  }
});
test('capacity snapshot and balances keep the two active windows', async () => {
  const result = row(decode());
  const view = budgetsView({ state: { balances: { ts: now, entries: [result] } }, nowMs: now });
  assert.equal(view.providers[0].windows[1].resetsAt, Date.parse('2027-01-05T05:47:50Z'));
  assert.equal(view.providers[0].quotaGroup, 'Gemini Models');
  assert.equal(providerBudgetState(view.providers[0], { nowMs: now }).usable, true);
  assert.match(fmtBalance(result, now), /5h 0% used/);
  assert.match(fmtBalance(result, now), /7d 0% used/);
  assert.equal(ADAPTERS.find(a => a.provider === 'agy').kind, 'windows');
});
test('model discovery accepts recorded tab separation and skips Fetching preamble', async () => {
  const result = await discover({ now, command: async () => 'Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\n' });
  assert.deepEqual(result.models.map(m => m.id), ['gemini-4-neon-high']);
});

test('balances adapter carries an explicit partner model without inventing plan or identity', async () => {
  const value = structuredClone(capture);
  for (const b of value.command.data.groups[1].buckets) b.remaining_fraction = 0.4;
  const [result] = await fetchBalances({}, { only: ['agy'], agyModel: 'claude-fixture',
    agyRun: async args => ({ status: 0, stdout: args[0] === 'login' ? 'Signed in (Google OAuth).' : JSON.stringify(value) }) });
  assert.equal(result.quotaGroup, 'Claude and GPT models');
  assert.deepEqual(result.windows.map(w => w.usedPct), [60, 60]);
  assert.ok(result.windows.every(w => w.resetsAt === null));
  assert.equal(result.plan, null);
  assert.equal(result.subject, null);
});

test('provider status and detected balances expose signed-in agy without a quota profile', async () => {
  const scratch = fileURLToPath(new URL('../../.agent-bus-out/', import.meta.url));
  mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(join(scratch, 'agy-usage-'));
  try {
    const bin = join(home, 'bin'); mkdirSync(bin);
    writeFileSync(join(bin, 'agy'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    let usage = row(decode());
    const opts = { home, path: bin, env: {}, now, only: ['agy'], probe: async () => usage };
    const [connected] = await providerStatus(opts);
    assert.equal(connected.state, 'connected');
    assert.equal(connected.auth.present, true);
    assert.match(connected.reason, /Gemini Models.*5h 0% used.*7d 0% used.*Plan and account unknown/);
    assert.equal((await detectedCliBalanceRows(opts))[0].quotaGroup, 'Gemini Models');
    usage = { ...usage, windows: usage.windows.map(w => ({ ...w, usedPct: 100 })) };
    assert.equal((await providerStatus(opts))[0].state, 'over_quota');
    usage = { ...usage, windows: usage.windows.map(w => ({ ...w, usedPct: null })) };
    assert.equal((await providerStatus(opts))[0].state, 'unknown');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('quota park requires both current windows before admitting another attempt', async () => {
  const park = nextPark(null, { reason: 'exhausted' }, now - 3_600_000);
  const usage = row(decode());
  const opts = { provider: 'agy', machine: 'linuxbox', now: () => now };
  const good = await reviewQuotaPark(park, { ...opts, readBalances: async () => [usage] });
  assert.equal(good.park, null);
  assert.equal(good.retry.trial, true);
  for (const windows of [
    [usage.windows[0]],
    usage.windows.map(w => ({ ...w, usedPct: null })),
    usage.windows.map(w => ({ ...w, resetsAt: '2026-12-28T00:00:00Z' })),
  ]) {
    const result = await reviewQuotaPark(park, { ...opts, readBalances: async () => [{ ...usage, windows }] });
    assert.equal(result.park.reason, 'exhausted');
    assert.equal(result.retry, undefined);
  }
});

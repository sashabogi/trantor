import test from 'node:test';
import assert from 'node:assert/strict';
import { agy, agyTurn } from '../../lib/seat-drivers/agy.mjs';
import { agyProbe, selectGeminiDriver } from '../../lib/agy-cli.mjs';
import { discover } from '../../lib/discovery/agy.mjs';

// Counts and event shape transcribed from Google's headless documentation; text is synthetic.
const events = [
  { event: 'init', conversation_id: 'fixture-conversation', init: { cwd: '/workspace/demo', model: 'fixture-model' } },
  { event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'Ready.', usage: { input_tokens: 10302, output_tokens: 582, thinking_tokens: 551, cache_read_tokens: 8113, total_tokens: 10884 } } },
  { event: 'step_update', step_update: { step_index: 4, state: 'DONE', step_type: 'checkpoint', usage: { input_tokens: 116, output_tokens: 7, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 123 } } },
  { event: 'result', result: { conversation_id: 'fixture-conversation', status: 'SUCCESS', response: 'Ready.', usage: { input_tokens: 10418, output_tokens: 589, thinking_tokens: 551, cache_read_tokens: 8113, total_tokens: 11007 } } },
];
const output = events.map(e => JSON.stringify(e)).join('\n');

test('documented stream yields conversation, selected model and per-step usage without counting caches twice', () => {
  assert.equal(agy.sessionId({ output }), 'fixture-conversation');
  assert.equal(agy.model({ output }), 'fixture-model');
  assert.deepEqual(agy.usage({ output }), { input: 2305, output: 589, cacheRead: 8113, cacheWrite: 0 });
  assert.deepEqual(agy.resumeArgs('fixture-conversation'), ['--conversation', 'fixture-conversation']);
  assert.deepEqual(agy.resumeArgs(''), []);
  assert.equal(agyTurn(output).error, null);
});
test('resumed result cumulative counters do not bill earlier turns again', () => {
  const resumed = [...events.slice(0, 3), { ...events[3], result: { ...events[3].result, usage: { input_tokens: 999999, output_tokens: 999999 } } }];
  assert.deepEqual(agy.usage({ output: resumed.map(e => JSON.stringify(e)).join('\n') }), agy.usage({ output }));
});
test('missing or malformed usage/model stays unknown, partial steps do not count twice', () => {
  assert.equal(agy.usage({ output: 'noise' }), null);
  assert.equal(agy.model({ output: JSON.stringify({ event: 'init', init: {} }) }), null);
  assert.deepEqual(agy.usage({ output: output + '\n' + JSON.stringify(events[1]) }), agy.usage({ output }));
});
test('terminal errors exclude tool output and preserve quota reset evidence', () => {
  const bad = JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'Quota exceeded; resets at 2030-01-01T12:00:00Z' } });
  assert.match(agyTurn(bad).error, /Quota exceeded/);
  assert.equal(agyTurn(JSON.stringify({ event: 'step_update', step_update: { tool_info: { output: 'Quota exceeded' } } })).error, null);
});
test('agy wins; legacy CLI requires GEMINI_API_KEY', () => {
  assert.equal(selectGeminiDriver(n => n === 'agy', {}), 'agy');
  assert.equal(selectGeminiDriver(n => n === 'gemini', { GEMINI_API_KEY: 'fixture-key' }), 'gemini');
  assert.equal(selectGeminiDriver(n => n === 'gemini', { GOOGLE_API_KEY: 'fixture-key' }), null);
});
test('probe uses own login status and usage commands; unrecognized quota output stays unknown', async () => {
  const calls = [];
  const row = await agyProbe({}, { run: async (args) => { calls.push(args); return { status: 0, stdout: '{}' }; } });
  assert.deepEqual(calls, [['login', '--status'], ['usage', '--json']]);
  assert.equal(row.signedIn, true);
  assert.equal(row.plan, null);
  assert.equal(row.remainingPct, null);
  assert.equal(row.resetTime, null);
  assert.match(row.detail, /unknown/);
});
test('signed out, missing binary and failed status are distinct and never leak command output', async () => {
  for (const [result, reason] of [[{ status: 1, stdout: 'sensitive' }, 'not_logged_in'], [{ status: null, error: { code: 'ENOENT' } }, 'not_installed'], [{ status: 2, stderr: 'sensitive' }, 'probe_failed']]) {
    const row = await agyProbe({}, { run: async () => result });
    assert.equal(row.reason, reason);
    assert.ok(!JSON.stringify(row).includes('sensitive'));
  }
});
test('models come from agy models rather than an API catalog', async () => {
  const calls = [];
  const row = await discover({ now: 0, command: async (...args) => { calls.push(args.slice(0, 2)); return 'gemini-4-neon-high    Gemini Neon (High)\n'; } });
  assert.deepEqual(calls, [['agy', ['models']]]);
  assert.equal(row.provider, 'agy');
  assert.equal(row.models[0].id, 'gemini-4-neon-high');
});

import { AGY_SEAT_COMMANDS, AGY_INSTALL_URL } from '../../lib/agy-cli.mjs';
import { classifyFailure } from '../../lib/classify-failure.mjs';
import { parseResetAt } from '../../lib/turn-policy.mjs';
import { nextPark } from '../../lib/runner-park.mjs';
import { buildRoster } from '../../bin/advise.mjs';
import { providerStatus } from '../../lib/providers.mjs';
import { readProviderIdentity } from '../../lib/dispatcher/accounts.mjs';
import { agentForProvider, providerForSpec } from '../../lib/capacity-inventory.mjs';
import { installProvider } from '../../bin/provider.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../..', import.meta.url));

test('explicit quota failure parks until its stated reset; absent reset stays unknown', () => {
  const now = Date.parse('2030-01-01T10:00:00Z');
  const text = 'Quota exceeded; resets at 2030-01-01T12:00:00Z';
  const reason = classifyFailure(1, text).reason;
  assert.equal(reason, 'exhausted');
  assert.equal(nextPark(null, { reason, resetAt: parseResetAt(text, now) }, now).until, Date.parse('2030-01-01T12:00:00Z'));
  assert.equal(parseResetAt('Quota exceeded', now), 0);
});
test('roster, provider, driver and resume use the same agy subscription', () => {
  const roster = buildRoster({ providers: { agy: {} } }, {});
  assert.equal(roster.gemini.cli, 'agy');
  assert.equal(roster.gemini.provider, 'agy');
  assert.equal(roster.agy, undefined);
  assert.equal(agentForProvider('agy'), 'gemini');
  assert.equal(providerForSpec('gemini'), 'agy');
  assert.match(AGY_SEAT_COMMANDS.firstById, /--conversation \{SID\}/);
  assert.match(AGY_SEAT_COMMANDS.first, /^agy .*--output-format stream-json/);
  assert.equal(readProviderIdentity({ provider: 'agy', home: '/nonexistent', env: {} }).subject, null);
});
test('installer is Google-owned, bounded and failure is propagated', () => {
  let invocation;
  installProvider('agy', (...args) => { invocation = args; return { status: 0 }; });
  assert.equal(invocation[0], '/bin/bash');
  assert.ok(invocation[1].includes('pipefail'));
  assert.ok(invocation[1].at(-1).includes(AGY_INSTALL_URL));
  assert.equal(invocation[2].timeout, 300000);
  assert.throws(() => installProvider('other', () => assert.fail('must not run')));
  assert.throws(() => installProvider('agy', () => ({ status: 1 })), /failed/);
});
test('connect writes agy MCP config idempotently and preserves other servers', async () => {
  const scratch = join(root, '.agent-bus-out');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'agy-test-'));
  try {
    const home = join(dir, 'home'), bin = join(dir, 'bin'), cwd = join(dir, 'demo');
    for (const p of [home, bin, cwd, join(home, '.gemini', 'config')]) mkdirSync(p, { recursive: true });
    for (const name of ['agy', 'herdr']) writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const path = join(home, '.gemini', 'config', 'mcp_config.json');
    writeFileSync(path, JSON.stringify({ mcpServers: { existing: { command: 'fixture-tool' } } }));
    const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, AGENT_BUS_DIR: join(dir, 'bus'), RELAY_PROJECT: 'demo', RELAY_URL: 'http://127.0.0.1:3', TRANTOR_NO_KEYCHAIN: '1' };
    assert.equal(spawnSync('git', ['init', '-q'], { cwd, env, timeout: 5000 }).status, 0);
    const run = () => spawnSync(process.execPath, [join(root, 'bin/connect.mjs')], { cwd, env, timeout: 15000, encoding: 'utf8' });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const config = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(config.mcpServers.existing.command, 'fixture-tool');
    assert.equal(config.mcpServers.relay.env.RELAY_AGENT, 'gemini');
    assert.ok(config.mcpServers.relay.args[0].endsWith('/mcp.mjs'));
    const before = readFileSync(path, 'utf8');
    assert.equal(run().status, 0);
    assert.equal(readFileSync(path, 'utf8'), before);
    const [status] = await providerStatus({ home, path: env.PATH, env, only: ['agy'], probe: async () => agyProbe({}, { run: async () => ({ status: 0, stdout: '{}' }) }) });
    assert.equal(status.state, 'unknown');
    assert.equal(status.auth.present, true);
    assert.equal(status.usage.plan, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

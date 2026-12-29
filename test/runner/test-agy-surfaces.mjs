import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildAgentSettingsStatus } from '../../lib/agent-preferences.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
test('signed-in agy reaches CLI balances and agent catalog without a saved profile entry', () => {
  const scratch = join(root, '.agent-bus-out'); mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(join(scratch, 'agy-surfaces-'));
  try {
    const bin = join(home, 'bin'); mkdirSync(bin);
    const bus = join(home, '.agent-bus'); mkdirSync(bus);
    writeFileSync(join(bus, 'profile.json'), JSON.stringify({ providers: {} }));
    const fixture = join(root, 'test/runner/fixtures/agy-1.6.5-usage.json');
    writeFileSync(join(bin, 'agy'), '#!/bin/sh\nif [ "$1" = login ]; then echo "Signed in (Google OAuth)."; exit 0; fi\nif [ "$1" = usage ]; then /bin/cat "$AGY_USAGE_FIXTURE"; exit 0; fi\nexit 1\n', { mode: 0o755 });
    const env = { HOME: home, PATH: bin, AGY_USAGE_FIXTURE: fixture };
    const result = JSON.parse(execFileSync(process.execPath, [join(root, 'bin/balances.mjs'), '--json', '--no-push'], { env, cwd: root, timeout: 20000, encoding: 'utf8' }));
    assert.deepEqual(result.balances.map(b => b.provider), ['agy']);
    assert.deepEqual(result.balances[0].windows.map(w => w.usedPct), [0, 0]);
    assert.equal(result.balances[0].plan, null);
    assert.equal(result.balances[0].subject, undefined);
    const status = buildAgentSettingsStatus({ config: {}, world: { profile: { providers: {} }, ocConfig: {} }, env });
    const agents = status.agents.filter(a => a.id === 'gemini' || a.id === 'agy');
    assert.equal(agents.length, 1);
    assert.equal(agents[0].label, 'Gemini');
    assert.equal(agents[0].cli, 'agy');
    assert.equal(agents[0].installed, true);
    assert.deepEqual(JSON.parse(readFileSync(join(bus, 'profile.json'), 'utf8')), { providers: {} });
    writeFileSync(join(bin, 'agy'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const signedOut = JSON.parse(execFileSync(process.execPath, [join(root, 'bin/balances.mjs'), '--json', '--no-push'], { env, cwd: root, timeout: 20000, encoding: 'utf8' }));
    assert.equal(signedOut.balances[0].reason, 'not_logged_in');
    assert.equal(signedOut.balances[0].ok, false);
    rmSync(join(bin, 'agy'));
    const absent = JSON.parse(execFileSync(process.execPath, [join(root, 'bin/balances.mjs'), '--json', '--no-push'], { env, cwd: root, timeout: 20000, encoding: 'utf8' }));
    assert.deepEqual(absent.balances, []);
    const missing = buildAgentSettingsStatus({ config: {}, world: { profile: { providers: {} }, ocConfig: {} }, env }).agents.find(a => a.id === 'gemini');
    assert.equal(missing.installed, false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

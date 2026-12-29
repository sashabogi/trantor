import '../isolate-bus.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadOrCreate } from '../../lib/identity.mjs';
import { drillEnv } from '../drill-env.mjs';

test('setup installs wake with stubbed launchctl; duty up reuses it', () => {
  const home = process.env.HOME, bin = join(home, 'bin'); mkdirSync(bin);
  const log = join(home, 'launchctl.log');
  writeFileSync(join(bin, 'launchctl'), '#!/bin/sh\necho "$*" >> "$HOME/launchctl.log"\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, 'ps'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(home, 'darwin.mjs'), 'Object.defineProperty(process, "platform", { value: "darwin" });\n');
  loadOrCreate('claude:trantor-duty', 'agent');
  const run = command => spawnSync(process.execPath, ['--import', join(home, 'darwin.mjs'), new URL('../../bin/wake-nudge.mjs', import.meta.url).pathname, command, '--hub', 'http://127.0.0.1:1'], {
    env: drillEnv({ HOME: home, PATH: `${bin}:/usr/bin:/bin`, TRANTOR_NO_KEYCHAIN: '1' }), encoding: 'utf8', timeout: 6000,
  });
  const setup = run('setup');
  assert.equal(setup.status, 0, setup.stderr);
  assert.ok(existsSync(join(home, 'Library/LaunchAgents/com.trantor.wake-nudge.plist')));
  assert.ok(existsSync(join(home, '.agent-bus/wake-setup.json')));
  const before = readFileSync(log, 'utf8');
  const up = run('up');
  assert.equal(up.status, 0, up.stderr);
  assert.match(up.stdout, /already running/);
  assert.equal(readFileSync(log, 'utf8').slice(before.length).trim(), `print gui/${process.getuid()}/com.trantor.wake-nudge`);
});
test('duty down leaves the setup-installed wake service alone', async () => {
  const { runDuty } = await import('../../bin/wake-nudge.mjs');
  const calls = [];
  const code = await runDuty(['down'], { platform: 'darwin', guardianService: () => 0,
    execute: async (script, args) => { calls.push({ script, args }); return 0; },
  });
  assert.equal(code, 0);
  assert.ok(calls.some(call => call.script === 'duty.mjs'));
  assert.ok(!calls.some(call => call.script === 'wake-nudge.mjs'));
});

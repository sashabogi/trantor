import '../isolate-bus.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDoctorReport, renderDoctorReport } from '../../lib/doctor-report.mjs';
test('optional and unconfigured features do not count as failures', () => {
  const d = createDoctorReport(); d.section('providers'); d.notSetUp('unselected provider');
  d.section('simulator'); d.optional('driver missing', 'install driver');
  assert.equal(d.report.issues.length, 0);
  assert.match(renderDoctorReport(d.report), /Needs fixing \(0\).*Optional \(1\).*Not set up \(1\)/s);
  d.section('hub'); d.warn('hub unreachable', 'trantor setup');
  assert.equal(d.report.issues.length, 1);
  assert.match(renderDoctorReport(d.report), /Needs fixing \(1\).*hub unreachable/s);
});
test('doctor reports only messages still unread after the wake grace period', async () => {
  const { unreadAfterWake } = await import('../../lib/doctor-wake.mjs');
  const now = 100000;
  const rows = await unreadAfterWake(async path => path.startsWith('/events') ? { events: [
    { wakeMessageId: 1, toSession: 'idle:alpha', ts: 1000 },
    { wakeMessageId: 2, toSession: 'read:alpha', ts: 1000 },
    { wakeMessageId: 3, toSession: 'recent:alpha', ts: 99000 },
  ] } : { deliveredUpTo: path.includes('read%3A') ? 2 : 0 }, { now });
  assert.deepEqual(rows, [{ recipient: 'idle:alpha', id: 1 }]);
});
test('doctor CLI emits the three groups and only fails for required repairs', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { drillEnv } = await import('../drill-env.mjs');
  const home = join(process.env.HOME, 'doctor');
  mkdirSync(join(home, '.agent-bus'), { recursive: true });
  writeFileSync(join(home, '.agent-bus/config.json'), JSON.stringify({ url: 'http://127.0.0.1:1', healthHeartbeat: false }));
  const run = spawnSync(process.execPath, [new URL('../../bin/doctor.mjs', import.meta.url).pathname, '--json'], {
    cwd: home, env: drillEnv({ HOME: home, PATH: '/usr/bin:/bin', TRANTOR_NO_KEYCHAIN: '1', TRANTOR_SECRETS_BACKEND: 'file' }), encoding: 'utf8', timeout: 15000,
  });
  assert.equal(run.status, 1, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.issueCount, report.issues.length);
  assert.ok(report.issues.some(row => /hub not reachable/.test(row.message)));
  assert.ok(!report.issues.some(row => /duty seat: none|simulator driver|not_installed|not_logged_in/.test(row.message)));
  assert.ok(report.optional.length > 0);
  assert.ok(report.notSetUp.length > 0);
});

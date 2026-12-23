import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { ownsHerdrPaneSession } from '../../lib/herdr-session-owner.mjs';

function fixture(t) {
  mkdirSync(resolve('.agent-bus-out'), { recursive: true });
  const configDir = mkdtempSync(resolve('.agent-bus-out/pane-owner-'));
  mkdirSync(join(configDir, 'sessions'));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const info = { shell_pid: 10, foreground_process_group_id: 20, foreground_processes: [{ pid: 20, name: 'claude' }] };
  writeFileSync(join(configDir, 'sessions', '20.json'), JSON.stringify({ pid: 20, sessionId: 'actual-session' }));
  const run = () => ({ status: 0, stdout: JSON.stringify({ result: { process_info: info } }) });
  const inspect = pid => ({ ppid: ({ 40: 30, 30: 20, 20: 10, 10: 1 })[pid] });
  const deps = { configDir, run, inspect, pid: 40 };
  return { info, deps, check: (session = 'actual-session', override = {}) => ownsHerdrPaneSession('w1:p1', session, { ...deps, ...override }) };
}

test('foreground owner registry plus hook ancestry permits its own session', t => {
  assert.equal(fixture(t).check(), true);
});
test('inherited pane and even matching inherited environment cannot prove a foreign session', t => {
  assert.equal(fixture(t).check('fake-session'), false);
});
test('unrelated process cannot use the foreground session record', t => {
  assert.equal(fixture(t).check('actual-session', { pid: 99 }), false);
});
test('missing or malformed registry refuses a rebind', t => {
  const f = fixture(t);
  writeFileSync(join(f.deps.configDir, 'sessions', '20.json'), '{');
  assert.equal(f.check(), false);
  rmSync(join(f.deps.configDir, 'sessions', '20.json'));
  assert.equal(f.check(), false);
});
test('unreadable herdr state refuses a rebind', t => {
  const f = fixture(t);
  assert.equal(f.check('actual-session', { run: () => ({ status: 1 }) }), false);
  assert.equal(f.check('actual-session', { run: () => ({ status: 0, stdout: '{}' }) }), false);
});
test('pane shell and mismatched foreground process are not ownership evidence', t => {
  const f = fixture(t);
  f.info.shell_pid = 20;
  assert.equal(f.check(), false);
  f.info.shell_pid = 10;
  f.info.foreground_processes = [{ pid: 21 }];
  assert.equal(f.check(), false);
});

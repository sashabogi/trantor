import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openLiveBlock } from '../../hooks/lib/live-open.mjs';
import { startTestHub } from '../lib/test-hub.mjs';
import { drillEnv } from '../drill-env.mjs';

const root = resolve(import.meta.dirname, '../..');
const at = new Date(2026, 11, 29, 14, 0).getTime();
const row = (id, extra = {}) => ({ id, title: id, by: 'studio:alpha', state: 'running', updatedAt: at, ...extra });

test('one line for each open item, with the command that finishes it; a seat hears only of its own', () => {
  const items = [row('film', { title: 'Film:\nthe fire' }), row('over', { state: 'done' }), row('mine', { by: 'kimi:alpha' })];
  const all = openLiveBlock(items, { session: 'studio:alpha', orchestrator: true });
  assert.match(all, /^- "Film: the fire" by studio:alpha, last news Dec 29, 2:00\sPM: trantor live done --id film$/m);
  assert.match(all, /--id mine$/m); assert.doesNotMatch(all, /--id over/);
  const seat = openLiveBlock(items, { session: 'kimi:alpha', orchestrator: false });
  assert.match(seat, /--id mine$/m); assert.doesNotMatch(seat, /--id film/);
  assert.equal(openLiveBlock([row('over', { state: 'stopped' })], { session: 'studio:alpha', orchestrator: true }), '');
  const many = openLiveBlock(Array.from({ length: 13 }, (_, i) => row(`n${i}`)), { session: 'x', orchestrator: true });
  assert.equal(many.match(/--id n/g).length, 10); assert.match(many, /and 3 more: trantor live show/);
});

test('a new session is told what is open, the printed command finishes it, and a resumed one hears nothing', { timeout: 60000 }, async t => {
  mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
  const dir = mkdtempSync(join(root, '.agent-bus-out/live-open-')), cwd = join(dir, 'alpha');
  mkdirSync(cwd);
  const hub = await startTestHub({ dir, env: { RELAY_STORE: 'json', RELAY_AUTH: 'enforce', RELAY_ENROLL: 'tofu' } });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  const env = agent => drillEnv({ HOME: dir, AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_DATA_DIR: join(dir, '.agent-bus'), RELAY_URL: hub.base, RELAY_PROJECT: 'alpha', RELAY_SESSION: `${agent}:alpha`,
    CLAUDE_PROJECT_DIR: cwd, TRANTOR_NO_UPDATE_CHECK: '1', TRANTOR_NO_BALANCE_CHECK: '1' });
  const run = (args, env, input) => new Promise((done, fail) => {
    const child = execFile(process.execPath, args, { cwd, env, timeout: 20000 }, (error, stdout) => error ? fail(error) : done(stdout.trim()));
    child.stdin.end(input ?? '');
  });
  const live = (agent, ...args) => run([join(root, 'bin/cli.mjs'), 'live', ...args], env(agent));
  const start = async (agent, source, extra = {}) => JSON.parse(await run([join(root, 'hooks/sessionstart.mjs')], { ...env(agent), ...extra }, JSON.stringify({ source, session_id: `s-${source}`, cwd }))).hookSpecificOutput?.additionalContext ?? '';
  const film = await live('studio', 'start', 'Film: the fire', '--quiet-after', '90');
  const other = await live('kimi', 'start', 'Voices');
  assert.equal(JSON.parse(await live('studio', 'show', '--id', film)).item.quietAfter, 90);
  const [next, lead, resumed] = await Promise.all([start('studio', 'startup'), start('studio', 'clear', { TRANTOR_ORCH: 'alpha' }), start('studio', 'resume')]);
  assert.match(next, new RegExp(`trantor live done --id ${film}`)); assert.doesNotMatch(next, new RegExp(other));
  assert.match(lead, new RegExp(`trantor live done --id ${film}`)); assert.match(lead, new RegExp(`trantor live done --id ${other}`));
  assert.doesNotMatch(resumed, /trantor-live-open/);
  await live('studio', 'done', '--id', film); await live('studio', 'done', '--id', other);
  assert.doesNotMatch(await start('studio', 'startup', { TRANTOR_ORCH: 'alpha' }), /trantor-live-open/);
});

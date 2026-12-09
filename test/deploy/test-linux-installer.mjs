import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '../..');
mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
function workspace(t) {
  const dir = mkdtempSync(join(root, '.agent-bus-out/deploy-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const run = (script, args = [], env = {}) => spawnSync('bash', [join(root, 'deploy', script), ...args], {
  cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, ...env },
});
const render = (dir, args = [], env = {}) => run('install-linux-hub.sh', ['--render-dir', dir, ...args], env);

test('default preview renders a protected local JSON hub without starting services', t => {
  const dir = workspace(t);
  const result = render(dir);
  assert.equal(result.status, 0, result.stderr);
  const env = readFileSync(join(dir, 'hub.env'), 'utf8');
  assert.match(env, /RELAY_HOST=127\.0\.0\.1\n/);
  assert.match(env, /RELAY_STORE=json\n/);
  assert.match(env, /RELAY_BOOTSTRAP_TOKEN=[a-f0-9]{48}\n/);
  assert.equal(statSync(join(dir, 'hub.env')).mode & 0o777, 0o600);
  const unit = readFileSync(join(dir, 'trantor-hub.service'), 'utf8');
  assert.match(unit, /User=trantor\n/);
  assert.match(unit, /ReadWritePaths=\/var\/lib\/trantor\/data\n/);
  assert.doesNotMatch(unit, /@[A-Z_]+@/);
});

test('arguments override environment settings and render custom service paths', t => {
  const dir = workspace(t);
  const result = render(dir, ['--host', 'host-a', '--user', 'demo', '--install-dir', '/srv/demo',
    '--data-dir', '/srv/state', '--config-dir', '/etc/demo', '--bind', '0.0.0.0', '--port', '4488', '--node', '/usr/local/bin/node'], {
    TRANTOR_HUB_USER: 'unused', DATABASE_URL: 'postgresql://demo:secret@localhost/demo', RELAY_BOOTSTRAP_TOKEN: 'demo-token',
  });
  assert.equal(result.status, 0, result.stderr);
  const env = readFileSync(join(dir, 'hub.env'), 'utf8');
  assert.match(env, /RELAY_HOST=0\.0\.0\.0\nRELAY_PORT=4488\nRELAY_DATA_DIR=\/srv\/state/);
  assert.match(env, /RELAY_AUTH=enforce\nRELAY_ENROLL=invite/);
  assert.match(env, /RELAY_STORE=pg\nDATABASE_URL=postgresql:\/\/demo:secret@localhost\/demo/);
  const unit = readFileSync(join(dir, 'trantor-hub.service'), 'utf8');
  for (const line of ['User=demo', 'WorkingDirectory=/srv/demo', 'ExecStart=/usr/local/bin/node /srv/demo/hub.mjs',
    'EnvironmentFile=/etc/demo/hub.env', 'ReadWritePaths=/srv/state', 'ReadOnlyPaths=/srv/demo']) {
    assert.ok(unit.split('\n').includes(line), line);
  }
});

test('reinstall preserves existing configuration and enrollment secret', t => {
  const dir = workspace(t);
  assert.equal(render(dir, [], { RELAY_BOOTSTRAP_TOKEN: 'first-token' }).status, 0);
  const before = readFileSync(join(dir, 'hub.env'), 'utf8');
  assert.equal(render(dir, [], { RELAY_BOOTSTRAP_TOKEN: 'replacement-token' }).status, 0);
  assert.equal(readFileSync(join(dir, 'hub.env'), 'utf8'), before);
});

test('invalid template values and environment line injection fail before rendering', t => {
  const dir = workspace(t);
  for (const args of [['--port', '0'], ['--port', '65536'], ['--user', 'demo\nUser=root'],
    ['--install-dir', 'relative'], ['--data-dir', '/srv/with space'], ['--bind'], ['--unknown']]) {
    assert.equal(render(dir, args).status, 2, JSON.stringify(args));
  }
  assert.equal(render(dir, [], { DATABASE_URL: 'postgresql://localhost/demo\nRELAY_AUTH=off' }).status, 2);
});

function stub(dir, name, body) {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

test('retention forwards database settings and propagates database failure', t => {
  const dir = workspace(t);
  stub(dir, 'docker', 'printf "%s\\n" "$@"');
  stub(dir, 'psql', 'printf "%s\\n" "$PGDATABASE" "$@"; exit 7');
  const env = { PATH: `${dir}:${process.env.PATH}`, PG_CONTAINER: 'demo-db', PG_USER: 'demo', PG_DATABASE: 'sample', RETENTION_DAYS: '7' };
  const container = run('retention.sh', [], env);
  assert.equal(container.status, 0, container.stderr);
  assert.match(container.stdout, /exec\ndemo-db\npsql\n-v\nON_ERROR_STOP=1\n-U\ndemo\n-d\nsample/);
  assert.match(container.stdout, /DELETE FROM events WHERE ts < \d+ AND type NOT IN \('created','moved','updated'\)/);
  const direct = run('retention.sh', [], { ...env, DATABASE_URL: 'postgresql://localhost/sample' });
  assert.equal(direct.status, 7);
  assert.match(direct.stdout, /^postgresql:\/\/localhost\/sample\n/);
});

test('retention rejects invalid days without invoking a database', () => {
  for (const value of ['0', '-1', '1.5', '1;SELECT', 'NaN']) {
    assert.equal(run('retention.sh', [], { RETENTION_DAYS: value }).status, 2);
  }
});

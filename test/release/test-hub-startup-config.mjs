import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

const root = fileURLToPath(new URL('../..', import.meta.url));
const output = join(root, '.agent-bus-out');
mkdirSync(output, { recursive: true });
const fixture = mkdtempSync(join(output, 'hub-startup-config-'));
after(() => rmSync(fixture, { recursive: true, force: true }));
for (const path of ['hub.mjs', 'hub', 'lib', 'bin', 'engine', 'configs', 'hooks']) {
  cpSync(join(root, path), join(fixture, path), { recursive: true });
}
symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir');
const env = {
  ...process.env,
  RELAY_DATA_DIR: join(fixture, 'data'),
  RELAY_STATE: join(fixture, 'data', 'bus.json'),
  RELAY_STORE: 'json',
  RELAY_HOST: '127.0.0.1',
  RELAY_AUTH: 'off',
  RELAY_DATABASE_URL: '',
  POSTGRES_URL: '',
  DATABASE_URL: '',
};
function runHub() {
  return spawnSync(process.execPath, [join(fixture, 'hub.mjs'), '--smoke'], {
    cwd: root, env, encoding: 'utf8', timeout: 15_000,
  });
}
function assertMissing(result, name) {
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  const lines = result.stderr.trim().split('\n');
  assert.equal(lines.length, 1, result.stderr);
  assert.ok(lines[0].includes(`missing ${join(fixture, 'configs', name)}`), result.stderr);
  assert.match(lines[0], /restore configs\/ from the same Trantor release alongside hub\.mjs/);
}
function restoreConfigs() {
  cpSync(join(root, 'configs'), join(fixture, 'configs'), { recursive: true });
}

test('hub smoke succeeds with release configs present', () => {
  const result = runHub();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /hub smoke ok/);
});

test('hub smoke succeeds with an orchestration policy, whose leases it never opens', () => {
  const policy = join(fixture, 'orchestration.json');
  writeFileSync(policy, JSON.stringify({ projects: { demo: { enabled: true, hub: 'http://127.0.0.1', mode: 'ask', concurrency: 1, hosts: [
    { machine: 'laptop', session: 'laptop:demo', pubkey: 'a'.repeat(64), checkout: fixture, agent: 'claude' },
    { machine: 'studio-mac', session: 'studio-mac:demo', pubkey: 'b'.repeat(64), checkout: fixture, agent: 'claude' }] } } }));
  const result = spawnSync(process.execPath, [join(fixture, 'hub.mjs'), '--smoke'], {
    cwd: root, env: { ...env, RELAY_AUTH: 'enforce', TRANTOR_ORCHESTRATION_FILE: policy }, encoding: 'utf8', timeout: 15_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /hub smoke ok/);
  assert.equal(existsSync(join(fixture, 'data', 'bus.json.leases')), false);
});

test('missing configs directory exits with one actionable line before imports', () => {
  rmSync(join(fixture, 'configs'), { recursive: true });
  try { assertMissing(runHub(), 'dispatcher-policy.json'); }
  finally { restoreConfigs(); }
});

for (const name of ['dispatcher-policy.json', 'model-catalog.json']) {
  test(`missing ${name} exits with one actionable line`, () => {
    rmSync(join(fixture, 'configs', name));
    try { assertMissing(runHub(), name); }
    finally { restoreConfigs(); }
  });
}

test('restart refuses missing configs before any service operations', () => {
  mkdirSync(join(fixture, 'deploy'));
  cpSync(join(root, 'deploy', 'restart-hub.sh'), join(fixture, 'deploy', 'restart-hub.sh'));
  rmSync(join(fixture, 'configs'), { recursive: true });
  try {
    const result = spawnSync('bash', [join(fixture, 'deploy', 'restart-hub.sh')], {
      cwd: root, env, encoding: 'utf8', timeout: 15_000,
    });
    assertMissing(result, 'dispatcher-policy.json');
  } finally { restoreConfigs(); }
});

test('npm package ships the required configs and startup preflight', () => {
  const result = spawnSync('npm', ['pack', '--dry-run', '--json', '--cache', join(output, 'npm-cache')], {
    cwd: root, encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  const shipped = new Set(JSON.parse(result.stdout)[0].files.map(file => file.path));
  for (const path of ['configs/dispatcher-policy.json', 'configs/model-catalog.json', 'hub/startup-config.mjs']) {
    assert.ok(shipped.has(path), `npm package missing ${path}`);
  }
});

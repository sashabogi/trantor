import '../isolate-bus.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const root = new URL('../../', import.meta.url).pathname;
function fixture(fail = false) {
  const dir = mkdtempSync(join(tmpdir(), 'setup-'));
  const home = join(dir, 'home'), repo = join(dir, 'repo'), bin = join(dir, 'bin');
  for (const path of [home, bin, join(repo, 'deploy')]) mkdirSync(path, { recursive: true });
  for (const name of ['setup.sh', 'node-path.sh', 'com.trantor.hub.plist']) cpSync(join(root, 'deploy', name), join(repo, 'deploy', name));
  mkdirSync(join(repo, 'engine/bin'), { recursive: true });
  for (const file of ['install.sh', 'services.json', 'service-value.py']) cpSync(join(root, 'engine', file), join(repo, 'engine', file));
  mkdirSync(join(repo, 'lib'), { recursive: true });
  for (const file of ['service-catalog.mjs', 'is-main.mjs']) cpSync(join(root, 'lib', file), join(repo, 'lib', file));
  writeFileSync(join(repo, 'engine/registry.template.json'), '{}');
  for (const name of ['scrooge', 'scrooge-diverge', 'scrooge-verify', 'scrooge-drift', 'scrooge-capabilities']) writeFileSync(join(repo, 'engine/bin', name), '#!/bin/sh\nexit 0\n');
  const stub = (name, text) => writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  stub('uname', 'echo Darwin');
  stub('launchctl', `echo "$*" >> "$HOME/launchctl.log"\n${fail ? 'exit 1' : 'exit 0'}`);
  stub('node', `case "$1" in */service-catalog.mjs) exec '${process.execPath}' "$@";; esac\nexit 0`);
  stub('npm', 'exit 0');
  stub('graft', 'if [ "$1" = skeleton ]; then echo graftProbe; fi');
  const run = () => spawnSync('/bin/bash', [join(repo, 'deploy/setup.sh')], {
    cwd: home, env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TRANTOR_NODE_CANDIDATES: join(bin, 'node') },
    encoding: 'utf8', timeout: 10000,
  });
  return { dir, home, bin, run };
}

test('setup creates LaunchAgents in an untouched home', () => {
  const t = fixture();
  try {
    const r = t.run();
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(t.home, 'Library/LaunchAgents/com.trantor.hub.plist')));
    assert.match(readFileSync(join(t.home, 'launchctl.log'), 'utf8'), /bootstrap/);
    assert.match(r.stdout, /hub service installed/);
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

test('failed hub bootstrap never claims installation and fails setup', () => {
  const t = fixture(true);
  try {
    mkdirSync(join(t.home, 'Library/LaunchAgents'), { recursive: true });
    const r = t.run();
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout, /✓ hub service installed/);
    assert.match(r.stdout + r.stderr, /did not load the hub service/);
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});


test('setup names each engine command, data directory, weekly job, global Graft and wake service', () => {
  const t = fixture();
  try {
    writeFileSync(join(t.bin, 'graft'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const r = t.run();
    assert.equal(r.status, 0, r.stderr);
    for (const name of ['scrooge', 'scrooge-diverge', 'scrooge-verify', 'scrooge-drift', 'scrooge-capabilities']) assert.ok(r.stdout.includes(`Command installed: ${t.home}/.local/bin/${name}`));
    for (const name of ['.token-scrooge', 'com.tokenscrooge.capabilities', '@nanonets/graft', 'com.trantor.wake-nudge']) assert.ok(r.stdout.includes(name), name);
  } finally { rmSync(t.dir, { recursive: true, force: true }); }
});

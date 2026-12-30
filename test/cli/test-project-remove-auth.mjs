import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { generate, signRequest, keyFile } from '../../lib/identity.mjs';
import { startTestHub } from '../lib/test-hub.mjs';

const root = resolve(import.meta.dirname, '../..');
mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
for (const location of ['home', 'elsewhere']) test(`remove signs for the target from ${location}, retaining scope refusals`, async () => {
  const dir = mkdtempSync(join(root, '.agent-bus-out/remove-auth-'));
  const home = join(dir, 'home'), bus = join(home, '.agent-bus'), folder = join(dir, 'target');
  for (const path of [bus, folder, join(bus, 'keys'), join(dir, 'bin'), join(dir, 'elsewhere')]) mkdirSync(path, { recursive: true });
  const hub = await startTestHub({ dir: join(dir, 'hub'), env: { HOME: home, AGENT_BUS_DIR: join(dir, 'hub'), RELAY_AUTH: 'enforce', RELAY_ENROLL: 'tofu', RELAY_STORE: 'json' } });
  try {
    const enroll = async (name, project) => {
      const identity = { ...generate(), name, kind: 'agent' };
      writeFileSync(keyFile(join(bus, 'keys'), name), JSON.stringify(identity));
      const path = '/enroll', body = JSON.stringify({ name, kind: 'agent', scopes: [{ project, role: 'write' }] });
      const response = await fetch(hub.base + path, { method: 'POST', body, headers: { 'content-type': 'application/json', ...signRequest(identity, { method: 'POST', path, body }) } });
      assert.equal(response.status, 200, await response.text());
    };
    await enroll('client:target', 'target');
    await enroll('client:elsewhere', 'elsewhere');
    const config = JSON.stringify({ projectFolders: { target: folder }, hubs: { target: hub.base } });
    writeFileSync(join(bus, 'config.json'), config);
    writeFileSync(join(folder, 'keep.txt'), 'recoverable');
    writeFileSync(join(dir, 'bin/herdr'), `#!${process.execPath}\nconsole.log(JSON.stringify({workspaces:[],agents:[]}));\n`, { mode: 0o755 });
    const cli = session => new Promise((resolveRun, reject) => {
      const child = spawn(process.execPath, [join(root, 'bin/cli.mjs'), 'project', 'remove', 'target', '--yes'], {
        cwd: location === 'home' ? home : join(dir, 'elsewhere'),
        env: { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, HOME: home, AGENT_BUS_DIR: bus, RELAY_URL: hub.base,
          RELAY_AGENT: 'client', RELAY_SESSION: session || '', TRANTOR_NO_KEYCHAIN: '1', GIT_CEILING_DIRECTORIES: dir },
      });
      let output = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
      child.on('error', reject); child.on('close', code => resolveRun({ code, output })); child.stdin.end();
    });
    const denied = await cli('client:elsewhere');
    assert.equal(denied.code, 1, denied.output); assert.match(denied.output, /hub returned 403/);
    assert.equal(readFileSync(join(bus, 'config.json'), 'utf8'), config); assert.ok(existsSync(folder));
    const allowed = await cli();
    assert.equal(allowed.code, 0, allowed.output); assert.equal(existsSync(folder), false);
    assert.equal(JSON.parse(readFileSync(join(bus, 'config.json'))).hubs.target, undefined);
  } finally { await hub.stop(); rmSync(dir, { recursive: true, force: true }); }
});

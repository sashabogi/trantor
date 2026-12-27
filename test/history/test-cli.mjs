import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stores, json } from './fixtures.mjs';
import { removeHistory, openHistory } from '../../lib/history/index.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
const home = mkdtempSync(join(root, '.agent-bus-out/history-cli-'));
const env = { ...process.env, HOME: home, AGENT_BUS_DIR: join(home, '.agent-bus'), TRANTOR_DEV_ROOT: join(home, 'development') };
function cli(args, file = 'bin/history.mjs') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, file), ...args], { env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('history CLI timed out')); }, 15000);
    child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('exit', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}
let checks = 0;
const equal = (actual, expected) => { assert.deepEqual(actual, expected); checks++; };
try {
  const own = stores(home, 'harbor');
  const cold = JSON.parse((await cli(['list', '--project', 'harbor'])).stdout);
  equal(cold.chats.length, 4);
  equal(cold.indexing, true);
  const reader = openHistory('harbor', { env });
  const deadline = Date.now() + 10000;
  while (reader.progress().indexing && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  equal(reader.progress().indexing, false);
  reader.close();
  for (let attempt = 0; attempt < 12; attempt++) {
    await removeHistory('harbor', env);
    const workers = await Promise.all([cli(['index-worker', '--project', 'harbor']), cli(['index-worker', '--project', 'harbor'])]);
    equal(workers.map(w => w.code), [0, 0]);
  }
  const list = await cli(['history', 'list', '--project', 'harbor', '--json'], 'bin/cli.mjs');
  equal(list.code, 0);
  equal(JSON.parse(list.stdout).total, 4);
  const search = await cli(['search', '--project', 'harbor', '--query', '"blue bridge"', '--json']);
  equal(JSON.parse(search.stdout).total, 8);
  for (const query of ['-blue', '--blue', '--help']) {
    const literal = await cli(['history', 'search', '--project', 'harbor', '--query=' + query, '--json'], 'bin/cli.mjs');
    equal(literal.code, 0);
    equal(JSON.parse(literal.stdout).total, query === '--help' ? 0 : 8);
  }
  appendFileSync(own.claude, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'Recently appended answer' } }) + '\n');
  const fresh = JSON.parse((await cli(['search', '--project', 'harbor', '--query', 'recently'])).stdout);
  equal(fresh.indexing, false);
  equal(fresh.total, 1);
  const show = await cli(['show', '--project', 'harbor', '--chat', 'codex:codex', '--around', '2', '--limit', '1', '--json']);
  equal(JSON.parse(show.stdout).turns[0].role, 'agent');
  equal((await cli(['show', '--project', '../outside', '--chat', 'x'])).code, 1);
  equal((await cli(['search', '--project', 'harbor', '--query', 'x', '--unexpected'])).code, 1);
  equal((await cli(['list', '--project', 'harbor', '--limit', '0'])).code, 1);
  equal((await cli(['list', '--project', 'harbor', '--before', 'invalid'])).code, 1);
  equal((await cli(['config', 'set', 'history.enabled', 'false', '--json'], 'bin/cli.mjs')).code, 0);
  equal(JSON.parse((await cli(['list', '--project', 'harbor'])).stdout).enabled, false);
  json(join(home, '.agent-bus/config.json'), { history: { enabled: true } });
  equal(JSON.parse((await cli(['forget', '--project', 'harbor', '--chat', 'codex:codex'])).stdout).forgotten, 1);
  equal(JSON.parse((await cli(['list', '--project', 'harbor'])).stdout).total, 3);
  stores(home, 'bay', '-bay');
  equal((await cli(['index-worker', '--project', 'bay'])).code, 0);
  json(join(home, '.agent-bus/config.json'), { history: { enabled: false } });
  const forget = await cli(['history', 'forget', '--project', 'bay', '--json'], 'bin/cli.mjs');
  equal(JSON.parse(forget.stdout).forgotten, 4);
  json(join(home, '.agent-bus/config.json'), { history: { enabled: true } });
  equal(JSON.parse((await cli(['list', '--project', 'bay'])).stdout).total, 0);
  equal(JSON.parse((await cli(['list', '--project', 'harbor'])).stdout).total, 3);
  await removeHistory('harbor', env);
  equal(existsSync(join(home, '.agent-bus/history/harbor.db')), false);
  json(join(home, '.agent-bus/config.json'), { history: { enabled: false } });
  const disabled = openHistory('harbor', { env });
  equal(disabled.search({ query: 'bridge' }).enabled, false);
  equal(existsSync(join(home, '.agent-bus/history/harbor.db')), false);
  disabled.close();
  console.log(`history CLI: ${checks} assertions passed`);
} finally { rmSync(home, { recursive: true, force: true }); }

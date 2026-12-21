// #17566: exercise the actual MCP move with a local hub and a gh fixture, never a live deployment.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startTestHub } from '../lib/test-hub.mjs';
import { drillEnv } from '../drill-env.mjs';
import { cardRow } from '../../lib/capture/status.mjs';
import { verify } from '../../lib/integrate.mjs';
import { deploymentVerdict, appendDeployment } from '../../lib/deploy-verification.mjs';

const root = resolve(import.meta.dirname, '../..');
mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
const dir = mkdtempSync(join(root, '.agent-bus-out/deploy-'));
const repo = join(dir, 'repo'), bins = join(dir, 'bin');
mkdirSync(repo); mkdirSync(bins);
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
git('init', '-q');
git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-qm', 'fixture');
const sha = git('rev-parse', 'HEAD');
git('remote', 'add', 'origin', 'git@github.com:fixture/project.git');
const fixture = join(dir, 'gh.json'), calls = join(dir, 'calls');
writeFileSync(join(bins, 'gh'), `#!${process.execPath}
import fs from 'node:fs';
const data = JSON.parse(fs.readFileSync(${JSON.stringify(fixture)}, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (data.absent) process.exit(1);
if (args[0] === 'auth') process.exit(0);
const path = args[1];
if (data.delayMs) await new Promise(resolve => setTimeout(resolve, data.delayMs));
const value = data[path];
if (value === undefined) process.exit(1);
console.log(JSON.stringify(args.includes('--slurp') ? [value] : value));
`, { mode: 0o755 });
const prefix = `repos/fixture/project`;
const statusPath = `${prefix}/commits/${sha}/status`;
const checkPath = `${prefix}/commits/${sha}/check-runs`;
const deployPath = `${prefix}/deployments?sha=${sha}&per_page=100`;
const base = { [statusPath]: { statuses: [] }, [checkPath]: { check_runs: [] }, [deployPath]: [] };
const set = data => writeFileSync(fixture, JSON.stringify({ ...base, ...data }));
set({});
const hub = await startTestHub({ dir });
const client = new Client({ name: 'deploy-drill', version: '1' });
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`PASS ${name}`); };
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'mcp.mjs')], cwd: repo,
    env: drillEnv({ HOME: dir, AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_URL: hub.base,
      RELAY_SESSION: 'seat:deployfixture', RELAY_PROJECT: 'deployfixture', PATH: `${bins}:${process.env.PATH}`, GRAFT_BIN: join(dir, 'absent-graft') }), stderr: 'pipe' }));
  const call = (name, args) => client.callTool({ name, arguments: args });
  const added = await call('relay_task_add', { title: 'deployment fixture', drill: 'inspect deployment result' });
  const id = Number(added.content[0].text.match(/card #(\d+)/)[1]);
  await call('relay_task_move', { id, status: 'doing' });
  const move = () => call('relay_task_move', { id, status: 'testing', note: `1 passed; verified at ${sha}` });
  set({ [statusPath]: { statuses: [{ context: 'Vercel', state: 'failure' }] } });
  let result = await move();
  check('failed Vercel status is named in move result', () => assert.match(result.content[0].text, /deploy-failed:.*Vercel/));
  const tasks = await (await fetch(`${hub.base}/tasks?project=deployfixture`)).json();
  check('card stores a visible deploy-failed mark', () => assert.ok(cardRow(tasks.tasks.find(t => t.id === id)).marks.some(m => m.kind === 'deploy-failed')));
  set({ [checkPath]: { check_runs: [{ name: 'Vercel production', status: 'completed', conclusion: 'action_required' }] } });
  result = await move();
  check('blocked deployment check is flagged', () => assert.match(result.content[0].text, /deploy-failed:.*Vercel production.*action_required/));
  set({ [deployPath]: [{ id: 12, environment: 'production' }], [`${prefix}/deployments/12/statuses?per_page=100`]: [{ state: 'error' }, { state: 'success' }] });
  result = await move();
  check('latest deployment status wins over older success', () => assert.match(result.content[0].text, /deploy-failed:.*production.*error/));
  set({ [deployPath]: [{ id: 12, environment: 'production' }], [`${prefix}/deployments/12/statuses?per_page=100`]: [{ state: 'success' }, { state: 'failure' }] });
  result = await move();
  check('a recovered deployment ignores its old failure', () => assert.match(result.content[0].text, /deploy: success/));
  set({ [checkPath]: { check_runs: [{ name: 'Vercel', status: 'completed', conclusion: 'success' }] } });
  result = await call('relay_task_move', { id, status: 'testing', note: `1 passed; verified at ${sha.slice(0, 7)}` });
  check('short verified sha resolves to the full commit for deployment lookup', () => assert.match(result.content[0].text, /deploy: success/));
  set({ [statusPath]: { statuses: [{ context: 'unit tests', state: 'failure' }] } });
  result = await move();
  check('unrelated CI failures are not called deployment failures', () => assert.match(result.content[0].text, /deploy: none/));
  set({ [checkPath]: null }); result = await move();
  check('malformed API evidence is skipped instead of success or an exception', () => assert.match(result.content[0].text, /deploy: skipped.*check runs/));
  set({ [statusPath]: { statuses: [{ context: 'Vercel', state: 'blocked' }] }, [checkPath]: null });
  result = await move();
  check('a known failure survives a partial API lookup', () => assert.match(result.content[0].text, /deploy-failed:.*blocked.*lookup incomplete/));
  const gate = await call('relay_verify_gate', { action: 'add', claim: 'fixture deployment is ready' });
  const gateId = Number(gate.content[0].text.match(/#(\d+)/)[1]);
  result = await call('relay_verify_gate', { action: 'resolve', id: gateId, note: `verified at ${sha}` });
  check('verification gate stays open on failed deployment', () => { assert.equal(result.isError, true); assert.match(result.content[0].text, /remains open.*\ndeploy-failed:/); });
  set({ [statusPath]: { statuses: [{ context: 'Vercel', state: 'pending' }] } });
  result = await move();
  check('pending is reported without failing the move', () => { assert.match(result.content[0].text, /deploy-pending:/); assert.equal(result.isError, undefined); });
  set({ [statusPath]: { statuses: [{ context: 'Vercel', state: 'success' }] } });
  result = await move();
  check('successful deployment is reported', () => assert.match(result.content[0].text, /deploy: success/));
  set({}); result = await move();
  check('absent deployment evidence is not success', () => assert.match(result.content[0].text, /deploy: none/));
  set({ absent: true }); result = await move();
  check('no gh login is skipped without failing', () => { assert.match(result.content[0].text, /deploy: skipped.*gh/); assert.equal(result.isError, undefined); });
  git('remote', 'remove', 'origin'); result = await move();
  check('no origin is skipped', () => assert.match(result.content[0].text, /deploy: skipped.*GitHub/));
  git('remote', 'add', 'origin', 'https://github.com/fixture/project.git');
  set({ [statusPath]: { statuses: [{ context: 'Vercel', state: 'failure' }] } });
  async function responsive(name, operation) {
    set({ delayMs: 1200 });
    writeFileSync(calls, '');
    let settled = false;
    const pending = operation().finally(() => { settled = true; });
    try {
      const deadline = Date.now() + 10000;
      while (!readFileSync(calls, 'utf8').includes(statusPath) && Date.now() < deadline) await delay(20);
      assert.ok(readFileSync(calls, 'utf8').includes(statusPath), 'gh entered the delayed API call');
      const listing = await call('relay_verify_gate', { action: 'list' });
      check(name, () => { assert.ok(listing.content.length); assert.equal(settled, false, 'another tool must finish before the slow lookup'); });
    } finally { await pending; }
  }
  await responsive('MCP serves another tool during a move deployment lookup', move);
  await responsive('MCP serves another tool during verification gate lookup', () => call('relay_verify_gate', { action: 'resolve', id: gateId, note: `verified at ${sha}` }));
  set({ [statusPath]: { statuses: [{ context: 'Vercel', state: 'failure' }] } });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bins}:${oldPath}`;
  try {
    const verdict = await verify(repo, 'exit 0');
    check('integration verify refuses failed deployment despite local green', () => { assert.equal(verdict.ok, false); assert.match(verdict.tail, /deploy-failed:.*Vercel/); });
    const expired = await deploymentVerdict(repo, sha, { timeoutMs: 0 });
    check('exhausted lookup budget skips without throwing', () => assert.equal(expired.state, 'skipped'));
    set({ delayMs: 3000 });
    const started = Date.now();
    const timedOut = await deploymentVerdict(repo, sha, { timeoutMs: 500 });
    check('slow gh is stopped within the shared deadline', () => { assert.equal(timedOut.state, 'skipped'); assert.ok(Date.now() - started < 2000); });
    set({ [statusPath]: { statuses: [{ context: 'Vercel', state: 'pending' }] } });
    const pending = await verify(repo, 'exit 0');
    check('integration pending deploy remains nonfatal', () => assert.equal(pending.ok, true));
  } finally { process.env.PATH = oldPath; }
  check('long notes retain the existing hollow and blast marks', () => {
    const note = appendDeployment(`HOLLOW: no diff — ${'e'.repeat(1900)}\nblast: unavailable`, { line: 'deploy-failed: Vercel (failure)' });
    assert.ok(note.length <= 2000);
    assert.deepEqual(cardRow({ log: [{ text: note }] }).marks.map(m => m.kind), ['hollow', 'deploy-failed', 'blast']);
  });
  check('GitHub requests use verified commit and all three APIs', () => {
    const log = readFileSync(calls, 'utf8');
    for (const path of [statusPath, checkPath, deployPath]) assert.ok(log.includes(path));
  });
} finally {
  await client.close();
  await hub.stop();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`${passed} passed`);

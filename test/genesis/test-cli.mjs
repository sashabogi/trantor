import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { drillEnv } from '../drill-env.mjs';
import { startTestHub } from '../lib/test-hub.mjs';
import { checkoutFor, resolveProject } from '../../lib/project.mjs';
const root = resolve('.'), scratch = join(root, '.agent-bus-out/18653');
mkdirSync(scratch, { recursive: true });
async function fixture(t) {
  const home = mkdtempSync(join(scratch, 'cli-'));
  const records = []; let fail = false; let projectNames = [];
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : null;
    records.push({ path: req.url.split('?')[0], body });
    const status = fail && req.url === '/task' ? 503 : 200;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status === 503 ? { error: 'Fixture temporarily unavailable' } : req.url === '/task' ? { task: { id: 42 } } : req.url.split('?')[0] === '/projects' ? { projects: projectNames.map(project => ({ project })) } : { ok: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); rmSync(home, { recursive: true, force: true }); });
  const env = drillEnv({ HOME: home, AGENT_BUS_DIR: join(home, '.agent-bus'), RELAY_URL: `http://127.0.0.1:${server.address().port}`, TRANTOR_DEV_ROOT: join(home, 'projects'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), TRANTOR_NO_UPDATE_CHECK: '1' });
  for (const key of Object.keys(env)) if (/^GIT_(AUTHOR|COMMITTER|DIR|WORK_TREE|INDEX|CONFIG_COUNT)/.test(key)) delete env[key];
  const git = (dir, ...args) => spawnSync('git', args, { cwd: dir, env, encoding: 'utf8', timeout: 10000 });
  git(home, 'config', '--global', 'user.name', 'Example User'); git(home, 'config', '--global', 'user.email', 'user@example.test');
  const run = args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'bin/new.mjs'), ...args], { cwd: home, env, timeout: 30000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
    child.on('error', reject); child.on('close', status => resolve({ status, stdout, stderr }));
  });
  const dir = join(home, 'Design über all'); mkdirSync(dir); writeFileSync(join(dir, 'DESIGN.md'), '# Files\n');
  return { home, dir, env, git, run, records, failTask: value => fail = value, names: value => projectNames = value };
}
test('folder CLI creates a single commit, maps name, reports steps and never registers a seat', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.dir, '.env'), 'fixture');
  const inspection = await f.run(['--inspect', f.dir, '--json']);
  assert.equal(inspection.status, 0, inspection.stderr); assert.equal(JSON.parse(inspection.stdout).git, 'none');
  const made = await f.run(['portal', '--folder', f.dir, '--permissions', 'ask', '--json']);
  assert.equal(made.status, 0, made.stderr);
  const result = JSON.parse(made.stdout); assert.equal(result.project, 'portal'); assert.equal(result.dir, f.dir); assert.equal(result.card, 42);
  assert.equal(f.git(f.dir, 'rev-list', '--count', 'HEAD').stdout.trim(), '1');
  assert.equal(f.git(f.dir, 'remote').stdout, '');
  assert(!f.git(f.dir, 'ls-files').stdout.includes('.env'));
  assert.equal(checkoutFor('portal', f.env), f.dir); assert.equal(resolveProject(f.dir, f.env), 'portal');
  assert(readFileSync(join(f.dir, 'CLAUDE.md'), 'utf8').includes('DESIGN.md'));
  assert(!readFileSync(join(f.dir, 'CLAUDE.md'), 'utf8').includes('No project brief was supplied'));
  assert(existsSync(join(f.dir, '.git/hooks/post-commit')));
  assert(!f.records.some(r => r.path === '/register'));
  const events = made.stderr.split('\n').filter(l => l.startsWith('genesis-progress ')).map(l => JSON.parse(l.slice(17)));
  assert.deepEqual(events.map(e => [e.step, e.state]), [['git','running'],['git','done'],['version','running'],['version','done'],['project','running'],['project','done']]);
  const again = await f.run(['portal', '--folder', f.dir, '--permissions', 'ask', '--json']);
  assert.notEqual(again.status, 0); assert.match(again.stderr, /already the project portal/);
});
test('a failed hub step resumes without another commit or rewriting the person files', async t => {
  const f = await fixture(t); const args = ['retry', '--folder', f.dir, '--permissions', 'ask', '--json'];
  f.failTask(true); const first = await f.run(args); assert.notEqual(first.status, 0); assert.match(first.stderr, /Fixture temporarily/);
  const sha = f.git(f.dir, 'rev-parse', 'HEAD').stdout;
  writeFileSync(join(f.dir, 'after-failure.md'), 'Do not commit my next work.');
  f.failTask(false); const next = await f.run(args); assert.equal(next.status, 0, next.stderr);
  assert.equal(f.git(f.dir, 'rev-parse', 'HEAD').stdout, sha);
  assert(!f.git(f.dir, 'ls-files').stdout.includes('after-failure.md'));
  assert.equal(readFileSync(join(f.dir, 'DESIGN.md'), 'utf8'), '# Files\n');
  assert.equal(f.records.filter(r => r.path === '/project').length, 1);
});
test('new own folder, clone, and old parent/adopt forms keep their directory meanings', async t => {
  const f = await fixture(t);
  const own = join(f.home, 'some', 'idea'); mkdirSync(join(f.home, 'some'));
  const made = await f.run(['idea-name', '--folder', own, '--permissions', 'ask', '--json']); assert.equal(made.status, 0, made.stderr);
  const clone = join(f.home, 'copy');
  const copied = await f.run(['copied', '--folder', clone, '--from', own, '--permissions', 'ask', '--json']);
  assert.equal(copied.status, 0, copied.stderr); assert.equal(JSON.parse(copied.stdout).dir, clone);
  const legacy = await f.run(['legacy', '--dir', join(f.home, 'parent'), '--permissions', 'ask', '--json']);
  assert.equal(legacy.status, 0, legacy.stderr); assert.equal(JSON.parse(legacy.stdout).dir, join(f.home, 'parent', 'legacy'));
  const adopted = join(f.home, 'parent', 'adopted'); mkdirSync(adopted); writeFileSync(join(adopted, 'README.md'), 'existing');
  const adoption = await f.run(['adopted', '--dir', join(f.home, 'parent'), '--adopt', '--permissions', 'ask', '--json']);
  assert.equal(adoption.status, 0, adoption.stderr); assert.equal(readFileSync(join(adopted, 'README.md'), 'utf8'), 'existing');
});

test('real isolated hub has the project and one card but no genesis peer', async t => {
  const f = await fixture(t);
  const hubDir = join(f.home, 'isolated-hub'); mkdirSync(hubDir);
  const hub = await startTestHub({ dir: hubDir }); t.after(() => hub.stop());
  f.env.RELAY_URL = hub.base;
  const made = await f.run(['real-folder', '--folder', f.dir, '--permissions', 'ask', '--json']);
  assert.equal(made.status, 0, made.stderr);
  const peers = await (await fetch(hub.base + '/peers?project=real-folder')).json();
  assert(!JSON.stringify(peers).includes('genesis:real-folder'), JSON.stringify(peers));
  const board = await (await fetch(hub.base + '/tasks?project=real-folder')).json();
  assert.equal(board.tasks.length, 1, JSON.stringify(board));
  assert.equal(board.tasks[0].title, 'genesis: real-folder');
});

test('a name already on the hub is refused before touching the folder', async t => {
  const f = await fixture(t); f.names(['taken']);
  const result = await f.run(['taken', '--folder', f.dir, '--permissions', 'ask', '--json']);
  assert.notEqual(result.status, 0); assert.match(result.stderr, /name taken is already taken/);
  assert.equal(existsSync(join(f.dir, '.git')), false); assert.equal(existsSync(join(f.dir, 'CLAUDE.md')), false);
  assert(!f.records.some(r => r.path === '/project' || r.path === '/task'));
});

test('creation errors are plain sentences with the step only in the progress field', async t => {
  const f = await fixture(t);
  const result = await f.run(['invalid/name', '--folder', f.dir, '--permissions', 'ask', '--json']);
  assert.notEqual(result.status, 0);
  const lines = result.stderr.trim().split('\n');
  const failed = lines.filter(line => line.startsWith('genesis-progress ')).map(line => JSON.parse(line.slice(17))).find(event => event.state === 'failed');
  assert.equal(failed.step, 'git'); assert.match(failed.detail, /^Use a project name/);
  assert.equal(lines.at(-1), failed.detail);
});

// #17622: exercise the public CLI with isolated state, HTTP and herdr.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { removalPlan } from '../../lib/project-remove.mjs';

const root = resolve('.');
const mac = process.platform === 'darwin';
const trashOf = home => join(home, mac ? '.Trash' : '.local/share/Trash/files');
mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
async function fixture(run) {
  const dir = mkdtempSync(join(root, '.agent-bus-out/remove-'));
  const bus = join(dir, 'bus'), home = join(dir, 'home'), folder = join(dir, 'projects', 'drill-remove');
  for (const path of [bus, home, folder, join(dir, 'bin'), join(dir, 'cwd')]) mkdirSync(path, { recursive: true });
  let peers = [], agents = [], failClose = false;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ peers }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const config = { projectsRoot: join(dir, 'projects'), hubs: { 'drill-remove': url, keep: url },
    projectLens: { 'drill-remove': 'code', keep: 'graph' }, rightPanel: { 'drill-remove': {}, keep: {} },
    codeModeProjects: ['drill-remove', 'keep'], projectFolders: { 'drill-remove': folder }, untouched: true };
  writeFileSync(join(bus, 'config.json'), JSON.stringify(config));
  writeFileSync(join(bus, 'autonomy.json'), JSON.stringify({ defaults: {}, projects: { 'drill-remove': {}, keep: {} } }));
  writeFileSync(join(bus, 'crew-windows.txt'), 'drill-remove\therdrws\t__ws__\tw7\nkeep\therdrws\t__ws__\tw8\n');
  writeFileSync(join(bus, 'orch-sessions.txt'), 'drill-remove\told-session\nkeep\tkeep-session\n');
  writeFileSync(join(folder, 'valuable.txt'), 'keep this content');
  writeFileSync(join(dir, 'bin', 'herdr'), `#!${process.execPath}\nimport {readFileSync,appendFileSync} from 'node:fs';\nconst args=process.argv.slice(2);\nappendFileSync(${JSON.stringify(join(dir, 'herdr.log'))},args.join(' ')+'\\n');\nconst s=JSON.parse(readFileSync(${JSON.stringify(join(dir, 'herdr-state.json'))},'utf8'));\nif(args[0]==='workspace'&&args[1]==='list') console.log(JSON.stringify({workspaces:[{workspace_id:'w7',label:'trantor:drill-remove'},{workspace_id:'w8',label:'trantor:keep'}]}));\nelse if(args[0]==='agent') console.log(JSON.stringify({agents:s.agents}));\nelse if(args[1]==='close') process.exit(s.failClose?1:0);\nelse process.exit(2);\n`, { mode: 0o755 });
  const cli = (args = ['--yes'], input = '', extra = {}) => new Promise((resolveRun, reject) => {
    writeFileSync(join(dir, 'herdr-state.json'), JSON.stringify({ agents, failClose }));
    const env = { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, HOME: home, GIT_CEILING_DIRECTORIES: dir, AGENT_BUS_DIR: bus, RELAY_URL: url, RELAY_SESSION: 'drill-client:drill-remove', ...extra };
    const child = spawn(process.execPath, [join(root, 'bin/cli.mjs'), 'project', 'remove', 'drill-remove', ...args], { cwd: join(dir, 'cwd'), env });
    let output = '';
    child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
    child.on('error', reject); child.on('close', code => resolveRun({ code, output })); child.stdin.end(input);
  });
  try { await run({ dir, bus, home, folder, config, cli, requests, setPeers: p => peers = p, setAgents: a => agents = a, failClose: () => failClose = true }); }
  finally { await new Promise(r => server.close(r)); rmSync(dir, { recursive: true, force: true }); }
}

test('remove previews, backs up rows, preserves neighbors and moves content into the Trash', () => fixture(async f => {
  const result = await f.cli(); assert.equal(result.code, 0, result.output);
  assert.match(result.output, /Trash/); assert.equal(existsSync(f.folder), false);
  const cfg = JSON.parse(readFileSync(join(f.bus, 'config.json')));
  assert.equal(cfg.hubs['drill-remove'], undefined); assert.equal(cfg.hubs.keep, f.config.hubs.keep);
  assert.deepEqual(cfg.codeModeProjects, ['keep']); assert.equal(cfg.projectLens['drill-remove'], undefined);
  assert.equal(cfg.rightPanel['drill-remove'], undefined); assert.equal(cfg.projectFolders['drill-remove'], undefined);
  assert.equal(cfg.untouched, true);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(f.bus, 'autonomy.json'))).projects), ['keep']);
  for (const name of ['crew-windows.txt', 'orch-sessions.txt']) {
    const value = readFileSync(join(f.bus, name), 'utf8'); assert.doesNotMatch(value, /drill-remove/); assert.match(value, /keep/);
  }
  const entries = readdirSync(trashOf(f.home)); assert.equal(entries.length, 1);
  assert.equal(readFileSync(join(trashOf(f.home), entries[0], 'valuable.txt'), 'utf8'), 'keep this content');
  if (!mac) assert.match(readFileSync(join(f.home, '.local/share/Trash/info', `${entries[0]}.trashinfo`), 'utf8'), /Path=.*drill-remove/);
  assert.match(readFileSync(join(f.dir, 'herdr.log'), 'utf8'), /workspace close w7/);
  assert.doesNotMatch(readFileSync(join(f.dir, 'herdr.log'), 'utf8'), /workspace close w8/);
  const backup = readdirSync(f.bus).find(n => n.startsWith('project-remove-backup-'));
  assert.ok(backup);
  assert.equal(readFileSync(join(f.bus, backup, 'config.json'), 'utf8'), JSON.stringify(f.config));
  assert.ok(f.requests.every(r => r === 'POST /enroll' || r.startsWith('GET /peers?project=drill-remove')));
}));

test('without --yes cancellation preserves files and does not close workspace', () => fixture(async f => {
  const result = await f.cli([], 'no\n'); assert.equal(result.code, 0, result.output);
  assert.equal(readFileSync(join(f.bus, 'config.json'), 'utf8'), JSON.stringify(f.config));
  assert.ok(existsSync(f.folder));
}));

test('live hub peer blocks removal', () => fixture(async f => {
  f.setPeers([{ session: 'busy:drill-remove', project: 'drill-remove', online: true }]);
  const result = await f.cli(); assert.notEqual(result.code, 0); assert.match(result.output, /live session/i); assert.ok(existsSync(f.folder));
}));

test('live herdr agent blocks removal even when hub peers are empty', () => fixture(async f => {
  f.setAgents([{ pane_id: 'w7:p1' }]);
  const result = await f.cli(); assert.notEqual(result.code, 0); assert.match(result.output, /live session/i); assert.ok(existsSync(f.folder));
}));

test('workspace close failure leaves project and config recoverable', () => fixture(async f => {
  f.failClose(); const result = await f.cli(); assert.notEqual(result.code, 0);
  assert.ok(existsSync(f.folder)); assert.equal(readFileSync(join(f.bus, 'config.json'), 'utf8'), JSON.stringify(f.config));
}));

test('missing folder still removes stale rows', () => fixture(async f => {
  rmSync(f.folder, { recursive: true }); const result = await f.cli(); assert.equal(result.code, 0, result.output);
  assert.equal(JSON.parse(readFileSync(join(f.bus, 'config.json'))).hubs['drill-remove'], undefined);
}));

test('malformed config and own workspace fail closed', () => fixture(async f => {
  let result = await f.cli(['--yes'], '', { HERDR_WORKSPACE_ID: 'w7' }); assert.notEqual(result.code, 0); assert.ok(existsSync(f.folder));
  writeFileSync(join(f.bus, 'autonomy.json'), '{broken'); result = await f.cli(); assert.notEqual(result.code, 0); assert.ok(existsSync(f.folder));
}));


test('positive confirmation removes the folder', () => fixture(async f => {
  const result = await f.cli([], 'yes\n'); assert.equal(result.code, 0, result.output); assert.equal(existsSync(f.folder), false);
}));

test('unverifiable peer response leaves all project state intact', () => fixture(async f => {
  f.setPeers([{ session: 'unknown:drill-remove' }]);
  const result = await f.cli(); assert.notEqual(result.code, 0); assert.match(result.output, /Cannot verify/);
  assert.equal(readFileSync(join(f.bus, 'config.json'), 'utf8'), JSON.stringify(f.config)); assert.ok(existsSync(f.folder));
}));

test('a configured home folder is never trashed', () => fixture(async f => {
  rmSync(f.folder, { recursive: true });
  f.config.projectFolders['drill-remove'] = f.home;
  writeFileSync(join(f.bus, 'config.json'), JSON.stringify(f.config));
  const result = await f.cli(); assert.notEqual(result.code, 0); assert.match(result.output, /protected folder/);
  assert.ok(existsSync(f.home));
}));

test('Trash keeps an existing item of the same project name', () => fixture(async f => {
  const prior = join(trashOf(f.home), 'drill-remove');
  mkdirSync(prior, { recursive: true }); writeFileSync(join(prior, 'old.txt'), 'previous removal');
  const result = await f.cli(); assert.equal(result.code, 0, result.output);
  assert.equal(readFileSync(join(prior, 'old.txt'), 'utf8'), 'previous removal');
  assert.equal(readdirSync(trashOf(f.home)).length, 2);
}));

test('an agent working in the folder from another workspace blocks removal', () => fixture(async f => {
  f.setAgents([{ pane_id: 'w9:p1', cwd: f.folder }]);
  const result = await f.cli(); assert.notEqual(result.code, 0); assert.match(result.output, /live session/i); assert.ok(existsSync(f.folder));
}));

test('a folder that holds other projects is never trashed', () => fixture(async f => {
  for (const name of ['one', 'two']) mkdirSync(join(f.folder, name, '.git'), { recursive: true });
  const result = await f.cli(); assert.notEqual(result.code, 0); assert.match(result.output, /a folder of projects/); assert.ok(existsSync(f.folder));
}));

test('a declared seat of another project inside the folder blocks removal, its own seat goes away', () => fixture(async f => {
  const save = seats => writeFileSync(join(f.bus, 'config.json'), JSON.stringify({ ...f.config, seats }));
  const own = { dir: f.folder, agent: 'claude' };
  save({ 'drill-remove': own, keep: { dir: join(f.folder, 'inner'), agent: 'claude' } });
  let result = await f.cli(); assert.notEqual(result.code, 0); assert.match(result.output, /contains project keep/); assert.ok(existsSync(f.folder));
  save({ 'drill-remove': own });
  result = await f.cli(); assert.equal(result.code, 0, result.output);
  assert.deepEqual(JSON.parse(readFileSync(join(f.bus, 'config.json'))).seats, {});
}));

// A case-insensitive disk opens the folder under another spelling; its listing still has the real name.
test('a name that differs only in case is refused', () => fixture(async f => {
  const env = { HOME: f.home, AGENT_BUS_DIR: f.bus };
  assert.equal(removalPlan('drill-remove', env).folder, f.folder);
  assert.throws(() => removalPlan('drill-remove', env, () => ['Drill-Remove']), /named exactly/);
}));

test('no answer means no removal', () => fixture(async f => {
  const result = await f.cli([]); assert.equal(result.code, 0, result.output); assert.match(result.output, /Cancelled/);
  assert.ok(existsSync(f.folder)); assert.equal(readFileSync(join(f.bus, 'config.json'), 'utf8'), JSON.stringify(f.config));
}));

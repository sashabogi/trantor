import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { cltInstallScript } from '../../lib/machine-setup/clt.mjs';
import { checkMachine } from '../../lib/machine-check.mjs';
import { showMachine } from '../../lib/machine-manage/show.mjs';
import { inventory, frame } from './machine-check-fixture.mjs';
import { gitScript } from '../../lib/machine-setup/git.mjs';
import { setupMachine } from '../../lib/machine-setup/setup.mjs';
import { addProjects } from '../../lib/machine-manage/changes.mjs';
import { reasonOf } from '../../lib/machine-setup/reason.mjs';
import { cleanupProjectsScript } from '../../lib/machine-setup/registry.mjs';
import { configScript, PREFIX } from '../../lib/machine-setup/scripts.mjs';
function fixture(t) {
  const base = new URL('../../.agent-bus-out/', import.meta.url);
  mkdirSync(base, { recursive: true });
  const home = mkdtempSync(join(base.pathname, 'git-check-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, '.local/bin'); mkdirSync(bin, { recursive: true });
  const id = '11111111-1111-4111-8111-111111111111';
  const bus = join(home, '.agent-bus'); mkdirSync(join(bus, 'machine-ssh', id), { recursive: true });
  writeFileSync(join(bus, 'machine-ssh', id, 'config'), 'Host fixture\n', { mode: 0o600 });
  const config = { machines: { fixture: { ssh: 'worker@fixture', join: { id } } } };
  writeFileSync(join(bus, 'config.json'), JSON.stringify(config));
  const env = { ...process.env, HOME: home, AGENT_BUS_DIR: bus, PATH: `${bin}:${process.env.PATH}` };
  const stub = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const shell = script => spawnSync('/bin/sh', ['-s'], { input: script, env, encoding: 'utf8', timeout: 5000 });
  return { home, bus, config, env, stub, shell };
}
test('a failing Apple style Git exits with one actionable reason', t => {
  const w = fixture(t);
  w.stub('uname', 'echo Darwin');
  w.stub('git', 'echo "xcode-select: error: No developer tools were found" >&2; exit 1');
  const result = w.shell(gitScript);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Git is missing on this Mac\..*xcode-select --install.*\n$/);
  assert(!existsSync(join(w.home, 'development')));
});
for (const mode of ['setup', 'add']) test(`${mode}: missing Git stops before any project mutation or heartbeat`, async t => {
  const w = fixture(t), events = [], touched = [];
  w.stub('uname', 'echo Darwin');
  w.stub('git', 'echo "xcode-select: error: No developer tools were found" >&2; exit 1');
  const deps = { ...w, emit: row => events.push(row), checkout: () => w.home, hubInfo: () => ({ url: 'https://hub.example' }),
    run: async (command, args, opts) => {
      if (command === 'git') return 'a'.repeat(40);
      if (args.at(-1).includes('machine self --json --check-data')) return JSON.stringify({ check: { listed: true, projects: [] } });
      if (String(opts.input).includes('git_works')) { const result = w.shell(opts.input); assert.equal(result.status, 1); throw Object.assign(new Error('ssh exited 1.'), { diagnostic: result.stderr }); }
      touched.push(opts.input); throw new Error('unexpected mutation');
    }, enroll: () => assert.fail('must not enroll'), check: () => assert.fail('must stop') };
  const result = mode === 'setup' ? await setupMachine('fixture', { projects: ['one', 'two'] }, deps) : await addProjects('fixture', { projects: ['one', 'two'] }, deps);
  assert.equal(result.ok, false); assert.deepEqual(touched, []);
  assert.equal(events.filter(row => row.state === 'failed').length, 1);
  assert.equal(result.steps[0].id, 'git');
  assert(!existsSync(join(w.home, 'development')));
  assert.deepEqual(JSON.parse(readFileSync(join(w.bus, 'config.json'))), w.config);
});
test('cleanup removes empty leftovers and stale rows but keeps content and successful copies', t => {
  const w = fixture(t), development = join(w.home, 'development');
  for (const name of ['empty', 'content', 'copied']) mkdirSync(join(development, name), { recursive: true });
  writeFileSync(join(development, 'content', 'keep.txt'), 'unfinished work');
  const git = args => { const r = spawnSync('git', args, { encoding: 'utf8', timeout: 5000 }); assert.equal(r.status, 0, r.stderr); };
  git(['init', '-q', join(development, 'copied')]);
  git(['-C', join(development, 'copied'), '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture']);
  const names = ['empty', 'content', 'copied'];
  const config = { hubs: Object.fromEntries(names.map(n => [n, 'https://hub.example'])), projectFolders: Object.fromEntries(names.map(n => [n, join(development, n)])) };
  writeFileSync(join(w.bus, 'config.json'), JSON.stringify(config));
  mkdirSync(join(w.home, '.local/share/trantor-machine'), { recursive: true });
  const projectsFile = join(w.home, '.local/share/trantor-machine/projects.json');
  writeFileSync(projectsFile, JSON.stringify(names));
  const result = w.shell(cleanupProjectsScript(names.map(project => ({ project }))).replace(PREFIX, 'set -eu\n'));
  assert.equal(result.status, 0, result.stderr);
  assert(!existsSync(join(development, 'empty')));
  assert.equal(readFileSync(join(development, 'content/keep.txt'), 'utf8'), 'unfinished work');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(w.bus, 'config.json'))).hubs), ['copied']);
  assert.deepEqual(JSON.parse(readFileSync(projectsFile)), ['copied']);
  const register = w.shell(configScript(names.map(project => ({ project, hub: 'https://hub.example' }))).replace(PREFIX, 'set -eu\n'));
  assert.equal(register.status, 0, register.stderr);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(w.bus, 'config.json'))).hubs), ['copied']);
});
test('a Git that hangs or a disk that is away takes no project off the machine', t => {
  const w = fixture(t), development = join(w.home, 'development'), slow = join(development, 'slow');
  mkdirSync(join(slow, '.git'), { recursive: true });
  const away = join(w.home, 'not-mounted/away');
  const config = { hubs: { slow: 'https://hub.example', away: 'https://hub.example' }, projectFolders: { slow, away } };
  writeFileSync(join(w.bus, 'config.json'), JSON.stringify(config));
  mkdirSync(join(w.home, '.local/share/trantor-machine'), { recursive: true });
  const projectsFile = join(w.home, '.local/share/trantor-machine/projects.json');
  writeFileSync(projectsFile, JSON.stringify(['slow', 'away']));
  w.stub('git', 'exec sleep 30');
  const result = w.shell(cleanupProjectsScript([{ project: 'slow' }]).replace(PREFIX, 'set -eu\n').replaceAll('timeout:5000', 'timeout:200'));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(projectsFile)), ['slow', 'away']);
  assert.deepEqual(JSON.parse(readFileSync(join(w.bus, 'config.json'))), config);
});
test('unexpected remote failures keep a scrubbed last line and only lost connections blame SSH', () => {
  assert.equal(reasonOf({ message: 'ssh exited 1.', diagnostic: 'first\nfatal: /Users/fixture/project is full' }, 'projects'), 'fatal: ~/project is full');
  assert.equal(reasonOf({ diagnostic: 'error: password=private-value' }, 'projects'), 'error: password=[REDACTED]');
  assert.match(reasonOf({ connectionLost: true }, 'projects'), /Check SSH connectivity/);
});
test('the system Git launcher is never invoked without Apple developer tools', t => {
  const w = fixture(t);
  w.stub("uname", "echo Darwin"); w.stub("xcode-select", "exit 1");
  const guard = `command() { echo /usr/bin/git; }; git() { echo DIALOG >&2; return 1; };\n`;
  const result = w.shell(guard + gitScript);
  assert.equal(result.status, 1);
  assert(!result.stderr.includes('DIALOG'));
  assert.match(result.stderr, /Git is missing on this Mac/);
});
test('machine check and show expose missing Git and the install command', t => {
  const w = fixture(t);
  const run = (_command, args) => {
    if (args.includes('-G')) return 'user worker\nport 22';
    if (args.at(-1).includes('capture hub_')) return frame('hub_0', '200');
    return inventory({ os: ['Darwin'], git: ['', 1], git_install: ['xcode-select --install'] });
  };
  const report = checkMachine('worker@fixture', run);
  assert.equal(report.steps.find(row => row.id === 'git').state, 'missing');
  const shown = showMachine('fixture', { config: w.config, run });
  assert(shown.missing.includes('git'));
  assert.equal(shown.ready, false);
  assert.equal(shown.gitInstall, 'xcode-select --install');
  assert.match(shown.reason, /Git is missing on this Mac/);
});
test('the administrator script installs only Apple CLT and preserves an existing marker', t => {
  const w = fixture(t), marker = join(w.home, 'install-marker');
  w.stub('uname', 'echo Darwin');
  w.stub('git', '[ -f "$HOME/installed" ]');
  w.stub('softwareupdate', `printf '%s\n' "$*" >> "$HOME/updates"; if [ "$1" = --list ]; then echo '* Label: Command Line Tools for Xcode-fixture'; else touch "$HOME/installed"; fi`);
  writeFileSync(marker, 'existing');
  const script = 'set -eu\nsystem=Darwin\n' + cltInstallScript.replaceAll('/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress', marker);
  const result = w.shell(script);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Installing Apple Command Line Tools/);
  assert.match(readFileSync(join(w.home, 'updates'), 'utf8'), /--install Command Line Tools for Xcode-fixture --agree-to-license/);
  assert.equal(readFileSync(marker, 'utf8'), 'existing');
});
test('an unavailable Apple update gives a next step and removes its own marker', t => {
  const w = fixture(t), marker = join(w.home, 'install-marker');
  w.stub('uname', 'echo Darwin'); w.stub('git', 'exit 1'); w.stub('softwareupdate', 'exit 1');
  const script = 'set -eu\nsystem=Darwin\n' + cltInstallScript.replaceAll('/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress', marker);
  const result = w.shell(script);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /xcode-select --install/);
  assert(!existsSync(marker));
});

#!/usr/bin/env node
// #17965: the turn end and the guardian spare the same programs, and the status counts and names what
// an agent session left sitting idle.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { markerEnvironment, linuxStat } from '../../lib/guardian/processes.mjs';
import { redactProgramArguments } from '../../lib/guardian/protection.mjs';
import { Guardian } from '../../lib/guardian/rules.mjs';
import { decodeGuardian, guardianLine } from '../../lib/guardian/summary.mjs';
import { keptAtTurnEnd, markedEnv, members } from '../../lib/process-tree.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MIN = 60_000, HOUR = 60 * MIN, MB = 1024 ** 2;
const HELPERS = ['crew-runner.mjs', 'helper-runner.mjs', 'helper-watch.mjs', 'orchestrate.mjs', 'duty.mjs',
  'duty-nudge-watch.mjs', 'wake-nudge.mjs', 'resource-guardian.mjs', 'balances-agent.mjs', 'hub.mjs', 'seats.mjs',
  'herdr-agent.mjs', 'handoff-now.mjs', 'close-after-handoff.mjs', 'summarize.mjs', 'focus-title.mjs'];
const DATABASES = ['postgres', 'redis-server', 'mysqld', 'mongod'];
const SERVICES = ['colima', 'limactl', 'lima', 'dockerd', 'com.docker.backend', 'qemu-system-aarch64', 'vfkit',
  'ssh-agent', 'gpg-agent', 'ollama', 'tailscaled', 'herdr'];

// What the sampler hands the guardian: the arguments are gone, what they told is kept.
const row = (pid, ppid, env, { argv = ['node'], ...more } = {}) => redactProgramArguments({ pid, ppid, start: `s${pid}`,
  startedAt: 0, rss: 50 * MB, cpuMs: 1000, command: basename(argv[0]), executable: argv[0], argv, env: { ...env }, ...more });
const turn = (marks = 'aa') => ({ RELAY_SESSION: 'seat-a:example', TRANTOR_RUN_MARKS: marks, TRANTOR_TURN_MARK: 'aa' });
const session = { CLAUDE_CODE_SESSION_ID: 'orch-1' };
const guardian = (more = {}) => new Guardian({ now: () => HOUR, signal: () => {}, inspect: () => null, ...more });
const listed = (command, marks) => ({ command, marks });

async function ended(rows) {
  const got = await guardian().sample(rows);
  return { picked: got.selected.flatMap(tree => tree.rows.map(one => one.pid)), leftovers: got.leftovers };
}

for (const name of HELPERS) {
  test(`${name} left by a turn is spared by the turn end and by the guardian`, async () => {
    assert.equal(keptAtTurnEnd(listed(`/usr/bin/node /x/${name} --flag`, ['aa']), 'aa'), true);
    const own = row(20, 1, turn(), { argv: ['/usr/bin/node', `/x/${name}`], rss: 2 * 1024 * MB });
    const got = await ended([own]);
    assert.deepEqual(got.picked, []);
    assert.equal(got.leftovers.count, 0);
    // Started by a test run inside the turn it carries a further mark.
    assert.equal(keptAtTurnEnd(listed(`/usr/bin/node /x/${name}`, ['aa', 'bb']), 'aa'), false);
    const tested = row(20, 1, turn('aa,bb'), { argv: ['/usr/bin/node', `/x/${name}`] });
    assert.deepEqual((await ended([tested])).picked, tested.protection ? [] : [20]);
  });
}

test('the helper list is the one both use, hub.mjs and handoff-now.mjs included', async () => {
  const shared = await import('../../lib/spared.mjs');
  assert.deepEqual([...shared.HELPERS].sort(), [...HELPERS].sort());
});

test('a service left by a turn is not picked, nor what hangs under it', async () => {
  for (const name of SERVICES) {
    const rows = [row(20, 1, turn(), { argv: [`/opt/bin/${name}`] }), row(21, 20, turn())];
    assert.equal(keptAtTurnEnd(listed(`/opt/bin/${name} run`, ['aa']), 'aa'), true, name);
    assert.deepEqual((await ended(rows)).picked, [], name);
  }
});

test('a spared process under an orphan is left out of the stop', async () => {
  const rows = [row(20, 1, turn()), row(21, 20, turn(), { argv: ['node', '/x/hub.mjs'] }), row(22, 21, turn())];
  assert.deepEqual((await ended(rows)).picked, [20]);
});

test('docker as a command line client is no service', () => {
  assert.equal(keptAtTurnEnd(listed('/usr/local/bin/docker logs -f x', ['aa']), 'aa'), false);
  assert.equal(keptAtTurnEnd(listed('/usr/local/bin/dockerd', ['aa']), 'aa'), true);
});

test('a database server the turn started stays, one a test run started is stopped with its workers', () => {
  for (const name of DATABASES) {
    assert.equal(keptAtTurnEnd(listed(`/opt/bin/${name} -D data`, ['aa']), 'aa'), true, name);
    assert.equal(keptAtTurnEnd(listed(`/opt/bin/${name} -D data`, ['aa', 'bb']), 'aa'), false, name);
  }
  // Postgres writes its workers' titles over their environment, so they show no mark.
  const one = (pid, ppid, command, marks) => ({ pid, ppid, pgid: pid, command, marks });
  const rows = [one(20, 1, 'postgres -D own', ['aa']), one(21, 20, 'postgres: checkpointer', []),
    one(30, 1, 'postgres -D test', ['aa', 'bb']), one(31, 30, 'postgres: checkpointer', [])];
  assert.deepEqual([...members(rows, { mark: 'aa', keep: keptAtTurnEnd })].sort(), [30, 31]);
});

test('only a turn marks its own mark, and the sampler reads it', () => {
  const own = markedEnv({}, { turn: true });
  assert.equal(own.env.TRANTOR_TURN_MARK, own.mark);
  const inside = markedEnv(own.env);
  assert.equal(inside.env.TRANTOR_TURN_MARK, own.mark);
  assert.equal(markerEnvironment('TRANTOR_TURN_MARK=aa\0').TRANTOR_TURN_MARK, 'aa');
});

test('a database left after its turn is counted and named', async () => {
  const pg = { argv: ['/opt/bin/postgres', '-D', 'data'] };
  const got = await ended([row(20, 1, turn(), pg), row(21, 20, {}, pg)]);
  assert.deepEqual(got.picked, []);
  assert.equal(got.leftovers.count, 2);
  assert.match(got.leftovers.named[0], /^postgres ×2 \(0\.1 GiB, seat-a:example\)$/);
});

// Two samples ten minutes apart, two hours after the processes started.
async function idle(rows, { later = rows, config = {} } = {}) {
  let now = 2 * HOUR;
  const signals = [];
  const subject = guardian({ config, now: () => now, signal: pid => signals.push(pid), inspect: pid => later.find(one => one.pid === pid) });
  const first = await subject.sample(rows.map(one => ({ ...one })));
  now += 10 * MIN;
  const second = await subject.sample(later.map(one => ({ ...one })));
  return { first: first.leftovers, second: second.leftovers, signals };
}
const daemon = (pid, more = {}) => row(pid, 1, session, { argv: ['/opt/bin/agent-browser'], ...more });

test('idle orphans of an agent session are counted and named, never stopped', async () => {
  const daemons = Array.from({ length: 13 }, (_, i) => daemon(100 + i));
  const got = await idle(daemons, { config: { dryRun: false } });
  assert.equal(got.first.count, 0, 'ten minutes are not watched yet');
  assert.equal(got.second.count, 13);
  assert.equal(got.second.bytes, 650 * MB);
  assert.deepEqual(got.second.named, ['agent-browser ×13 (0.6 GiB, Claude session orch-1)']);
  assert.deepEqual(got.signals, []);
  const crew = row(20, 1, { RELAY_SESSION: 'seat-a:example' });
  assert.equal((await idle([crew])).second.count, 1);
});

test('busy, young, unmeasured, sessionless, service and protected orphans are not counted', async () => {
  assert.equal((await idle([daemon(20)], { later: [daemon(20, { cpuMs: 61_000 })] })).second.count, 0);
  assert.equal((await idle([daemon(20)], { later: [daemon(20, { cpuMs: 3000 })] })).second.count, 1);
  assert.equal((await idle([daemon(20, { startedAt: HOUR + 30 * MIN })])).second.count, 0);
  assert.equal((await idle([daemon(20, { cpuMs: undefined })])).second.count, 0);
  assert.equal((await idle([row(20, 1, { TRANTOR_RUN_MARKS: '' })])).second.count, 0);
  for (const argv of [['/opt/bin/colima'], ['/opt/bin/dockerd'], ['/opt/bin/claude'], ['node', '/x/hub.mjs']]) {
    assert.equal((await idle([row(20, 1, session, { argv })])).second.count, 0, argv.join(' '));
  }
  // Its parent is still there.
  assert.equal((await idle([row(10, 1, {}, { argv: ['/opt/bin/claude'] }), row(20, 10, session)])).second.count, 0);
});

test('a script is named after its package or file, not after node', async () => {
  const named = async argv => (await idle([row(20, 1, session, { argv })])).second.named[0];
  assert.match(await named(['/opt/bin/node', '/opt/lib/node_modules/agent-browser/bin/../dist/daemon.js']), /^agent-browser ×1 /);
  assert.match(await named(['/opt/bin/node', '/x/node_modules/@scope/tool/cli.js']), /^@scope\/tool ×1 /);
  assert.match(await named(['/opt/bin/node', '/x/node_modules/.bin/serve']), /^serve ×1 /);
  assert.match(await named(['/usr/bin/python3', '/x/worker.py', '--token=abc']), /^worker\.py ×1 /);
  assert.match(await named(['/opt/bin/node', '-e', 'setInterval(Date.now)']), /^node ×1 /);
});

test('the names travel to the hub bounded and print on the status line', () => {
  const named = ['agent-browser ×13 (0.6 GiB, Claude session orch-1)', 'node\u001b[2J ×1'];
  const got = decodeGuardian({ mode: 'dry-run', leftovers: 14, leftoverBytes: MB, stopped24h: 0, named: [...named, 7, ...Array(20).fill('x'.repeat(500))] });
  assert.equal(got.named.length, 5);
  assert.equal(got.named[1], 'node[2J ×1');
  assert.ok(got.named.every(one => one.length <= 120));
  assert.match(guardianLine({ ...got, named: named.slice(0, 1) }), /· agent-browser ×13 \(0\.6 GiB, Claude session orch-1\)$/);
});

test('Linux reads the processor time', () => {
  const stat = `42 (node) S 1 ${'0 '.repeat(9)}150 50 ${'0 '.repeat(6)}500 0 10 0`;
  assert.equal(linuxStat(stat, { bootMs: 0, ticks: 100, pageSize: 4096 }).cpuMs, 2000);
});

test('macOS reports the processor time in milliseconds', { skip: process.platform !== 'darwin' }, () => {
  const helper = JSON.stringify(join(ROOT, 'lib/guardian/mac-processes.py'));
  execFileSync('python3', ['-I', '-c', `import importlib.util, os, time
spec=importlib.util.spec_from_file_location('guardian', ${helper})
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
end=time.process_time()+0.5
while time.process_time()<end: pass
lib=m.c.CDLL('/usr/lib/libproc.dylib'); libc=m.c.CDLL(None)
got=m.row_for(lib, libc, os.getpid(), set(), m.c.create_string_buffer(1024*1024))['cpuMs']
spent=time.process_time()*1000
assert spent*0.7 < got < spent*1.3, (got, spent)
`]);
});

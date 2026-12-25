import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Guardian, DEFAULTS, attributeProcesses, environmentOwner, episodeText, guardianConfig } from '../../lib/guardian/rules.mjs';
import { guardianHealth, guardianExclusions, linuxStat, linuxProcesses, markerEnvironment, processSnapshot } from '../../lib/guardian/processes.mjs';
import { PressureWindow, underPressure } from '../../lib/guardian/pressure.mjs';
import { DEFAULT_KEEP, programProtection, protectedProcesses, inspectGuardianProcess, redactProgramArguments } from '../../lib/guardian/protection.mjs';
import { REVIEW_LOG, createGuardianRuntime, episodeDeliveries, deliverEpisode, readObservations } from '../../lib/guardian/runtime.mjs';
import { guardianPlist, guardianLauncherBody, guardianSystemd, guardianService, guardianStatus, GUARDIAN_LABEL } from '../../lib/guardian/service.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OUT = join(ROOT, '.agent-bus-out');
mkdirSync(OUT, { recursive: true });
const GiB = 1024 ** 3;
const owner = 'seat-a:example';
const env = { TRANTOR_AGENT_IDENTITY: owner };
const row = (pid, fields = {}) => ({ pid, ppid: 1, start: `start-${pid}`, startedAt: 0, rss: GiB, command: 'worker', env: {}, ...fields });
function harness(config = {}) {
  let time = 1000000, rows = [];
  const signals = [];
  const guardian = new Guardian({ config, now: () => time,
    inspect: async pid => rows.find(row => row.pid === pid), signal: async (pid, kind) => signals.push([pid, kind]) });
  return { guardian, signals, setRows: value => { rows = value; }, advance: value => { time += value; },
    sample: async (value = rows, health = {}) => { rows = value; return guardian.sample(rows, health); } };
}
function scratch(t) {
  const dir = mkdtempSync(join(OUT, 'guardian-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('defaults are dry-run and malformed limits fail closed', () => {
  assert.equal(guardianConfig().dryRun, true);
  assert.equal(DEFAULTS.sampleMs, 5000);
  assert.equal(DEFAULTS.orphanMs, 600000);
  assert.equal(DEFAULTS.orphanBytes, GiB);
  assert.throws(() => guardianConfig({ keep: ['/bin/daemon'] }), /basenames/);
  assert.throws(() => guardianConfig({ keep: [42] }), /basenames/);
  assert.equal(DEFAULTS.treeBytes, 8 * GiB);
  assert.equal(DEFAULTS.swapGrowthBytes, 2 * GiB);
  assert.equal(DEFAULTS.pressureMs, 30000);
  assert.equal(DEFAULTS.stopIntervalMs, 30000);
  assert.throws(() => guardianConfig({ stopIntervalMs: 1 }), /at least 30000/);
  assert.equal(guardianConfig({ dryRun: 'false' }).dryRun, true);
  assert.equal(guardianConfig({ dryRun: false }).dryRun, false);
  assert.throws(() => guardianConfig({ treeBytes: 0 }), /must be positive/);
});

test('ancestry wins over a child marker; recorded ownership survives orphaning and restart', () => {
  const ledger = new Map();
  const parent = row(10, { ppid: 9, env });
  const child = row(11, { ppid: 10, env: { RELAY_SESSION: 'other:example' } });
  const first = attributeProcesses([child, parent], ledger);
  assert.equal(first.find(row => row.pid === 11).owner.session, owner);
  const restored = new Map(JSON.parse(JSON.stringify([...ledger])));
  assert.equal(attributeProcesses([row(11)], restored)[0].owner.session, owner);
  assert.deepEqual(attributeProcesses([row(11, { start: 'reused' })], restored), []);
  assert.equal(restored.size, 0);
});

test('command names and quoted marker arguments never confer ownership', () => {
  const rows = [row(10, { command: 'node vitest TRANTOR_AGENT_IDENTITY=seat-a:example', rss: 100 * GiB })];
  assert.deepEqual(attributeProcesses(rows, new Map()), []);
  assert.equal(environmentOwner({ CLAUDE_CODE_ENTRYPOINT: 'cli' }).session, null);
  assert.equal(environmentOwner({ RELAY_SESSION: owner }).session, owner);
  assert.equal(environmentOwner({ CLAUDE_PROJECT_DIR: '/tmp/example' }), null);
});

test('orphan age includes lifetime before first sight, with exact threshold', async () => {
  const h = harness({ orphanMs: 600000 });
  let result = await h.sample([row(10, { env, rss: 2 * GiB, startedAt: 400001 })]);
  assert.equal(result.events.length, 0);
  h.advance(1);
  result = await h.sample();
  assert.equal(result.events.length, 1);
  assert.deepEqual(result.events[0].reasons, ['orphan age and memory']);
  assert.match(episodeText(result.events[0]), /age >= 10 min, RSS > 1 GiB/);
  assert.equal(h.signals.length, 0);
});

test('tree memory sums descendants; unrelated large processes are untouched', async () => {
  const h = harness({ orphanMs: 2000000 });
  const result = await h.sample([row(10, { ppid: 9, env, rss: 5 * GiB }), row(11, { ppid: 10, rss: 4 * GiB }), row(50, { rss: 200 * GiB })]);
  assert.equal(result.selected.length, 1);
  assert.equal(result.events[0].bytes, 9 * GiB);
  assert.deepEqual(result.events[0].targets.map(row => row.pid), [10, 11]);
  assert.deepEqual(h.signals, []);
});

test('dry-run reports all qualifying orphans in one episode and rearms after recovery', async () => {
  const h = harness();
  const rows = [101, 102, 103].map(pid => row(pid, { env, rss: 9 * GiB, command: 'node (vitest)' }));
  const first = await h.sample(rows);
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].targets.length, 3);
  const text = episodeText(first.events[0]);
  assert.match(text, /observed 101 node \(vitest\)/);
  assert.match(text, /owner seat-a:example.*27.00 GiB RSS targeted/);
  assert.match(text, /tree memory cap \(RSS > 8 GiB\)/);
  console.log(`FAKE TABLE: ${text}`);
  for (let i = 0; i < 5; i++) assert.equal((await h.sample()).events.length, 0);
  assert.deepEqual(h.signals, []);
  await h.sample([]); h.advance(30000);
  assert.equal((await h.sample(rows)).events.length, 1);
});

test('enforcement uses TERM then KILL after grace and reports released RSS once', async () => {
  const h = harness({ dryRun: false, graceMs: 10000 });
  const rows = [row(10, { env, rss: 9 * GiB }), row(11, { ppid: 10 }), row(50, { rss: 100 * GiB })];
  assert.equal((await h.sample(rows)).events.length, 0);
  assert.deepEqual(h.signals, [[11, 'SIGTERM'], [10, 'SIGTERM']]);
  h.advance(9999); await h.sample();
  assert.equal(h.signals.length, 2);
  h.advance(1); await h.sample();
  assert.deepEqual(h.signals.slice(2), [[11, 'SIGKILL'], [10, 'SIGKILL']]);
  h.advance(5000); await h.sample();
  assert.equal(h.signals.length, 4);
  const result = await h.sample([rows[2]]);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].freedBytes, 10 * GiB);
  assert.match(episodeText(result.events[0]), /stopped.*10.00 GiB RSS released/);
  assert.equal((await h.sample()).events.length, 0);
});

test('PID reused between snapshot and TERM or KILL is never signalled', async () => {
  const h = harness({ dryRun: false });
  const owned = row(10, { env, rss: 9 * GiB });
  h.setRows([row(10, { start: 'replacement' })]);
  await h.guardian.sample([owned]);
  assert.deepEqual(h.signals, []);
  await h.sample([owned]);
  assert.deepEqual(h.signals, [[10, 'SIGTERM']]);
  h.advance(10000);
  h.setRows([row(10, { start: 'replacement' })]);
  await h.guardian.sample([owned]);
  assert.deepEqual(h.signals, [[10, 'SIGTERM']]);
});

test('sustained pressure chooses a worker, waits, then measures again', async () => {
  const h = harness({ dryRun: false, orphanMs: 2000000 });
  const a = row(10, { ppid: 9, env, rss: 3 * GiB });
  const b = row(20, { ppid: 9, env: { RELAY_SESSION: 'seat-b:example' }, rss: 2 * GiB });
  const rows = [a, b, row(50, { rss: 200 * GiB })];
  for (let i = 0; i < 6; i++) { await h.sample(rows, { pressure: 'warn' }); h.advance(5000); }
  assert.deepEqual(h.signals, []);
  await h.sample(rows, { pressure: 'warn' });
  assert.deepEqual(h.signals, [[10, 'SIGTERM']]);
  h.advance(5000); await h.sample([b], { pressure: 'normal', swapUsed: 36 * GiB });
  h.advance(30000); await h.sample([b], { pressure: 'normal', swapUsed: 36 * GiB });
  assert.equal(h.signals.length, 1, 'recovered pressure must not stop the next tree');
});

test('guardian, its ancestors and sampler descendants are excluded', async () => {
  const rows = [row(8, { env }), row(9, { ppid: 8 }), row(10, { ppid: 9 }), row(11, { ppid: 10 }), row(12, { ppid: 9 })];
  assert.deepEqual([...guardianExclusions(rows, 10)].sort(), [10, 11, 8, 9].sort());
  const h = harness({ dryRun: false });
  h.guardian.excluded = guardianExclusions(rows, 10);
  await h.sample(rows);
  assert.deepEqual(h.signals, []);
});

test('Linux stat handles parentheses, start ticks and RSS page size', () => {
  const fields = Array(22).fill('0');
  fields[0] = 'S'; fields[1] = '1'; fields[19] = '500'; fields[21] = '12';
  const parsed = linuxStat(`42 (node (vitest)) ${fields.join(' ')}`, { bootMs: 1000, ticks: 100, pageSize: 4096 });
  assert.equal(parsed.command, 'node (vitest)');
  assert.equal(parsed.start, '500');
  assert.equal(parsed.startedAt, 6000);
  assert.equal(parsed.rss, 49152);
  assert.deepEqual(markerEnvironment('PASSWORD=private\0RELAY_SESSION=seat-a:example\0CLAUDE_CODE_MESSAGING_TOKEN=secret\0'), {
    RELAY_SESSION: owner, CLAUDE_CODE_MESSAGING: '1',
  });
});

test('Linux process table uses environment bytes, skips inaccessible and vanished processes', t => {
  const dir = scratch(t);
  writeFileSync(join(dir, 'stat'), 'btime 100\n');
  const fields = Array(22).fill('0');
  fields[0] = 'S'; fields[1] = '1'; fields[19] = '500'; fields[21] = '12';
  mkdirSync(join(dir, '42'));
  writeFileSync(join(dir, '42/stat'), `42 (node) ${fields.join(' ')}`);
  writeFileSync(join(dir, '42/cmdline'), 'node\0test-runner.mjs\0');
  writeFileSync(join(dir, '42/environ'), `RELAY_SESSION=${owner}\0SECRET=not exported\0`);
  mkdirSync(join(dir, '43'));
  const rows = linuxProcesses({ proc: dir, command: (_, args) => args[0] === 'CLK_TCK' ? '100' : '4096' });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].env, { RELAY_SESSION: owner });
});

test('Mac adapter and raw argument parser never mistake argv for environment', () => {
  const rows = [row(10, { env })];
  assert.deepEqual(processSnapshot({ platform: 'darwin', known: ['10:start-10'], command: (file, args, options) => {
    assert.equal(file, 'python3'); assert.match(args[0], /mac-processes.py$/);
    assert.deepEqual(JSON.parse(options.input), { known: ['10:start-10'] });
    return JSON.stringify(rows);
  } }), rows.map(row => ({ ...row, executableName: row.command, protection: '' })));
  const program = `import importlib.util, struct\nspec=importlib.util.spec_from_file_location('guardian', ${JSON.stringify(join(ROOT, 'lib/guardian/mac-processes.py'))})\nm=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)\nraw=struct.pack('i',2)+b'/bin/echo\\0\\0echo\\0TRANTOR_AGENT_IDENTITY=forged:example\\0RELAY_SESSION=seat-a:example\\0SECRET=hidden\\0'\nassert m.marker_environment(raw)=={'RELAY_SESSION':'seat-a:example'}\nassert m.c.sizeof(m.BsdInfo)==136\nassert m.c.sizeof(m.TaskInfo)==96\n`;
  execFileSync('python3', ['-B', '-c', program]);
});

test('health reuses swap collector and reads Mac warning level without a pressure stress command', () => {
  const os = { cpus: () => [1], loadavg: () => [0], totalmem: () => 10 * GiB, freemem: () => GiB,
    swap: () => ({ used: 9 * GiB, total: 12 * GiB }), memAvailable: () => GiB };
  const health = guardianHealth({ os, platform: 'darwin', command: (file, args) => {
    assert.equal(file, 'sysctl'); assert.deepEqual(args, ['-n', 'kern.memorystatus_vm_pressure_level']); return '2';
  } });
  assert.deepEqual(health, { pressure: 'warn', swapUsed: 9 * GiB });
  assert.equal(underPressure(guardianHealth({ os, platform: 'linux', read: () => 'some avg10=0.00 avg60=0.00\n' }), DEFAULTS), false);
});

test('Mac sysctl sampler retains argv for known orphaned Vitest workers without protecting them', async () => {
  const program = `import importlib.util, json, os, struct
spec = importlib.util.spec_from_file_location('guardian', ${JSON.stringify(join(ROOT, 'lib/guardian/mac-processes.py'))})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
raw = struct.pack('i', 2) + b'/usr/local/bin/node\\0\\0node\\0/repo/node_modules/vitest/vitest.mjs\\0RELAY_SESSION=seat-a:example\\0'
class FakeKernel:
    def proc_pid_rusage(self, *_):
        return -1
    def sysctl(self, mib, count, data, size, *_):
        assert list(mib) == [1, 49, 42]
        m.c.memmove(data, raw, len(raw))
        m.c.cast(size, m.c.POINTER(m.c.c_size_t))[0] = len(raw)
        return 0
    def proc_pidinfo(self, pid, flavor, _, destination, size):
        assert pid == 42
        if flavor == 3:
            value = m.BsdInfo()
            value.pid, value.ppid, value.uid = pid, 1, os.getuid()
            value.start_sec, value.name = 100, b'node (vitest)'
        else:
            value = m.TaskInfo()
            value.resident = 9 * 1024 ** 3
        m.c.memmove(destination, m.c.byref(value), size)
        return size
kernel = FakeKernel()
data = m.c.create_string_buffer(1024 * 1024)
first = m.row_for(kernel, kernel, 42, set(), data)
known = m.row_for(kernel, kernel, 42, {'42:100:0'}, data)
assert first['env'] == {'RELAY_SESSION': 'seat-a:example'}
assert known['env'] == {}
assert first['argv'] == known['argv'] == ['node', '/repo/node_modules/vitest/vitest.mjs']
print(json.dumps([first, known]))
`;
  const [first, known] = JSON.parse(execFileSync('python3', ['-B', '-c', program], { encoding: 'utf8' }));
  const safe = processSnapshot({ platform: 'darwin', command: () => JSON.stringify([first, known]) });
  assert.ok(Array.isArray(first.argv));
  assert.equal(safe[0].protection, '');
  assert.equal(safe[1].protection, '');
  const h = harness();
  await h.sample([safe[0]]);
  assert.equal((await h.sample([safe[1]])).selected[0].root.pid, 42);
});

test('service adapters install only in scratch HOME with injected launchd and systemd', t => {
  const home = scratch(t), bus = join(home, '.agent-bus');
  const calls = [];
  const options = { home, bus, uid: 501, platform: 'darwin', log: () => {}, command: (file, args) => calls.push([file, args]),
    reload: opts => { assert.ok(opts.plist.startsWith(home)); calls.push(['reload', opts]); return { ok: true }; } };
  guardianService('up', options);
  const plistPath = join(home, 'Library/LaunchAgents', `${GUARDIAN_LABEL}.plist`);
  assert.match(readFileSync(plistPath, 'utf8'), /<key>KeepAlive<\/key><true\/>/);
  // #15497: the plist execs only the named launcher; the launcher runs resource-guardian.mjs
  const launcher = join(bus, 'launchers', 'trantor-resource-guardian');
  assert.ok(readFileSync(plistPath, 'utf8').includes(`<key>ProgramArguments</key><array><string>${launcher}</string></array>`));
  assert.match(readFileSync(launcher, 'utf8'), /^#!\/bin\/bash\n[\s\S]*command -v node[\s\S]*resource-guardian\.mjs' 'run'/);
  guardianService('down', options);
  assert.equal(existsSync(plistPath), false);
  assert.equal(calls[1][0], 'launchctl');
  const linux = { ...options, platform: 'linux' };
  guardianService('up', linux);
  const unitPath = join(home, '.config/systemd/user/trantor-resource-guardian.service');
  assert.match(readFileSync(unitPath, 'utf8'), /Restart=always/);
  assert.match(readFileSync(join(bus, 'resource-guardian-launch.sh'), 'utf8'), /command -v node/);
  assert.ok(calls.some(([file, args]) => file === 'systemctl' && args.join(' ') === '--user enable --now trantor-resource-guardian.service'));
  guardianService('down', linux);
  assert.equal(existsSync(unitPath), false);
  const system = { ...linux, uid: 0, unitDir: join(home, 'system-units') };
  guardianService('up', system);
  assert.match(readFileSync(join(system.unitDir, 'trantor-resource-guardian.service'), 'utf8'), /WantedBy=multi-user.target/);
  assert.ok(calls.some(([file, args]) => file === 'systemctl' && args.join(' ') === 'enable --now trantor-resource-guardian.service'));
});

test('service serialization escapes paths and fails visibly on load failure', t => {
  const home = scratch(t), bus = join(home, 'bus');
  const plist = guardianPlist({ home, bus: '/some & folder/bus', path: '/usr/bin:/a&b' });
  assert.match(plist, /<string>\/some &amp; folder\/bus\/launchers\/trantor-resource-guardian<\/string>/);
  assert.match(plist, /\/a&amp;b/);
  // the hub rides in the launcher body, shell-quoted
  assert.match(guardianLauncherBody({ hub: 'https://hub.example/?a=1&b=2', script: '/some & folder/guardian.mjs' }),
    /exec "\$NODE_BIN" '\/some & folder\/guardian\.mjs' 'run' '--hub' 'https:\/\/hub\.example\/\?a=1&b=2'/);
  assert.throws(() => guardianSystemd({ home, bus: 'bad\npath' }), /invalid systemd value/);
  assert.throws(() => guardianService('up', { platform: 'darwin', home, bus, reload: () => ({ ok: false, error: 'NOT loaded' }) }), /NOT loaded/);
});

test('runtime persists orphan ownership and dry-run episode across restart; the episode goes to the review log, never the bus (#15751)', async t => {
  const bus = scratch(t), logs = [], sent = [];
  writeFileSync(join(bus, 'config.json'), JSON.stringify({ ownerIdentity: 'operator', url: 'http://hub.example' }));
  let rows = [row(10, { env, ppid: 9 }), row(11, { ppid: 10 })];
  const options = { bus, pid: 99, now: () => 1000000, snapshot: async () => rows, health: async () => ({}),
    signal: () => { throw new Error('real signalling forbidden'); }, deliver: async delivery => sent.push(delivery), log: text => logs.push(text) };
  let runtime = createGuardianRuntime(options);
  await runtime.tick();
  rows = [row(11, { rss: 9 * GiB, command: 'ibkr-app' })];
  runtime = createGuardianRuntime(options);
  await runtime.tick(); await runtime.flush();
  assert.equal(logs.length, 1);
  assert.deepEqual(sent, [], 'a dry-run observation is not delivered to the owner or the operator');
  const review = readObservations(bus);
  assert.equal(review.length, 1);
  assert.equal(review[0].app, 'ibkr-app');
  assert.equal(review[0].owner, owner);
  assert.match(review[0].text, /^DRY RUN: nothing was stopped/);
  runtime = createGuardianRuntime(options);
  await runtime.tick(); await runtime.flush();
  assert.equal(sent.length, 0);
  assert.equal(readObservations(bus).length, 1, 'repeated samples of one episode record it once');
  assert.equal(guardianStatus({ bus, now: 1000000 }).ok, true);
  const summary = guardianStatus({ bus, now: 1000000 }).message;
  assert.match(summary, /dry-run/);
  assert.match(summary, new RegExp(`dry-run review: 1 observation in 24h; last ibkr-app 9.00 GiB, owner ${owner}, 0 min ago \\(${REVIEW_LOG}\\)`));
  assert.match(guardianStatus({ bus, now: 1100000 }).message, /stale/);
  assert.doesNotMatch(guardianStatus({ bus, now: 1000000 + 25 * 3600000 }).message, /dry-run review/, 'the summary covers the last day only');
});

test('a dry-run episode queued in the outbox before #15751 is dropped, not delivered', async t => {
  const bus = scratch(t), sent = [];
  writeFileSync(join(bus, 'config.json'), JSON.stringify({ ownerIdentity: 'operator', url: 'http://hub.example' }));
  const event = { id: 'old', owner: { label: owner, session: owner }, targets: [{ pid: 10, command: 'ibkr-app', rss: GiB }], reasons: ['orphan age and memory'], dryRun: true, bytes: GiB };
  writeFileSync(join(bus, 'resource-guardian-state.json'), JSON.stringify({ outbox: [{ event }] }));
  const runtime = createGuardianRuntime({ bus, pid: 99, now: () => 1000000, snapshot: async () => [], health: async () => ({}),
    signal: () => assert.fail('signal'), deliver: async item => sent.push(item), log: () => {} });
  await runtime.flush();
  assert.deepEqual(sent, []);
  assert.deepEqual(JSON.parse(readFileSync(join(bus, 'resource-guardian-state.json'), 'utf8')).outbox, []);
});

test('enforcing delivery retries keep a stable operation ID and never resend acknowledged recipient', async t => {
  const bus = scratch(t), attempts = [], logs = [];
  writeFileSync(join(bus, 'config.json'), JSON.stringify({ ownerIdentity: 'operator', url: 'http://hub.example' }));
  const event = { id: 'enforced', owner: { label: owner, session: owner }, targets: [{ pid: 10, command: 'worker', rss: 9 * GiB }],
    reasons: ['tree memory cap'], dryRun: false, bytes: 9 * GiB, freedBytes: 9 * GiB };
  writeFileSync(join(bus, 'resource-guardian-state.json'), JSON.stringify({ outbox: [{ event }] }));
  let fail = true;
  const runtime = createGuardianRuntime({ bus, pid: 99, now: () => 1000000,
    snapshot: async () => [], health: async () => ({}), signal: () => assert.fail('signal'),
    log: text => logs.push(text), deliver: async item => {
      attempts.push(item.payload); if (item.payload.to === 'operator' && fail) throw new Error('offline');
    } });
  await runtime.tick(); await runtime.flush();
  await runtime.tick(); await runtime.flush();
  assert.equal(attempts.filter(item => item.to === owner).length, 1);
  assert.equal(attempts.find(item => item.to === owner).wake, true);
  assert.match(attempts[0].text, /^worker stopped by the resource guardian: 9.00 GiB/);
  assert.equal(new Set(attempts.filter(item => item.to === 'operator').map(item => item._op)).size, 1);
  assert.equal(logs.filter(text => text === 'offline').length, 1);
  assert.equal(guardianStatus({ bus, now: 1000000 }).ok, false);
  fail = false; await runtime.flush(); await runtime.tick();
  assert.equal(guardianStatus({ bus, now: 1000000 }).ok, true);
});

test('delivery uses existing identity and requires operator routing without inventing one', async () => {
  const event = { id: 'episode-1', owner: { label: owner, session: owner }, targets: [], reasons: ['orphan age'], dryRun: true, bytes: 0 };
  assert.throws(() => episodeDeliveries(event, {}, { duty: 'claude:trantor-duty' }), /configure ownerIdentity/);
  const [delivery] = episodeDeliveries(event, { ownerIdentity: 'operator', hubs: { example: 'http://project.example' } }, { hub: 'http://fleet.example', duty: 'claude:trantor-duty' });
  assert.equal(delivery.hub, 'http://project.example');
  await deliverEpisode(delivery, { identity: {}, request: async (url, options) => {
    assert.equal(url, 'http://project.example/send'); assert.equal(options.payload.to, owner); return { ok: true };
  } });
  await assert.rejects(deliverEpisode(delivery, { identity: null }), /no enrolled duty identity/);
});

test('sampling failure is visible and cannot signal from a stale snapshot', async t => {
  const bus = scratch(t), logs = [];
  const runtime = createGuardianRuntime({ bus, snapshot: async () => { throw new Error('process table unavailable'); },
    signal: () => assert.fail('signal'), log: text => logs.push(text) });
  await assert.rejects(runtime.tick(), /process table unavailable/);
  await assert.rejects(runtime.tick(), /process table unavailable/);
  assert.equal(logs.length, 1);
  assert.match(guardianStatus({ bus }).message, /process table unavailable/);
});

test('cap and orphan rules bypass a pending pressure stop and its cooldown', async () => {
  const h = harness({ dryRun: false });
  const worker = row(10, { ppid: 9, env });
  for (let i = 0; i <= 6; i++) { await h.sample([worker], { pressure: 'critical' }); h.advance(5000); }
  assert.deepEqual(h.signals, [[10, 'SIGTERM']]);
  await h.sample([worker, row(20, { ppid: 9, env, rss: 9 * GiB }), row(30, { env, rss: 2 * GiB })], { pressure: 'critical' });
  assert.deepEqual(h.signals, [[10, 'SIGTERM'], [30, 'SIGTERM'], [20, 'SIGTERM']]);
  assert.equal(h.guardian.saved().lastStopAt, 1030000, 'cap/orphan stops do not extend pressure cooldown');
});

test('a vanished process before TERM produces no stopped claim', async () => {
  const h = harness({ dryRun: false });
  const result = await h.guardian.sample([row(10, { env, rss: 9 * GiB })]);
  assert.deepEqual(result.events, []);
  assert.deepEqual(h.signals, []);
});

test('changing from dry-run to enforcing rearms reporting and the reverse cancels escalation', async () => {
  const dry = harness();
  const rows = [row(10, { env, rss: 9 * GiB })];
  await dry.sample(rows);
  const signals = [];
  const make = (dryRun, saved) => new Guardian({ config: { dryRun }, saved, now: () => dryRun ? 1060000 : 1030000,
    inspect: async pid => rows.find(row => row.pid === pid), signal: async (pid, kind) => signals.push([pid, kind]) });
  const enforcing = make(false, dry.guardian.saved());
  await enforcing.sample(rows);
  assert.deepEqual(signals, [[10, 'SIGTERM']]);
  const reverted = make(true, enforcing.saved());
  assert.equal(reverted.pending.size, 0);
  assert.equal((await reverted.sample(rows)).events[0].dryRun, true);
  assert.equal(signals.length, 1);
});

test('stopping state survives restart and preserves the original TERM deadline', async () => {
  const h = harness({ dryRun: false });
  const rows = [row(10, { env, rss: 9 * GiB })];
  await h.sample(rows);
  const signals = [];
  const next = new Guardian({ config: { dryRun: false }, saved: h.guardian.saved(), now: () => 1010000,
    inspect: async () => rows[0], signal: async (pid, kind) => signals.push([pid, kind]) });
  await next.sample(rows);
  assert.deepEqual(signals, [[10, 'SIGKILL']]);
});

test('bounce: an oversized orchestrator and its ancestors are never selected', async () => {
  const h = harness({ dryRun: false, orphanMs: 2000000 });
  const rows = [row(10, { ppid: 9, env, command: 'bash', rss: GiB }),
    row(11, { ppid: 10, command: 'claude', rss: 20 * GiB }), row(12, { ppid: 11, rss: GiB })];
  const result = await h.sample(rows, { pressure: 'normal', swapUsed: 0 });
  assert.deepEqual(result.selected, []);
  assert.deepEqual(h.signals, []);
});

test('bounce: high static swap with normal pressure stops nothing', async () => {
  const h = harness({ dryRun: false, orphanMs: 2000000 });
  const rows = [row(10, { ppid: 9, env })];
  for (let i = 0; i < 14; i++) {
    const result = await h.sample(rows, { pressure: 'normal', swapUsed: 36 * GiB });
    assert.deepEqual(result.selected, []);
    h.advance(5000);
  }
  assert.deepEqual(h.signals, []);
});

test('all agent programs and service runners are protected without granting ownership', () => {
  for (const name of ['claude', 'claude.exe', 'codex', 'kimi', 'opencode', 'herdr', 'Trantor', 'trantor-desktop']) {
    assert.ok(programProtection(name), name);
    assert.deepEqual(attributeProcesses([row(10, { command: name })], new Map()), []);
  }
  for (const script of ['crew-runner.mjs', 'helper-runner.mjs', 'orchestrate.mjs', 'seats.mjs',
    'duty.mjs', 'wake-nudge.mjs', 'resource-guardian.mjs', 'duty-nudge-watch.mjs']) {
    assert.ok(programProtection('node', ['node', '--no-warnings', `/repo/bin/${script}`]), script);
  }
  assert.ok(programProtection('node', ['node', '/repo/node_modules/@anthropic-ai/claude-code/cli.js']));
  assert.ok(programProtection('changed-name', [], '/Applications/Trantor.app/Contents/MacOS/trantor'));
  assert.equal(programProtection('node', ['node', '/repo/test/worker.mjs']), '');
  const shell = row(10, { env }), agent = row(11, { ppid: 10, command: 'codex' }), worker = row(12, { ppid: 11 });
  assert.deepEqual([...protectedProcesses([shell, agent, worker])].sort(), [10, 11]);
});

test('only subtrees below an orchestrator are candidates, and protected over-cap alerts deduplicate', async () => {
  const h = harness({ dryRun: false });
  const rows = [row(10, { env, command: 'bash' }), row(11, { ppid: 10, command: 'claude', rss: 32 * GiB }),
    row(12, { ppid: 11, command: 'vitest', rss: 9 * GiB }), row(13, { ppid: 12 })];
  const result = await h.sample(rows);
  assert.deepEqual(result.selected.map(tree => tree.root.pid), [12]);
  assert.deepEqual(h.signals, [[13, 'SIGTERM'], [12, 'SIGTERM']]);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].action, 'report');
  assert.match(episodeText(result.events[0]), /^claude is using 32.00 GiB RSS, over the memory cap; it is protected and was never signalled\. To free the memory, quit claude yourself\..*Processes: 11 claude$/);
  assert.equal((await h.sample()).events.length, 0);
  const next = new Guardian({ config: { dryRun: false }, saved: h.guardian.saved(), now: () => 1000000,
    inspect: async pid => rows.find(row => row.pid === pid), signal: () => assert.fail('signal') });
  assert.equal((await next.sample(rows)).events.length, 0, 'protected alert stays deduplicated over restart');
});

test('protected ancestors stay protected after reparenting, but PID reuse clears protection', async () => {
  const h = harness();
  await h.sample([row(10, { env, command: 'bash' }), row(11, { ppid: 10, command: 'kimi' })]);
  assert.equal((await h.sample([row(10, { env, command: 'bash', rss: 12 * GiB })])).selected.length, 0);
  const result = await h.sample([row(10, { env, start: 'replacement', rss: 12 * GiB })]);
  assert.equal(result.selected[0].root.pid, 10);
});

test('an oversized protected process without a bus marker is reported, never selected', async () => {
  const h = harness({ dryRun: false });
  const result = await h.sample([row(10, { command: 'opencode', rss: 30 * GiB })]);
  assert.equal(result.events[0].owner.session, null);
  assert.equal(result.events[0].action, 'report');
  assert.deepEqual(result.selected, []);
  assert.deepEqual(h.signals, []);
});

test('protected process and ancestor rechecks block TERM after selection', async () => {
  const worker = row(10, { env, rss: 12 * GiB });
  let current = [worker, row(11, { ppid: 10, command: 'claude' })];
  const signals = [];
  const guardian = new Guardian({ config: { dryRun: false }, now: () => 1000000,
    inspect: pid => inspectGuardianProcess(pid, async () => current), signal: (pid, kind) => signals.push([pid, kind]) });
  await guardian.sample([worker]);
  assert.deepEqual(signals, []);
  current = [{ ...worker, command: 'opencode' }];
  await guardian.sample([worker]);
  assert.deepEqual(signals, []);
});

test('an agent appearing below a pending worker cancels KILL escalation', async () => {
  const h = harness({ dryRun: false });
  const worker = row(10, { env, rss: 12 * GiB });
  await h.sample([worker]);
  h.advance(10000);
  const result = await h.sample([worker, row(11, { ppid: 10, command: 'codex' })]);
  assert.deepEqual(h.signals, [[10, 'SIGTERM']]);
  assert.equal(result.pending, 0);
  assert.equal(result.events[0].action, 'report');
});

test('rising swap plus sustained warn pressure stops one orphan before a larger attached worker', async () => {
  const h = harness({ dryRun: false, orphanMs: 2000000 });
  const rows = [row(10, { ppid: 9, env, command: 'claude', rss: 32 * GiB }),
    row(11, { ppid: 10, rss: 6 * GiB }), row(20, { env, rss: GiB }), row(21, { env, rss: 2 * GiB })];
  for (let i = 0; i < 6; i++) {
    assert.equal((await h.sample(rows, { pressure: 'warn', swapUsed: (36 + i * 0.5) * GiB })).selected.length, 0);
    h.advance(5000);
  }
  const result = await h.sample(rows, { pressure: 'warn', swapUsed: 39 * GiB });
  assert.equal(result.selected[0].root.pid, 21);
  assert.deepEqual(h.signals, [[21, 'SIGTERM']]);
});

test('sustained pressure stops at most one new tree per 30 seconds, even when the first exits', async () => {
  const h = harness({ dryRun: false, orphanMs: 2000000 });
  const rows = [row(10, { env, rss: 2 * GiB }), row(20, { env })];
  for (let i = 0; i <= 6; i++) { await h.sample(rows, { pressure: 'warn' }); h.advance(5000); }
  assert.deepEqual(h.signals, [[10, 'SIGTERM']]);
  for (let i = 0; i < 5; i++) { await h.sample([rows[1]], { pressure: 'warn' }); h.advance(5000); }
  assert.equal(h.signals.length, 1);
  await h.sample([rows[1]], { pressure: 'warn' });
  assert.deepEqual(h.signals, [[10, 'SIGTERM'], [20, 'SIGTERM']]);
});

test('three orphaned over-cap workers stop in one cycle and produce one episode', async () => {
  const h = harness({ dryRun: false });
  const rows = [101, 102, 103].map(pid => row(pid, { env, rss: 9 * GiB }));
  const result = await h.sample(rows);
  assert.equal(result.selected.length, 3);
  assert.deepEqual(h.signals, [[101, 'SIGTERM'], [102, 'SIGTERM'], [103, 'SIGTERM']]);
  h.advance(10000);
  await h.sample(rows);
  assert.deepEqual(h.signals.slice(3), [[101, 'SIGKILL'], [102, 'SIGKILL'], [103, 'SIGKILL']]);
  const finished = await h.sample([]);
  assert.equal(finished.events.length, 1);
  assert.equal(finished.events[0].targets.length, 3);
  assert.equal((await h.sample([])).events.length, 0);
});

test('small limactl orphans stay alive, large Vitest orphans qualify, and kept over-cap daemons only report', async () => {
  const h = harness({ dryRun: false });
  const limactl = [2334, 2362].map(pid => redactProgramArguments(row(pid, {
    env, startedAt: -2 * 86400000, rss: 55 * 1024 ** 2, command: 'limactl',
    executable: '/usr/local/bin/limactl', argv: ['limactl', 'hostagent'],
  })));
  const worker = row(30, { env, command: 'node (vitest)', rss: GiB + 1 });
  const kept = redactProgramArguments(row(40, { env, command: 'renamed', rss: 9 * GiB,
    executable: '/usr/local/bin/limactl', argv: ['limactl', 'usernet'] }));
  const result = await h.sample([...limactl, worker, kept]);
  assert.deepEqual(result.selected.map(tree => tree.root.pid), [30]);
  assert.deepEqual(h.signals, [[30, 'SIGTERM']]);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].action, 'report');
  assert.equal(result.events[0].targets[0].pid, 40);
  assert.equal((await h.sample()).events.length, 0);
});

test('orphan memory threshold is strict and configurable, and keep entries only deny stops', async () => {
  const h = harness({ orphanBytes: 2 * GiB, keep: ['custom-daemon'] });
  assert.equal((await h.sample([row(10, { env, rss: 2 * GiB })])).selected.length, 0);
  assert.equal((await h.sample([row(10, { env, rss: 2 * GiB + 1 })])).selected.length, 1);
  const names = [...DEFAULT_KEEP, 'custom-daemon'];
  for (const name of names) {
    const kept = row(20, { env, rss: 9 * GiB, executableName: name });
    assert.equal((await h.sample([kept])).selected.length, 0, name);
    assert.deepEqual([...protectedProcesses([kept], new Set(), h.guardian.config.keep)], [20]);
  }
  assert.deepEqual(attributeProcesses([row(30, { executableName: 'custom-daemon' })], new Map()), []);
  const fresh = await inspectGuardianProcess(40, async () => [row(40, { env }),
    row(41, { ppid: 40, executableName: 'custom-daemon' })], h.guardian.config.keep);
  assert.equal(fresh.protection, undefined, 'kept children never protect ancestors');
});

test('a short-lived Docker child never protects its orphaned Vitest parent', async () => {
  const h = harness({ dryRun: false, treeBytes: 5 * GiB });
  const worker = row(10, { env, command: 'node (vitest)', rss: 6 * GiB });
  const docker = row(20, { ppid: 10, command: 'docker', executableName: 'docker' });
  const result = await h.sample([worker, docker]);
  assert.deepEqual(result.selected.map(tree => tree.root.pid), [10]);
  assert.deepEqual(result.selected[0].reasons, ['tree memory cap', 'orphan age and memory']);
  assert.deepEqual(h.signals, [[10, 'SIGTERM']]);
  assert.equal(h.guardian.protected.has('10:start-10'), false);
  assert.equal(h.guardian.protected.has('20:start-20'), false, 'keep matches do not become permanent agent ancestry');
  h.advance(10000);
  await h.sample([worker]);
  assert.deepEqual(h.signals, [[10, 'SIGTERM'], [10, 'SIGKILL']]);
});

test('cooldown survives restart; pressure duration does not count daemon downtime', async () => {
  const config = { dryRun: false, stopIntervalMs: 60000, orphanMs: 2000000 };
  const h = harness(config);
  for (let i = 0; i <= 6; i++) { await h.sample([row(10, { env })], { pressure: 'warn' }); h.advance(5000); }
  const rows = [row(20, { env })], signals = [];
  let now = 1050000;
  const next = new Guardian({ config, saved: h.guardian.saved(), now: () => now,
    inspect: async () => rows[0], signal: (pid, kind) => signals.push([pid, kind]) });
  for (; now <= 1080000; now += 5000) assert.equal((await next.sample(rows, { pressure: 'warn' })).selected.length, 0);
  now = 1089999;
  assert.equal((await next.sample(rows, { pressure: 'warn' })).selected.length, 0);
  now++;
  assert.equal((await next.sample(rows, { pressure: 'warn' })).selected[0].root.pid, 20);
  assert.deepEqual(signals, [[20, 'SIGTERM']]);
  const unqualified = new Guardian({ saved: h.guardian.saved(), now: () => 1200000,
    inspect: async () => rows[0], signal: () => assert.fail('signal') });
  assert.equal((await unqualified.sample([row(21, { ppid: 9, env })], { pressure: 'warn' })).pressure.sustained, false);
});

test('pressure spikes, gaps, missing samples and clock rollback reset the 30-second hold', () => {
  const window = new PressureWindow();
  for (let now = 0; now <= 25000; now += 5000) assert.equal(window.sample({ pressure: 'warn' }, now, DEFAULTS).sustained, false);
  assert.equal(window.sample({ pressure: 'normal' }, 30000, DEFAULTS).active, false);
  assert.equal(window.sample({ pressure: 'warn' }, 35000, DEFAULTS).sustained, false);
  assert.equal(window.sample({ pressure: 'warn' }, 80000, DEFAULTS).sustained, false);
  assert.equal(window.sample({ pressure: 'warn' }, 1000, DEFAULTS).sustained, false);
  assert.equal(window.sample({}, 2000, DEFAULTS).active, false);
});

test('swap pressure uses recent growth, expires its window, and still needs a 30-second hold', () => {
  const window = new PressureWindow();
  assert.equal(window.sample({ swapUsed: 36 * GiB, pressure: 'normal' }, 0, DEFAULTS).active, false);
  for (let now = 5000; now <= 30000; now += 5000) {
    const result = window.sample({ swapUsed: 39 * GiB, pressure: 'normal' }, now, DEFAULTS);
    assert.equal(result.active, true);
    assert.equal(result.sustained, false);
  }
  assert.equal(window.sample({ swapUsed: 39 * GiB, pressure: 'normal' }, 35000, DEFAULTS).sustained, true);
  for (let now = 40000; now <= 65000; now += 5000) window.sample({ swapUsed: 39 * GiB, pressure: 'normal' }, now, DEFAULTS);
  assert.equal(window.sample({ swapUsed: 39 * GiB, pressure: 'normal' }, 70000, DEFAULTS).active, false);
});

test('Linux PSI and exact MemAvailable ratio qualify pressure independently', () => {
  const os = { cpus: () => [1], loadavg: () => [0], totalmem: () => 1000, freemem: () => 10, memAvailable: () => 49 };
  const health = (text = 'some avg10=0.00 avg60=0.00\n') => guardianHealth({ platform: 'linux', os, read: () => text });
  assert.equal(underPressure(health(), DEFAULTS), true);
  os.memAvailable = () => 50;
  assert.equal(underPressure(health(), DEFAULTS), false, 'exactly five percent is not below five percent');
  assert.equal(underPressure(health('some avg10=10.01 avg60=0.00\n'), DEFAULTS), true);
  assert.equal(underPressure(health('some avg10=10.00 avg60=0.00\n'), DEFAULTS), false);
  os.memAvailable = () => null;
  assert.equal(underPressure(health('invalid'), DEFAULTS), false);
  const window = new PressureWindow();
  for (let now = 0; now <= 30000; now += 5000) {
    assert.equal(window.sample(health('some avg10=20.00 avg60=0.00\n'), now, DEFAULTS).sustained, now === 30000);
  }
});

test('sampler classifies Node services, strips argv, and fails closed on unreadable interpreter arguments', () => {
  const raw = row(10, { command: 'node', executable: '/usr/bin/node', argv: ['node', '/repo/bin/crew-runner.mjs', '--token', 'private'] });
  const safe = redactProgramArguments(raw);
  assert.match(safe.protection, /crew-runner/);
  assert.equal('argv' in safe, false);
  assert.equal('executable' in safe, false);
  assert.equal(JSON.stringify(safe).includes('private'), false);
  assert.match(redactProgramArguments(row(10, { command: 'node', argv: null })).protection, /unreadable/);
  const [mac] = processSnapshot({ platform: 'darwin', command: () => JSON.stringify([raw]) });
  assert.deepEqual(mac, safe);
});

test('cooldown and ownership are checkpointed before a TERM leaves the engine', async () => {
  const worker = row(10, { ppid: 9, env });
  let saved, now = 1000000;
  const guardian = new Guardian({ config: { dryRun: false }, now: () => now, inspect: async () => worker,
    checkpoint: () => { saved = guardian.saved(); }, signal: () => {
      assert.equal(saved.lastStopAt, 1030000);
      assert.ok(saved.owners.some(([key]) => key === '10:start-10'));
    } });
  for (; now <= 1030000; now += 5000) await guardian.sample([worker], { pressure: 'warn' });
});

test('pressure minimum spares small trees and persists one report including protected consumers', async () => {
  for (const dryRun of [true, false]) {
    const h = harness({ dryRun });
    const rows = [row(10, { env, rss: 0.31 * GiB }), row(20, { env, rss: 0.45 * GiB }),
      row(30, { command: 'claude', rss: 7 * GiB }), row(40, { command: 'browser', rss: 6 * GiB })];
    let result;
    for (let i = 0; i <= 6; i++) { result = await h.sample(rows, { pressure: 'warn' }); h.advance(5000); }
    assert.deepEqual(result.selected, []);
    assert.deepEqual(h.signals, []);
    assert.equal(result.events.length, 1);
    const text = episodeText(result.events[0]);
    assert.match(text, /nothing was stopped.*no eligible tree/);
    assert.match(text, /30 claude 7.00 GiB \(protected\).*40 browser 6.00 GiB/);
    assert.match(text, /pressure \(>= 30 s; tree RSS >= 1 GiB/);
    assert.match(text, /swap growth > 2 GiB\/1 min/);
    assert.equal((await h.sample(rows, { pressure: 'warn' })).events.length, 0);
    let now = 2000000;
    const restored = new Guardian({ config: { dryRun }, saved: JSON.parse(JSON.stringify(h.guardian.saved())),
      now: () => now, signal: () => assert.fail('signal'), inspect: async () => null });
    for (let i = 0; i <= 6; i++, now += 5000) assert.equal((await restored.sample(rows, { pressure: 'warn' })).events.length, 0);
    await restored.sample(rows, { pressure: 'normal' });
    for (let i = 0; i <= 6; i++, now += 5000) result = await restored.sample(rows, { pressure: 'warn' });
    assert.equal(result.events.length, 1);
  }
});

test('pressure minimum is configurable, inclusive, and filters before orphan priority', async () => {
  assert.equal(DEFAULTS.pressureMinBytes, GiB);
  for (const value of [0, -1, NaN, Infinity]) assert.throws(() => guardianConfig({ pressureMinBytes: value }), /pressureMinBytes/);
  for (const minimum of [GiB, 1.5 * GiB, 2 * GiB]) {
    const h = harness({ pressureMinBytes: minimum });
    const rows = [row(10, { env, rss: minimum - 1, startedAt: 999999 }),
      row(20, { ppid: 9, env, rss: minimum })];
    let result;
    for (let i = 0; i <= 6; i++) { result = await h.sample(rows, { pressure: 'warn' }); h.advance(5000); }
    assert.deepEqual(result.selected.map(tree => tree.root.pid), [20]);
    assert.match(episodeText(result.events[0]), new RegExp('tree RSS >= ' + minimum / GiB + ' GiB'));
  }
});

test('owner text states observation or completed enforcement with thresholds and keep instructions', async () => {
  for (const dryRun of [true, false]) {
    const h = harness({ dryRun, treeBytes: 2 * GiB });
    let result = await h.sample([row(10, { env, ppid: 9, rss: 3 * GiB })]);
    if (!dryRun) result = await h.sample([]);
    const text = episodeText(result.events[0]);
    assert.match(text, /tree memory cap \(RSS > 2 GiB\)/);
    assert.doesNotMatch(text, /reply|would stop|contact|negotiate/i);
    if (dryRun) assert.ok(text.startsWith('DRY RUN: nothing was stopped. No action needed; the guardian is observing.'));
    // #15751: app name, memory and the one thing to do lead; PIDs come last.
    else assert.match(text, /^worker stopped by the resource guardian: 3.00 GiB RSS released \(estimate\)\. To keep worker running in future, add "worker" to resourceGuardian.keep in config.json and restart the guardian\..*Processes stopped: 10 worker$/);
  }
});

test('Mac full sampling has a bounded longer deadline, PID rechecks remain short', () => {
  const timeouts = [];
  const command = (file, args, options) => { timeouts.push(options.timeout); return '[]'; };
  processSnapshot({ platform: 'darwin', command });
  processSnapshot({ platform: 'darwin', command, pid: 101 });
  assert.deepEqual(timeouts, [12000, 4000]);
});

test('running guardian reloads config safely and returns to dry run on removal', async t => {
  const bus = scratch(t);
  const file = join(bus, 'config.json');
  const runtime = createGuardianRuntime({ bus, snapshot: async () => [], health: async () => ({}),
    signal: () => assert.fail('unexpected signal'), log: () => {} });
  assert.equal(runtime.config.dryRun, true);
  writeFileSync(file, JSON.stringify({ resourceGuardian: { dryRun: false, sampleMs: 6000 } }));
  await runtime.tick();
  assert.equal(runtime.config.dryRun, false);
  assert.equal(runtime.config.sampleMs, 6000);
  writeFileSync(file, '{"resourceGuardian":{"sampleMs":-1}}');
  await assert.rejects(runtime.tick(), /must be positive/);
  rmSync(file);
  await runtime.tick();
  assert.equal(runtime.config.dryRun, true);
  assert.equal(runtime.config.sampleMs, 5000);
});

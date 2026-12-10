import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Guardian, DEFAULTS, attributeProcesses, environmentOwner, episodeText, guardianConfig } from '../../lib/guardian/rules.mjs';
import { guardianHealth, guardianExclusions, linuxStat, linuxProcesses, markerEnvironment, processSnapshot } from '../../lib/guardian/processes.mjs';
import { createGuardianRuntime, episodeDeliveries, deliverEpisode } from '../../lib/guardian/runtime.mjs';
import { guardianPlist, guardianSystemd, guardianService, guardianStatus, GUARDIAN_LABEL } from '../../lib/guardian/service.mjs';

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
  assert.equal(DEFAULTS.treeBytes, 8 * GiB);
  assert.equal(DEFAULTS.swapBytes, 8 * GiB);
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
  let result = await h.sample([row(10, { env, startedAt: 400001 })]);
  assert.equal(result.events.length, 0);
  h.advance(1);
  result = await h.sample();
  assert.equal(result.events.length, 1);
  assert.deepEqual(result.events[0].reasons, ['orphan age']);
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

test('dry-run reports three oversized orphans once and rearms after recovery', async () => {
  const h = harness();
  const rows = [101, 102, 103].map(pid => row(pid, { env, rss: 9 * GiB, command: 'node (vitest)' }));
  const first = await h.sample(rows);
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].targets.length, 3);
  const text = episodeText(first.events[0]);
  assert.match(text, /would stop 101 node \(vitest\), 102 node \(vitest\), 103 node \(vitest\)/);
  assert.match(text, /owner seat-a:example.*27.00 GiB RSS targeted/);
  console.log(`FAKE TABLE: ${text}`);
  for (let i = 0; i < 5; i++) assert.equal((await h.sample()).events.length, 0);
  assert.deepEqual(h.signals, []);
  await h.sample([]);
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

test('pressure chooses largest eligible tree, waits, then measures again', async () => {
  const h = harness({ dryRun: false, orphanMs: 2000000 });
  const a = row(10, { ppid: 9, env, rss: 3 * GiB });
  const b = row(20, { ppid: 9, env: { RELAY_SESSION: 'seat-b:example' }, rss: 2 * GiB });
  const other = row(50, { rss: 200 * GiB });
  const pressure = { swapUsed: 9 * GiB };
  await h.sample([a, b, other], pressure);
  assert.deepEqual(h.signals, [[10, 'SIGTERM']]);
  h.advance(5000); await h.sample(undefined, pressure);
  assert.equal(h.signals.length, 1);
  await h.sample([b, other], { pressure: 'normal', swapUsed: 0 });
  assert.equal(h.signals.length, 1, 'recovered pressure must not stop the next tree');
  await h.sample([b, other], { pressure: 'warn' });
  assert.deepEqual(h.signals.at(-1), [20, 'SIGTERM']);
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
  } }), rows);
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
  assert.equal(guardianHealth({ os, platform: 'linux' }).pressure, 'warn');
});

test('service adapters install only in scratch HOME with injected launchd and systemd', t => {
  const home = scratch(t), bus = join(home, '.agent-bus');
  const calls = [];
  const options = { home, bus, uid: 501, platform: 'darwin', log: () => {}, command: (file, args) => calls.push([file, args]),
    reload: opts => { assert.ok(opts.plist.startsWith(home)); calls.push(['reload', opts]); return { ok: true }; } };
  guardianService('up', options);
  const plistPath = join(home, 'Library/LaunchAgents', `${GUARDIAN_LABEL}.plist`);
  assert.match(readFileSync(plistPath, 'utf8'), /<key>KeepAlive<\/key><true\/>/);
  assert.match(readFileSync(plistPath, 'utf8'), /resource-guardian.mjs/);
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
  const plist = guardianPlist({ home, bus, script: '/some & folder/guardian.mjs', hub: 'https://hub.example/?a=1&b=2' });
  assert.match(plist, /some &amp; folder/);
  assert.match(plist, /a=1&amp;b=2/);
  assert.throws(() => guardianSystemd({ home, bus: 'bad\npath' }), /invalid systemd value/);
  assert.throws(() => guardianService('up', { platform: 'darwin', home, bus, reload: () => ({ ok: false, error: 'NOT loaded' }) }), /NOT loaded/);
});

test('runtime persists orphan ownership and dry-run episode across restart, delivers once per recipient', async t => {
  const bus = scratch(t), logs = [], sent = [];
  writeFileSync(join(bus, 'config.json'), JSON.stringify({ ownerIdentity: 'operator', url: 'http://hub.example' }));
  let rows = [row(10, { env, ppid: 9 }), row(11, { ppid: 10 })];
  const options = { bus, pid: 99, now: () => 1000000, snapshot: async () => rows, health: async () => ({}),
    signal: () => { throw new Error('real signalling forbidden'); }, deliver: async delivery => sent.push(delivery), log: text => logs.push(text) };
  let runtime = createGuardianRuntime(options);
  await runtime.tick();
  rows = [row(11, { rss: 9 * GiB })];
  runtime = createGuardianRuntime(options);
  await runtime.tick(); await runtime.flush();
  assert.equal(logs.length, 1);
  assert.deepEqual(sent.map(item => item.payload.to), [owner, 'operator']);
  assert.equal(sent[0].payload.project, 'example');
  runtime = createGuardianRuntime(options);
  await runtime.tick(); await runtime.flush();
  assert.equal(sent.length, 2);
  assert.equal(guardianStatus({ bus, now: 1000000 }).ok, true);
  assert.match(guardianStatus({ bus, now: 1000000 }).message, /dry-run/);
  assert.match(guardianStatus({ bus, now: 1100000 }).message, /stale/);
});

test('delivery retries keep a stable operation ID and never resend acknowledged recipient', async t => {
  const bus = scratch(t), attempts = [], logs = [];
  writeFileSync(join(bus, 'config.json'), JSON.stringify({ ownerIdentity: 'operator', url: 'http://hub.example' }));
  let fail = true;
  const runtime = createGuardianRuntime({ bus, pid: 99, now: () => 1000000,
    snapshot: async () => [row(10, { env, rss: 9 * GiB })], health: async () => ({}), signal: () => assert.fail('signal'),
    log: text => logs.push(text), deliver: async item => {
      attempts.push(item.payload); if (item.payload.to === 'operator' && fail) throw new Error('offline');
    } });
  await runtime.tick(); await runtime.flush();
  await runtime.tick(); await runtime.flush();
  assert.equal(attempts.filter(item => item.to === owner).length, 1);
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

test('pressure serializes even simultaneous cap and orphan violations', async () => {
  const h = harness({ dryRun: false });
  const rows = [row(10, { env, rss: 9 * GiB }), row(20, { env, rss: 12 * GiB })];
  await h.sample(rows, { pressure: 'critical' });
  assert.deepEqual(h.signals, [[20, 'SIGTERM']]);
  h.advance(5000); await h.sample(undefined, { pressure: 'critical' });
  assert.equal(h.signals.length, 1);
  await h.sample([rows[0]], { pressure: 'critical' });
  assert.deepEqual(h.signals.at(-1), [10, 'SIGTERM']);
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
  const make = (dryRun, saved) => new Guardian({ config: { dryRun }, saved, now: () => 1000000,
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

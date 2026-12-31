import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { workRunsText, workRunsShort, machineState, recentMachine } from '../../lib/work-runs.mjs';
import { workReminder } from '../../lib/work-reminder.mjs';
import { standingRulesBlock, STANDING_RULES_MAX } from '../../lib/standing-rules.mjs';
import { recordMachineBeat, machineHealthRows, resetMachinesForTest } from '../../lib/capacity-machines.mjs';
const now = Date.now();
const machine = (machine, platform, extra = {}) => ({ machine, platform, ts: now, heartbeat: true, cpuPct: 20, memPressurePct: 40, memUsed: 40, memTotal: 100, diskFree: 40, diskTotal: 100, ...extra });
const capacity = { ts: now, machines: [machine('studio-mac', 'darwin', { cpuPct: 550 }), machine('linuxbox', 'linux'), machine('render-mac', 'darwin', { diskFree: 4.3 }), machine('deadbox', 'linux', { ts: now - 86_400_000 })], budgets: { snapshots: [{ machine: 'linuxbox', ts: now, providers: [{ provider: 'codex', kind: 'quota', ok: true, remainingPct: 80 }, { provider: 'zai', kind: 'quota', ok: true, remainingPct: 10, low: true }] }] } };
const options = { now, localNames: ['studio-mac'] };
test('full Mac, refused disk, dead entries, available agents and commands in <=900 chars', () => {
  const text = workRunsText(capacity, options);
  assert.ok(text.startsWith('<trantor-where-work-runs>\nCoding goes to agents on other machines'));
  assert.match(text, /This machine: full/);
  assert.match(text, /start nothing heavy here/);
  assert.match(text, /Not usable now: render-mac \(Mac, Xcode\), full \(disk 4.3% free\)/);
  assert.match(text, /linuxbox \(Linux\): agents, tests, builds, browsers/);
  assert.match(text, /trantor run --machine linuxbox/);
  assert.match(text, /codex \(80% left\); glm \(10% left, low\)/);
  assert.doesNotMatch(text, /deadbox/);
  assert.ok(text.length <= 900, String(text.length));
  assert.ok(standingRulesBlock('fresh', workRunsShort(capacity, options)).length <= STANDING_RULES_MAX);
});
test('hub away is unknown with a capacity command and preserves default', () => {
  const text = workRunsText(null, options);
  assert.match(text, /This machine: unknown/);
  assert.match(text, /trantor capacity/);
  assert.match(text, /Coding goes to agents on other machines/);
});
test('pressure, load, disk and stale health are distinguished', () => {
  assert.equal(machineState(machine('linuxbox', 'linux', { memPressurePct: 96 }), now).state, 'full');
  assert.equal(machineState(machine('linuxbox', 'linux', { cpuPct: 85 }), now).state, 'busy');
  assert.equal(machineState(machine('linuxbox', 'linux', { ts: now - 120000 }), now).state, 'unknown');
  assert.equal(recentMachine({ machine: 'no-heartbeat' }, now), false);
  assert.equal(machineState(machine('studio-mac', 'darwin', { memPressurePct: 100 }), now).state, 'free');
});
test('expired beats are pruned on reads even without new writes', () => {
  resetMachinesForTest(); recordMachineBeat(machine('oldbox', 'linux'), now);
  assert.equal(machineHealthRows(now + 86_400_001).length, 0);
});
test('one advisory per busy episode, recovery resets, off/local-only ignored', t => {
  const out = new URL('../../.agent-bus-out/', import.meta.url); mkdirSync(out, { recursive: true });
  const busDir = mkdtempSync(join(out.pathname, 'work-reminder-')); t.after(() => rmSync(busDir, { recursive: true, force: true }));
  const args = { capacity, options, busDir, session: 'probe', command: 'cargo test --jobs 2' };
  assert.equal(workReminder({ ...args, config: { localWorkReminder: 'off' } }), '');
  assert.equal(workReminder({ ...args, description: 'Needs this machine: attached device' }), '');
  assert.equal(workReminder({ ...args, command: 'xcodebuild build' }), '');
  assert.match(workReminder(args), /trantor run --machine linuxbox -- sh -lc 'cargo test --jobs 2'/);
  assert.equal(workReminder(args), '');
  const recovered = structuredClone(capacity); recovered.machines[0].cpuPct = 10;
  assert.equal(workReminder({ ...args, capacity: recovered, command: 'git status' }), '');
  assert.match(workReminder(args), /This machine is full/);
});
test('entrypoints carry shared defaults and the existing pretool path registers advice', () => {
  const root = new URL('../../', import.meta.url);
  for (const file of ['bin/new.mjs', 'lib/dispatcher/preflight.mjs']) assert.match(readFileSync(new URL(file, root), 'utf8'), /WORK_DEFAULT/);
  const hooks = JSON.parse(readFileSync(new URL('hooks/hooks.json', root), 'utf8'));
  assert.ok(hooks.hooks.PreToolUse.some(row => row.matcher === 'Bash' && row.hooks.some(h => h.command.includes('work-reminder.mjs'))));
});

test('cached facts survive a five-second hub, age visibly, and local health ignores the hub', async t => {
  const { createServer } = await import('node:http');
  const { workCapacity } = await import('../../hooks/lib/work-capacity.mjs');
  const { writeWorkCapacity } = await import('../../lib/work-capacity-cache.mjs');
  const dir = mkdtempSync(new URL('../../.agent-bus-out/cached-work-', import.meta.url).pathname);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let requests = 0;
  const timers = new Set();
  const server = createServer((_req, res) => {
    requests++;
    const timer = setTimeout(() => { timers.delete(timer); res.end(JSON.stringify(capacity)); }, 5000);
    timers.add(timer);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const timer of timers) clearTimeout(timer); server.closeAllConnections(); server.close(); });
  const hub = `http://127.0.0.1:${server.address().port}`;
  const os = { cpus: () => Array(16).fill({}), loadavg: () => [40, 40], totalmem: () => 100, freemem: () => 40,
    memAvailable: () => 40, disk: () => ({ free: 40, total: 100 }), platform: () => 'linux' };
  const opts = { bus: dir, hub, config: { machineLabel: 'studio-mac' }, os, now };
  for (const minutes of [10, 20]) {
    const at = now - minutes * 60_000;
    const cached = structuredClone(capacity);
    for (const m of cached.machines) m.ts -= minutes * 60_000;
    cached.machines[0].cpuPct = 10; // The hub thinks this computer is free.
    writeWorkCapacity(dir, 'sample', hub, cached, at);
    const started = Date.now();
    const result = await workCapacity('sample', opts);
    assert.ok(Date.now() - started < 1500);
    const text = workRunsText(result.capacity, result.options);
    assert.match(text, /This machine: full/);
    if (minutes === 10) {
      assert.match(text, /codex \(80% left\)/);
      assert.equal(requests, 0);
      assert.match(text, /Start: trantor up --machine linuxbox codex/);
      assert.doesNotMatch(text, /as of/);
    } else {
      assert.match(text, /codex \(80% left; on linuxbox\)/);
      assert.equal(requests, 1);
      assert.match(text, /as of/);
      assert.match(text, /trantor up --wait/);
    }
  }
  const noCache = await workCapacity('other-project', opts);
  assert.equal(noCache.capacity, null);
  assert.match(workRunsText(noCache.capacity, noCache.options), /This machine: full/);
});

test('all busy machines accept agents, all full machines give a waiting action', () => {
  const input = structuredClone(capacity);
  input.machines = [machine('linuxbox', 'linux', { cores: 16, load5Pct: 81.25 })];
  const text = workRunsText(input, options);
  assert.match(text, /Start: trantor up --machine linuxbox codex/);
  assert.match(text, /busy.*agents are fine, big test runs wait/);
  assert.doesNotMatch(text, /Not usable now|trantor run/);
  input.machines[0].diskFree = 4;
  assert.match(workRunsText(input, options), /Start: wait with trantor up --wait <agent>, or ask the operator/);
  assert.doesNotMatch(workRunsText(input, options), /trantor up --machine|trantor run/);
  input.machines[0].diskFree = 40;
  input.machines[0].refused = true;
  assert.match(workRunsText(input, options), /Not usable now.*refused/);
});

test('refused machines never get commands; hub plans survive unavailable machines', () => {
  const allBusy = structuredClone(capacity); allBusy.machines[1].cpuPct = 300;
  const text = workRunsText(allBusy, options);
  assert.match(text, /codex \(80% left; on linuxbox\)/);
  assert.doesNotMatch(text, /trantor (?:run|up) --machine/);
  assert.doesNotMatch(text, /OS unknown|Agents.*unknown/);
});
test('registry supplies old reporters OS and groups one host using its seat account', () => {
  const input = { machines: [machine('root-box', undefined), machine('agent-box', undefined)] };
  const config = { seatMachine: 'agent-box', machines: {
    'root-box': { ssh: 'root@10.1.2.3', platform: 'linux' },
    'agent-box': { ssh: 'agents@10.1.2.3', platform: 'linux' },
  } };
  const text = workRunsText(input, { now, config });
  assert.match(text, /agent-box \(Linux\)/); assert.doesNotMatch(text, /root-box/);
});
test('five-minute load wins over a short spike and is already normalized by cores', () => {
  assert.equal(machineState(machine('box', 'linux', { cpuPct: 250, load5Pct: 10, cores: 16 }), now).state, 'free');
  assert.equal(machineState(machine('box', 'linux', { cpuPct: 10, load5Pct: 100, cores: 16 }), now).state, 'busy');
});
test('Mac available memory reads a query only, failed queries stay unknown, five-minute load survives hub mirror', async () => {
  const { macAvailableMemory, healthPayload } = await import('../../lib/machine-health.mjs');
  const run = (command, args, options) => {
    assert.equal(command, 'memory_pressure'); assert.deepEqual(args, ['-Q']); assert.equal(options.timeout, 3000);
    return 'System-wide memory free percentage: 32%\n';
  };
  assert.equal(macAvailableMemory(1000, run), 320);
  assert.equal(macAvailableMemory(1000, () => 'other output'), null);
  assert.equal(macAvailableMemory(1000, () => { throw Error('unavailable'); }), null);
  const os = { cpus: () => Array(16).fill({}), loadavg: () => [1.6, 3.2, 4], totalmem: () => 1000, freemem: () => 10,
    memAvailable: () => null, platform: () => 'darwin' };
  const beat = healthPayload(os, 'testbox', () => now);
  assert.equal(beat.cpuPct, 10); assert.equal(beat.load5Pct, 20); assert.equal(beat.memPressurePct, null);
  resetMachinesForTest(); recordMachineBeat(beat, now);
  assert.equal(machineHealthRows(now)[0].load5Pct, 20);
});
test('new project reports enrollment gap to its orchestrator without touching the service', async () => {
  const { newProjectEnrollment } = await import('../../lib/new-enrollment.mjs');
  const config = { seatMachine: 'agent-box', machines: { 'agent-box': { ssh: 'agents@box' } } };
  const probe = stdout => ({ config, routeArgs: () => [], run: (cmd, args, opts) => {
    assert.equal(cmd, 'ssh'); assert.match(args.at(-1), /trantor enroll-service status/);
    assert.doesNotMatch(args.at(-1), /install|uninstall/); assert.equal(opts.timeout, 6000);
    return { status: 0, stdout };
  } });
  assert.equal(newProjectEnrollment('sample', probe('Projects: sample, existing')).enrolled, true);
  const missing = newProjectEnrollment('sample', probe('Projects: existing'));
  assert.equal(missing.enrolled, false); assert.match(missing.note, /sample is missing from agent-box/);
  const unknown = newProjectEnrollment('sample', { config, routeArgs: () => [], run: () => ({ status: 255 }) });
  assert.equal(unknown.enrolled, null); assert.doesNotMatch(unknown.note, /signed out/);
  assert.equal(newProjectEnrollment('sample', { config: {} }), null);
});

test('new CLI gives an unenrolled project the warning in JSON and its start instructions', async t => {
  const { spawn } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { startTestHub } = await import('../lib/test-hub.mjs');
  const { drillEnv } = await import('../drill-env.mjs');
  const root = new URL('../../', import.meta.url).pathname;
  const dir = mkdtempSync(join(root, '.agent-bus-out/new-enrollment-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bus = join(dir, 'bus'), bin = join(dir, 'bin');
  mkdirSync(bus); mkdirSync(bin);
  writeFileSync(join(bin, 'ssh'), '#!/bin/sh\nprintf "Service: active\\nProjects: existing\\n"\n', { mode: 0o755 });
  writeFileSync(join(bus, 'config.json'), JSON.stringify({ seatMachine: 'agents-box', machines: { 'agents-box': { ssh: 'agents@fake.invalid' } } }));
  const hub = await startTestHub({ dir: join(dir, 'hub'), env: { RELAY_AUTH: 'off' } });
  t.after(() => hub.stop());
  const env = drillEnv({ HOME: dir, AGENT_BUS_DIR: bus, RELAY_URL: hub.base, RELAY_SESSION: 'genesis:sample',
    PATH: `${bin}:${process.env.PATH}`, TRANTOR_DEV_ROOT: join(dir, 'projects') });
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, [join(root, 'bin/new.mjs'), 'sample', '--permissions', 'ask', '--json'],
      { cwd: dir, env, timeout: 20000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => stdout += d); child.stderr.on('data', d => stderr += d);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.seatEnrollment.enrolled, false);
  assert.match(report.seatEnrollment.note, /sample is missing from agents-box/);
  assert.match(readFileSync(join(report.dir, 'CLAUDE.md'), 'utf8'), /At project creation: Seat enrollment/);
  assert.match(JSON.parse(readFileSync(join(report.dir, '.trantor/seat-enrollment.json'), 'utf8')).note, /sample is missing/);
});

test('hub-wide plans render even without a named machine, while expired snapshots are omitted', () => {
  const text = workRunsText({ budgets: { snapshots: [{ machine: '', ageMs: 1000, providers: [{ provider: 'kimi', ok: true, remainingPct: 80 }] },
    { machine: 'old', ageMs: 90000000, providers: [{ provider: 'codex', ok: true, remainingPct: 100 }] }] } }, options);
  assert.match(text, /kimi \(80% left\)/); assert.doesNotMatch(text, /codex|reported-plans/);
});
test('old machine probes persist the measured OS for subsequent session starts', async t => {
  const { inventory } = await import('../crew/machine-check-fixture.mjs');
  const { addMachine } = await import('../../lib/machines.mjs');
  const dir = mkdtempSync(new URL('../../.agent-bus-out/os-probe-', import.meta.url).pathname);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [os, platform] of [['Linux', 'linux'], ['Darwin', 'darwin']]) {
    const path = join(dir, platform, 'config.json');
    const saved = addMachine({ name: 'workstation', ssh: 'agents@fake.invalid' }, { path,
      run: (_cmd, args) => args.includes('-G') ? 'user agents\nport 22' : inventory({ os: [os] }) });
    assert.equal(saved.platform, platform);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).machines[saved.label].platform, platform);
  }
});

test('known plans supply default launch commands when the free seat account has no budget collector', () => {
  const input = { machines: [machine('agents', 'linux')], budgets: { providers: [{ machine: 'other-account', provider: 'kimi', ok: true, remainingPct: 80 }] } };
  const opts = { now, config: { seatMachine: 'agents' } };
  assert.match(workRunsText(input, opts), /Start: trantor up kimi \(80% left\)/);
  input.machines[0].diskFree = 4;
  assert.doesNotMatch(workRunsText(input, opts), /trantor up kimi|trantor run --machine agents/);
});


test('grouping another account on this computer preserves directly measured local health', () => {
  const config = { seatMachine: 'agent-box', machines: {
    'root-box': { ssh: 'root@same-host' }, 'agent-box': { ssh: 'agents@same-host' },
  } };
  const input = { machines: [machine('agent-box', 'linux')] };
  const text = workRunsText(input, { now, config, localNames: ['root-box'],
    localHealth: machine('root-box', 'linux', { cpuPct: 300 }) });
  assert.match(text, /This machine: full/);
  assert.match(text, /trantor up --wait/);
});

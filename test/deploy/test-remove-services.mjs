import '../isolate-bus.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { removalPlan, removeSetup } from '../../lib/remove-setup.mjs';
function fixture(platform = 'darwin') {
  const home = mkdtempSync(join(process.env.HOME, 'services-'));
  const systemDir = join(home, 'system'), daemonDir = join(home, 'daemons');
  for (const dir of [systemDir, daemonDir, join(home, 'Library/LaunchAgents'), join(home, '.config/systemd/user')]) mkdirSync(dir, { recursive: true });
  const calls = [];
  const options = { home, systemDir, daemonDir, platform, processes: () => [], execute: (cmd, args) => { calls.push([cmd, args]); return ''; } };
  return { home, calls, options };
}
test('removes an existing guardian before npm, but never similarly named or unrelated services', async () => {
  const f = fixture();
  const dir = join(f.home, 'Library/LaunchAgents');
  const owned = join(dir, 'com.trantor.resource-guardian.plist');
  writeFileSync(owned, '<string>com.trantor.resource-guardian</string><string>/fixture/.agent-bus/launchers/trantor-resource-guardian</string>');
  writeFileSync(join(dir, 'com.trantor.resource-guardian-other.plist'), '<string>/other/program</string>');
  writeFileSync(join(dir, 'com.trantor.herdr.plist'), '<string>/other/program</string>');
  const plan = removalPlan(f.options).join('\n');
  assert.match(plan, /resource-guardian\.plist/);
  assert.doesNotMatch(plan, /com.trantor.hub\.plist|com.trantor.herdr.plist|guardian-other/);
  assert.deepEqual(await removeSetup(f.options), []);
  assert.equal(existsSync(owned), false);
  assert.ok(existsSync(join(dir, 'com.trantor.resource-guardian-other.plist')));
  assert.ok(existsSync(join(dir, 'com.trantor.herdr.plist')));
  assert.ok(f.calls.findIndex(([cmd]) => cmd === 'launchctl') < f.calls.findIndex(([cmd]) => cmd === 'npm'));
});
test('active local seat refuses before any mutation or service call', async () => {
  const f = fixture();
  f.options.processes = () => [{ pid: 123, command: '/usr/bin/node /fixture/bin/crew-runner.mjs', comm: 'node' }];
  await assert.rejects(removeSetup(f.options), /still running.*trantor down/);
  assert.equal(f.calls.length, 0);
});

import { SERVICE_CATALOG } from '../../lib/service-catalog.mjs';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { assertNoSessions, localProcesses } from '../../lib/uninstall-sessions.mjs';
import { spawn } from 'node:child_process';
for (const platform of ['darwin', 'linux']) test(`all catalog services are removed on ${platform} before package removal`, async () => {
  const f = fixture(platform), paths = [];
  for (const spec of SERVICE_CATALOG) {
    const names = platform === 'darwin' ? (spec.label ? [spec.label.replace('{account}', 'fixture') + '.plist'] : []) : spec.units || [];
    for (const name of names) {
      const dirs = platform === 'darwin' ? [spec.daemon ? f.options.daemonDir : join(f.home, 'Library/LaunchAgents')] : spec.scope === 'both' ? [f.options.systemDir, join(f.home, '.config/systemd/user')] : [spec.scope === 'user' ? join(f.home, '.config/systemd/user') : f.options.systemDir];
      for (const dir of dirs) {
        const path = join(dir, name);
        writeFileSync(path, `${spec.matches[0]}\n`);
        paths.push(path);
      }
    }
  }
  for (const path of paths) assert.ok(removalPlan(f.options).some(line => line.includes(path)), path);
  await removeSetup(f.options);
  for (const path of paths) assert.equal(existsSync(path), false, path);
  const packageIndex = f.calls.findIndex(([cmd]) => cmd === 'npm');
  assert.ok(packageIndex > 0);
  for (const [index, [cmd]] of f.calls.entries()) if (['launchctl', 'systemctl'].includes(cmd)) assert.ok(index < packageIndex);
});
test('only the exact generated cron line is removed, similar commands remain', async () => {
  const f = fixture('linux');
  const own = `5 9 * * 1 ${f.home}/.local/bin/scrooge-capabilities > ${f.home}/.token-scrooge/capabilities-refresh.log 2>&1`;
  const other = `${own} # personal job`, similar = own.replace('scrooge-capabilities >', 'scrooge-capabilities-other >');
  let written;
  f.options.execute = (cmd, args, options) => { f.calls.push([cmd, args]); if (cmd === 'crontab') { if (args[0] === '-l') return `${own}\n${other}\n${similar}\n`; written = options.input; } return ''; };
  assert.match(removalPlan(f.options).join('\n'), /weekly scrooge-capabilities cron/);
  await removeSetup(f.options);
  assert.equal(written, `${other}\n${similar}\n`);
});
test('a stop failure keeps the service definition and the package', async () => {
  const f = fixture();
  const path = join(f.home, 'Library/LaunchAgents/com.trantor.duty.plist');
  writeFileSync(path, '/fixture/.agent-bus/launchers/trantor-duty\n');
  f.options.execute = (cmd, args) => { f.calls.push([cmd, args]); throw new Error('fixture failure'); };
  const failures = await removeSetup(f.options);
  assert.match(failures[0], /Cannot stop/);
  assert.ok(existsSync(path));
  assert.ok(!f.calls.some(([cmd]) => cmd === 'npm'));
});
test('a matching filename with another executable is left alone', async () => {
  const f = fixture();
  const path = join(f.home, 'Library/LaunchAgents/com.trantor.canary.plist');
  writeFileSync(path, '/other/bin/canary.mjs-other\n');
  await removeSetup(f.options);
  assert.ok(existsSync(path));
});
test('orchestrator wrappers, tagged model processes and saved sessions refuse; unrelated models do not', () => {
  const f = fixture();
  mkdirSync(join(f.home, '.agent-bus'));
  const id = '12345678-1234-1234-1234-123456789abc';
  writeFileSync(join(f.home, '.agent-bus/orch-sessions.txt'), `fixture ${id}\n`);
  for (const row of [
    { comm: 'node', command: 'node /fixture/lib/orchestrator-agents.mjs {}' },
    { comm: 'claude', command: `claude --resume ${id}` },
    { comm: 'codex', command: 'codex TRANTOR_ORCH=fixture' },
    { comm: 'opencode', command: 'opencode RELAY_AGENT=fixture:project' },
  ]) assert.throws(() => assertNoSessions({ home: f.home, processes: () => [row] }), /still running.*trantor down/);
  assert.doesNotThrow(() => assertNoSessions({ home: f.home, processes: () => [{ comm: 'claude', command: 'claude --resume personal' }] }));
});

// A new writer must join the shared catalog; read-only tools and transient scopes are reviewed exceptions.
const exceptions = {
  'bin/doctor.mjs': 'reads launch agents and prints cron repair guidance',
  'bin/drill-surface.mjs': 'reads app metadata',
  'bin/drill-mac-report.mjs': 'reads app metadata',
  'bin/release-mac.mjs': 'writes app metadata, not a service',
  'lib/remove-services.mjs': 'removes catalog services',
  'lib/seat-memory.mjs': 'renders memory limits and transient seat scopes only',
  'deploy/install-seat-memory.mjs': 'prints a dry-run; does not install units',
  'lib/machine-join/setup.sh': 'enables the OS-owned SSH service',
};
function unlistedWriters(root) {
  const writers = new Set(SERVICE_CATALOG.flatMap(row => row.writers));
  const found = [];
  function walk(dir) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) { if (!['node_modules', '.git'].includes(entry.name)) walk(file); continue; }
      if (!/\.(mjs|sh|py)$/.test(file)) continue;
      const source = readFileSync(join(root, file), 'utf8');
      if (/(?:writeFile(?:Sync)?\s*\(|cat\s*>|cat\s*<<|install\s+-[a-z]|crontab|sed\s+-)/.test(source) && /LaunchAgents|LaunchDaemons|systemd|crontab|\.plist/.test(source) && !writers.has(file) && !exceptions[file]) found.push(file);
    }
  }
  for (const dir of ['bin', 'lib', 'deploy', 'engine']) walk(dir);
  return found;
}
test('every service writer is registered and consumes the shared catalog', () => {
  const root = new URL('../../', import.meta.url).pathname;
  assert.deepEqual(unlistedWriters(root), []);
  for (const writer of new Set(SERVICE_CATALOG.flatMap(row => row.writers))) {
    assert.match(readFileSync(join(root, writer), 'utf8'), /serviceSpec\(|service-catalog\.mjs|service-value\.py|@@MACHINE_LABEL@@/, writer);
  }
  const f = fixture();
  for (const dir of ['bin', 'lib', 'deploy', 'engine']) mkdirSync(join(f.home, dir));
  writeFileSync(join(f.home, 'bin/new-service.mjs'), "writeFileSync('Library/LaunchAgents/new.plist', text)");
  assert.deepEqual(unlistedWriters(f.home), ['bin/new-service.mjs']);
  rmSync(join(f.home, 'bin/new-service.mjs'));
});

test('actual service renderers produce removable definitions', async () => {
  const { guardianPlist, guardianSystemd } = await import('../../lib/guardian/service.mjs');
  const { balancesPlist, balancesSystemdUnit } = await import('../../bin/balances-agent.mjs');
  const { relayPlist, relaySystemdUnit } = await import('../../lib/relay-service.mjs');
  const { canaryPlist } = await import('../../lib/canary/canary.mjs');
  const { diskSystemdUnits } = await import('../../lib/disk-schedule.mjs');
  for (const platform of ['darwin', 'linux']) {
    const f = fixture(platform), bus = join(f.home, '.agent-bus');
    const options = { home: f.home, bus, busDir: bus, context: {}, cwd: '/fixture/trantor', launcher: join(bus, 'relay-launch.sh'), log: join(bus, 'relay.log'), target: 'default.target' };
    const definitions = platform === 'darwin' ? {
      'com.trantor.resource-guardian.plist': guardianPlist({ ...options, launcher: join(bus, 'launchers/trantor-resource-guardian') }),
      'com.trantor.balances.plist': balancesPlist({ ...options, launcher: join(bus, 'launchers/trantor-balances') }),
      'com.trantor.relay.plist': relayPlist(options),
      'com.trantor.canary.plist': canaryPlist({ ...options, launcher: join(bus, 'launchers/trantor-canary') }),
    } : {
      'trantor-resource-guardian.service': guardianSystemd(options).service,
      'trantor-balances.service': balancesSystemdUnit({ ...options, launcher: join(bus, 'launchers/trantor-balances') }),
      'trantor-relay.service': relaySystemdUnit(options),
      'trantor-disk.service': diskSystemdUnits({ scriptPath: '/fixture/bin/disk.mjs' }).service,
      'trantor-disk.timer': diskSystemdUnits({ scriptPath: '/fixture/bin/disk.mjs' }).timer,
    };
    const dir = join(f.home, platform === 'darwin' ? 'Library/LaunchAgents' : '.config/systemd/user');
    for (const [name, body] of Object.entries(definitions)) writeFileSync(join(dir, name), body);
    await removeSetup(f.options);
    for (const name of Object.keys(definitions)) assert.ok(!existsSync(join(dir, name)), name);
  }
});
test('CLI refusal is one line with stop instructions before showing a plan', async () => {
  const { spawnSync } = await import('node:child_process');
  const f = fixture();
  mkdirSync(join(f.home, 'bin'));
  writeFileSync(join(f.home, 'bin/ps'), '#!/bin/sh\necho "123 node node /fixture/bin/crew-runner.mjs"\n', { mode: 0o755 });
  const run = spawnSync(process.execPath, [new URL('../../bin/uninstall.mjs', import.meta.url).pathname, '--yes'], { env: { ...process.env, HOME: f.home, PATH: `${f.home}/bin:${process.env.PATH}` }, encoding: 'utf8', timeout: 5000 });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.equal(run.stderr.trim().split('\n').length, 1);
  assert.match(run.stderr, /still running.*trantor down/);
});
test('the running programs are read whole on a busy machine', async () => {
  // Together more than the 1 MB a child's output may have by default.
  const env = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`FIXTURE_${i}`, 'x'.repeat(60_000)]));
  const children = Array.from({ length: 6 }, () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env, stdio: 'ignore' }));
  try {
    await Promise.all(children.map(child => new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); })));
    const pids = new Set(localProcesses().map(row => row.pid));
    for (const child of children) assert.ok(pids.has(child.pid), String(child.pid));
  } finally { for (const child of children) child.kill('SIGKILL'); }
});

for (const denied of ['stop', 'remove']) test(`a denied system service ${denied} keeps the package and continues other cleanup`, async () => {
  const f = fixture();
  const machine = join(f.options.daemonDir, 'com.trantor.machine.fixture.plist');
  const user = join(f.home, 'Library/LaunchAgents/com.trantor.duty.plist');
  const spec = SERVICE_CATALOG.find(row => row.id === 'machine');
  writeFileSync(machine, `${spec.matches[0]}\n`);
  writeFileSync(user, '/fixture/.agent-bus/launchers/trantor-duty\n');
  mkdirSync(join(f.home, '.codex'));
  writeFileSync(join(f.home, '.codex/AGENTS.md'), '<!-- trantor:orchestrator-brief:start -->managed<!-- trantor:orchestrator-brief:end -->personal');
  mkdirSync(join(f.home, '.claude'), { recursive: true });
  writeFileSync(join(f.home, '.claude/settings.json'), '{"permissions":{"allow":["mcp__plugin_trantor_relay__*","Read"]}}');
  const error = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  f.options.execute = (cmd, args) => {
    f.calls.push([cmd, args]);
    if (denied === 'stop' && cmd === 'launchctl' && args.includes('system/com.trantor.machine.fixture')) throw error;
    return '';
  };
  f.options.removeService = path => { if (denied === 'remove' && path === machine) throw error; rmSync(path); };
  const failures = await removeSetup(f.options);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /package kept\. Run: sudo sh -c /);
  assert.ok(failures[0].includes(machine));
  assert.equal(failures[0].includes('launchctl bootout'), denied === 'stop');
  assert.ok(existsSync(machine));
  assert.equal(existsSync(user), false);
  assert.equal(readFileSync(join(f.home, '.codex/AGENTS.md'), 'utf8'), 'personal');
  assert.deepEqual(JSON.parse(readFileSync(join(f.home, '.claude/settings.json'))).permissions.allow, ['Read']);
  assert.ok(!f.calls.some(([cmd]) => cmd === 'npm'));
});

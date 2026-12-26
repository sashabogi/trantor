import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { seatProcesses, processWitnesses } from '../../bin/crew/processes.mjs';
import { down } from '../../bin/crew/state.mjs';
import { stopElsewhere } from '../../bin/crew/remote-down.mjs';
import { swapElsewhere, seatDirHere } from '../../bin/crew/remote-swap.mjs';
import { createHerdrAdapter } from '../../bin/crew/herdr.mjs';

function fixture() {
  const out = resolve('.agent-bus-out'); mkdirSync(out, { recursive: true });
  const root = mkdtempSync(join(out, 'down-proof-'));
  const dir = join(root, 'projects/fixture'); mkdirSync(dir, { recursive: true });
  const seatDir = join(root, 'seats'); mkdirSync(seatDir);
  const ctx = { project: 'fixture', dir, seatDir, home: root, statePath: join(root, 'crew-windows.txt'), env: { PATH: '/usr/bin:/bin', HOME: root, AGENT_BUS_DIR: root, TRANTOR_DEV_ROOT: join(root, 'projects') }, dry: false };
  writeFileSync(join(root, 'crew-runner.mjs'), "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);\n");
  return { root, ctx, clean: () => rmSync(root, { recursive: true, force: true }) };
}
async function runner(f, name, dir = f.ctx.dir) {
  const child = spawn(process.execPath, [join(f.root, 'crew-runner.mjs'), name, dir, '--await-contract'], { cwd: f.root, stdio: ['ignore', 'pipe', 'pipe'] });
  await once(child.stdout, 'data'); return child;
}
async function cleanup(children) {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
}

test('HOME cwd finds an unrecorded runner and excludes similar names and other projects', async () => {
  const f = fixture(), children = [];
  try {
    children.push(await runner(f, 'codex-2'), await runner(f, 'codex-25'), await runner(f, 'codex-2', join(f.root, 'other')));
    assert.deepEqual(seatProcesses({ ...f.ctx, dir: f.root }, 'fixture', 'codex-2'), [children[0].pid]);
  } finally { await cleanup(children); f.clean(); }
});

test('rowless runner ignoring SIGTERM is stopped, siblings survive', async () => {
  const f = fixture(), children = [], removed = [];
  try {
    children.push(await runner(f, 'codex-2'), await runner(f, 'codex-25'), await runner(f, 'codex-2', join(f.root, 'other')));
    const result = await down(f.ctx, ['codex-2'], {}, { unregister: async () => { removed.push(true); return { removed: false }; } });
    await sleep(30);
    assert.equal(result, 0);
    assert.notEqual(children[0].signalCode, null);
    assert.equal(children[1].signalCode, null); assert.equal(children[2].signalCode, null);
    assert.equal(removed.length, 1);
  } finally { await cleanup(children); f.clean(); }
});

test('a pane that remains open fails and keeps its row', async () => {
  const f = fixture();
  try {
    writeFileSync(f.ctx.statePath, 'fixture\therdr\tcodex-2\tp1\n');
    const result = await down(f.ctx, ['codex-2'], { herdr: { closePane: () => true, paneAlive: () => true } }, { unregister: async () => assert.fail('must keep hub row') });
    assert.equal(result, 1); assert.match(readFileSync(f.ctx.statePath, 'utf8'), /codex-2/);
  } finally { f.clean(); }
});

test('a pane someone closed before does not hold up the stop', async () => {
  const f = fixture(), removed = [];
  try {
    writeFileSync(f.ctx.statePath, 'fixture\therdr\tcodex-2\tp1\n');
    const herdr = { closePane: () => false, paneGone: () => true };
    assert.equal(await down(f.ctx, ['codex-2'], { herdr }, { unregister: async () => { removed.push(true); return { removed: true }; } }), 0);
    assert.equal(removed.length, 1);
    assert.equal(existsSync(f.ctx.statePath), false, 'the last row is gone, and the list with it');
  } finally { f.clean(); }
});

test('missing herdr cannot prove a pane stopped', async () => {
  const f = fixture();
  try {
    f.ctx.env.PATH = f.root;
    writeFileSync(f.ctx.statePath, 'fixture\therdr\tcodex-2\tp1\n');
    const result = await down(f.ctx, ['codex-2'], { herdr: createHerdrAdapter(f.ctx) }, { unregister: async () => assert.fail('must keep hub row') });
    assert.equal(result, 1); assert.match(readFileSync(f.ctx.statePath, 'utf8'), /codex-2/);
  } finally { f.clean(); }
});


test('remote down and swap enter the login shell with tools absent from the SSH PATH', async () => {
  const f = fixture();
  const executable = (path, body) => { writeFileSync(path, body); chmodSync(path, 0o755); };
  try {
    const bin = join(f.root, 'ssh-bin'), local = join(f.root, '.local/bin');
    mkdirSync(bin); mkdirSync(local, { recursive: true });
    executable(join(bin, 'ssh'), `#!${process.execPath}
import { spawnSync } from 'node:child_process';
const r = spawnSync('/bin/sh', ['-c', process.argv.at(-1)], { env: process.env, stdio: 'inherit' }); process.exit(r.status ?? 1);
`);
    executable(join(f.root, 'login-shell'), `#!/bin/sh
[ "$1" = "-lc" ] || exit 42
PATH="$HOME/.local/bin:/usr/bin:/bin"; export PATH
exec /bin/sh -c "$2"
`);
    executable(join(local, 'trantor'), `#!/bin/sh
printf '%s\n' "$*" >> "$HOME/invocations"
printf '%s\n' '{"ok":true,"to":"qwen-3"}'
`);
    const ctx = { ...f.ctx, env: { ...f.ctx.env, PATH: bin, SHELL: join(f.root, 'login-shell') } };
    const config = { machineLabel: 'studio-mac', machines: { linuxbox: { ssh: 'linuxbox' } } };
    let calls = 0;
    const stopped = await stopElsewhere(ctx, 'codex-2', { config, peer: async () => calls++ ? null : { online: true, machine: 'linuxbox' } });
    assert.deepEqual(stopped, { stopped: true, machine: 'linuxbox' });
    const swapped = await swapElsewhere(ctx, { from: 'codex-2', replacement: 'qwen', agent: 'qwen' }, { config, sync: () => {}, peer: async () => ({ online: true, machine: 'linuxbox' }) });
    assert.equal(swapped.ok, true);
    assert.equal(readFileSync(join(f.root, 'invocations'), 'utf8'), 'down codex-2 --json\nswap codex-2 qwen --json\n');
  } finally { f.clean(); }
});

test('a process surviving both signals fails without unregistering or logging stopped', async () => {
  const f = fixture(), signals = [];
  try {
    const result = await down(f.ctx, ['codex-2'], {}, {
      processes: () => [99999999], signal: (_ids, signal) => signals.push(signal), pause: async () => {},
      unregister: async () => assert.fail('must keep hub row'),
    });
    assert.equal(result, 1); assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
    assert.throws(() => readFileSync(join(f.root, 'logs/codex-2-fixture.jsonl')), /ENOENT/);
  } finally { f.clean(); }
});

test('a process snapshot error fails without treating the seat as stale', async () => {
  const f = fixture();
  try {
    assert.equal(await down(f.ctx, ['codex-2'], {}, {
      processes: () => { throw new Error('ps failed'); },
      unregister: async () => assert.fail('must keep hub row'), elsewhere: async () => assert.fail('must not route'),
    }), 1);
  } finally { f.clean(); }
});


test('swap resolves only this project runner and strips await-contract from its directory', () => {
  const f = fixture();
  try {
    const commands = [
      `node /app/crew-runner.mjs codex-25 ${f.ctx.dir}`,
      `node /app/crew-runner.mjs codex-2 ${f.root}/other`,
      `node /app/crew-runner.mjs codex-2 ${f.ctx.dir} --await-contract`,
    ].join('\n');
    assert.equal(seatDirHere(f.ctx, 'codex-2', () => ({ status: 0, stdout: commands })), f.ctx.dir);
  } finally { f.clean(); }
});

test('tracked runner and child ignoring SIGTERM are gone before the pane closes', async () => {
  const f = fixture(), children = [];
  let descendant;
  try {
    writeFileSync(join(f.root, 'crew-runner.mjs'), `import { spawn } from 'node:child_process';
process.on('SIGTERM', () => {});
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"]);
child.stdout.once('data', () => console.log(child.pid));
setInterval(() => {}, 1000);
`);
    const child = spawn(process.execPath, [join(f.root, 'crew-runner.mjs'), 'codex-2', f.ctx.dir, '--await-contract'], { cwd: f.root, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    descendant = Number(String((await once(child.stdout, 'data'))[0]).trim());
    writeFileSync(f.ctx.statePath, 'fixture\therdr\tcodex-2\tp1\n');
    const result = await down(f.ctx, ['codex-2'], { herdr: {
      closePane: () => { assert.deepEqual(seatProcesses(f.ctx, 'fixture', 'codex-2'), []); assert.equal(processWitnesses([descendant]).size, 0); return true; }, paneGone: () => true,
    } }, { unregister: async () => ({ removed: true }) });
    assert.equal(result, 0);
    assert.equal(processWitnesses([child.pid, descendant]).size, 0);
  } finally {
    if (descendant && processWitnesses([descendant]).size) {
      try { process.kill(descendant, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    await cleanup(children); f.clean();
  }
});

test('remote CLI from HOME kills its runner and returns ok:false for a pane still present', async () => {
  const f = fixture(), children = [];
  try {
    const bin = join(f.root, 'bin'); mkdirSync(bin);
    const bus = join(f.root, '.agent-bus'); mkdirSync(bus);
    writeFileSync(join(bus, 'crew-windows.txt'), 'fixture\therdr\tcodex-2\tp1\n');
    writeFileSync(join(bin, 'herdr'), `#!${process.execPath}\nconsole.log(JSON.stringify([{ pane_id: 'p1' }]));\n`);
    chmodSync(join(bin, 'herdr'), 0o755);
    children.push(await runner(f, 'codex-2'));
    const cli = spawn(process.execPath, [resolve('bin/crew.mjs'), 'down', 'codex-2', '--json'], {
      cwd: f.root, env: { ...f.ctx.env, PATH: `${bin}:/usr/bin:/bin`, RELAY_PROJECT: 'fixture', TRANTOR_DOWN_HERE: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(cli);
    let stdout = ''; cli.stdout.on('data', data => { stdout += data; });
    const [code] = await once(cli, 'exit');
    const result = JSON.parse(stdout.trim());
    assert.equal(code, 1); assert.equal(result.ok, false); assert.match(result.reason, /pane p1 is still present/);
    assert.notEqual(children[0].signalCode, null);
    assert.match(readFileSync(join(bus, 'crew-windows.txt'), 'utf8'), /codex-2/);
  } finally { await cleanup(children); f.clean(); }
});

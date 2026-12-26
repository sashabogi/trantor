import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { down } from '../../bin/crew/state.mjs';

function fixture() {
  const out = resolve('.agent-bus-out'); mkdirSync(out, { recursive: true });
  const home = mkdtempSync(join(out, 'down-compat-'));
  const bin = join(home, 'bin'); mkdirSync(bin);
  const calls = join(home, 'calls');
  for (const command of ['osascript', 'tmux', 'herdr', 'cmux']) {
    writeFileSync(join(bin, command), `#!${process.execPath}\nimport { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(1)) + '\\n');\nprocess.exit(process.env.FIXTURE_CLOSED === '1' ? 1 : 0);\n`, { mode: 0o755 });
  }
  const savedPath = process.env.PATH;
  process.env.PATH = bin;
  const ctx = { home, dir: home, seatDir: join(home, 'seats'), statePath: join(home, 'windows'), project: 'fixture', env: { ...process.env, HOME: home, AGENT_BUS_DIR: home } };
  return { home, ctx, calls, clean: () => { process.env.PATH = savedPath; rmSync(home, { recursive: true, force: true }); } };
}

for (const kind of ['win', 'tmux', 'cmux', 'herdr']) {
  test(`${kind}: a verified local stop clears its row even if hub cleanup fails`, async () => {
    const f = fixture();
    try {
      writeFileSync(f.ctx.statePath, `fixture\t${kind}\tcodex-2\t17\nother\t${kind}\tcodex-2\t18\n`);
      const closed = [];
      const adapter = { closePane: pane => closed.push(pane), paneGone: () => true };
      const code = await down(f.ctx, ['codex-2'], { cmux: adapter, herdr: adapter }, {
        processes: () => [], unregister: async () => { throw new Error('hub unavailable'); },
      });
      assert.equal(code, 1, 'hub failure is still reported');
      assert.equal(readFileSync(f.ctx.statePath, 'utf8'), `other\t${kind}\tcodex-2\t18\n`);
      assert.equal(JSON.parse(readFileSync(join(f.home, 'logs/codex-2-fixture.jsonl'), 'utf8')).stopped, true);
      if (['win', 'tmux'].includes(kind)) assert.match(readFileSync(f.calls, 'utf8'), kind === 'win' ? /Terminal/ : /kill-pane/);
      else assert.deepEqual(closed, ['17']);
    } finally { f.clean(); }
  });
}

for (const kind of ['win', 'tmux', 'cmux', 'herdr']) {
  test(`${kind}: a window already gone still clears its row`, async () => {
    const f = fixture();
    const savedClosed = process.env.FIXTURE_CLOSED;
    process.env.FIXTURE_CLOSED = '1'; f.ctx.env.FIXTURE_CLOSED = '1';
    try {
      writeFileSync(f.ctx.statePath, `fixture\t${kind}\tcodex-2\t17\n`);
      const adapter = { closePane: () => false, paneGone: () => true };
      assert.equal(await down(f.ctx, ['codex-2'], { cmux: adapter, herdr: adapter }, {
        processes: () => [], unregister: async () => ({ removed: false }),
      }), 0);
      assert.equal(existsSync(f.ctx.statePath), false);
    } finally {
      if (savedClosed === undefined) delete process.env.FIXTURE_CLOSED;
      else process.env.FIXTURE_CLOSED = savedClosed;
      f.clean();
    }
  });
}

for (const tracked of [true, false]) {
  test(`dry run names process actions without signals or state changes (tracked=${tracked})`, async () => {
    const f = fixture(), lines = [], log = console.log;
    try {
      f.ctx.dry = true;
      if (tracked) writeFileSync(f.ctx.statePath, 'fixture\therdr\tcodex-2\tp1\n');
      console.log = line => lines.push(line);
      const adapters = { herdr: { closePane: () => true } };
      assert.equal(await down(f.ctx, ['codex-2'], adapters, {
        processes: () => [99999999], signal: () => assert.fail('dry run signalled a process'),
        unregister: async () => assert.fail('dry run contacted the hub'),
      }), 0);
      assert.ok(lines.includes('[dry] kill -TERM 99999999'));
      assert.ok(lines.includes('[dry] kill -9 99999999 if still running after SIGTERM'));
      assert.ok(lines.includes('[dry] unregister codex-2:fixture'));
      assert.equal(existsSync(f.ctx.statePath), tracked);
      assert.equal(existsSync(join(f.home, 'logs')), false);
    } finally { console.log = log; f.clean(); }
  });
}

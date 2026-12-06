// #14214: graceful shutdown preserves a partial line without persisting raw key material.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { drillEnv } from '../drill-env.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const out = join(root, '.agent-bus-out');
mkdirSync(out, { recursive: true });
for (const signal of ['SIGTERM', 'SIGINT']) {
  for (const mode of ['--tee', '--tee2']) {
    test(`${mode} flushes redacted carry once on ${signal} (#14214)`, { timeout: 5000 }, async t => {
      const work = mkdtempSync(join(out, 'redactor-signal-'));
      const target = join(work, 'capture');
      const child = spawn(process.execPath, [join(root, 'lib/redact.mjs'), mode, target], {
        env: drillEnv(), stdio: ['pipe', 'pipe', 'pipe'],
      });
      t.after(() => { child.kill('SIGKILL'); rmSync(work, { recursive: true, force: true }); });
      const closed = once(child, 'close');
      const visible = once(mode === '--tee' ? child.stdout : child.stderr, 'data');
      child.stdin.write('first line\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz');
      await visible;
      child.kill(signal);
      const [code, killedBy] = await closed;
      assert.equal(code, 0);
      assert.equal(killedBy, null);
      assert.equal(readFileSync(target, 'utf8'), 'first line\nAuthorization: Bearer <redacted:BEARER>');
    });
  }
}

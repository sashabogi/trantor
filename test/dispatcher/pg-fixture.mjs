import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from '../lib/test-hub.mjs';

const configured = process.env.DISPATCHER_TEST_DATABASE_URL || process.env.RELAY_TEST_PG_URL;
let connection;
let cluster;
let socket;

function missingBinary() {
  if (configured) return false;
  for (const binary of ['postgres', 'initdb', 'pg_ctl']) {
    const probe = spawnSync(binary, ['--version'], { encoding: 'utf8' });
    if (probe.error?.code === 'ENOENT') {
      return `Live PostgreSQL test skipped: ${binary} missing from PATH; install PostgreSQL server binaries or set DISPATCHER_TEST_DATABASE_URL`;
    }
    assert.equal(probe.status, 0, `${binary} failed: ${probe.error?.message || probe.stderr}`);
  }
  return false;
}

const skip = missingBinary();
export function pgTest(name, fn) {
  return test(name, { skip }, fn);
}

after(() => {
  if (cluster) {
    const data = join(cluster, 'pg-data');
    if (existsSync(join(data, 'postmaster.pid'))) {
      execFileSync('pg_ctl', ['-D', data, '-w', '-m', 'fast', 'stop'], { stdio: 'pipe' });
    }
    rmSync(cluster, { recursive: true, force: true });
  }
  if (socket) rmSync(socket, { recursive: true, force: true });
});

async function startPostgres() {
  if (configured) return { connectionString: configured };
  assert.equal(skip, false, 'PostgreSQL fixtures must run inside pgTest');
  const output = fileURLToPath(new URL('../../.agent-bus-out/', import.meta.url));
  mkdirSync(output, { recursive: true });
  cluster = mkdtempSync(join(output, 'dispatcher-pg-'));
  // macOS limits Unix socket paths to 103 bytes; the runner's TMPDIR exceeds that.
  socket = mkdtempSync('/tmp/trantor-pg-');
  const data = join(cluster, 'pg-data');
  execFileSync('initdb', ['-D', data, '-U', 'trantor', '-A', 'trust', '--no-locale', '-E', 'UTF8'], { stdio: 'pipe' });
  const port = await freePort();
  execFileSync('pg_ctl', ['-D', data, '-o', `-c listen_addresses='' -p ${port} -k '${socket}'`,
    '-l', join(cluster, 'pg.log'), '-w', 'start'], { stdio: 'pipe' });
  return { host: socket, port, user: 'trantor', database: 'postgres' };
}

export function postgresConnection() {
  connection ??= startPostgres();
  return connection;
}

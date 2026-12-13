import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { buildRootCommand, discoverPostgresBinaries, pgTest, postgresConnection } from './pg-fixture.mjs';

const FIXTURE_URL = pathToFileURL(fileURLToPath(new URL('./pg-fixture.mjs', import.meta.url))).href;

function writeStub(dir, name, body, mode = 0o755) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, body, 'utf8');
  chmodSync(file, mode);
  return file;
}

function writeValidStubs(dir, label = '17.0') {
  for (const name of ['postgres', 'initdb', 'pg_ctl']) {
    writeStub(dir, name, `#!/bin/sh\necho "${name} (PostgreSQL) ${label}"\n`);
  }
}

pgTest('automatic PostgreSQL uses a short private socket and disables TCP listeners', async t => {
  const connection = await postgresConnection();
  const client = new pg.Client(connection);
  t.after(() => client.end());
  await client.connect();
  assert.equal((await client.query('SELECT 1 AS ready')).rows[0].ready, 1);
  if (process.env.DISPATCHER_TEST_DATABASE_URL || process.env.RELAY_TEST_PG_URL) return;
  assert.equal((await client.query('SHOW listen_addresses')).rows[0].listen_addresses, '');
  const socket = (await client.query('SHOW unix_socket_directories')).rows[0].unix_socket_directories;
  assert.match(socket, /^\/tmp\/trantor-pg-/);
  assert.ok(Buffer.byteLength(`${socket}/.s.PGSQL.${connection.port}`) < 103);
});

test('discoverPostgresBinaries checks PATH first, then newest Linux dir, then Homebrew, and only skips when absent', t => {
  const root = mkdtempSync('/tmp/trantor-pg-discover-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const pathDir = join(root, 'path-bin');
  const linuxRoot = join(root, 'linux-pg');
  const brewRoot = join(root, '999-brew-opt');
  const emptyDir = join(root, 'empty');
  mkdirSync(emptyDir, { recursive: true });

  writeValidStubs(pathDir, '16.0');
  writeValidStubs(join(linuxRoot, '9.6', 'bin'), '9.6');
  writeValidStubs(join(linuxRoot, '15', 'bin'), '15.0');
  writeValidStubs(join(linuxRoot, '17', 'bin'), '17.0');
  writeStub(join(linuxRoot, '18', 'bin'), 'postgres', '#!/bin/sh\necho "18"\n');
  writeValidStubs(join(brewRoot, 'postgresql@14', 'bin'), '14.0');
  writeValidStubs(join(brewRoot, 'postgresql@17', 'bin'), '17.0');
  writeValidStubs(join(brewRoot, 'postgresql', 'bin'), '14.0');
  writeValidStubs(join(brewRoot, 'postgresql-common', 'bin'), '99.0');

  const fromPath = discoverPostgresBinaries({ pathEnv: pathDir, linuxRoot, homebrewRoot: brewRoot });
  assert.equal(fromPath.status, 'ok');
  assert.equal(fromPath.source, 'PATH');
  assert.equal(fromPath.bins.initdb, join(pathDir, 'initdb'));

  const fromLinux = discoverPostgresBinaries({ pathEnv: '', linuxRoot, homebrewRoot: brewRoot });
  assert.equal(fromLinux.status, 'ok');
  assert.equal(fromLinux.binDir, join(linuxRoot, '17', 'bin'));

  const fromBrew = discoverPostgresBinaries({ pathEnv: '', linuxRoot: emptyDir, homebrewRoot: brewRoot });
  assert.equal(fromBrew.status, 'ok');
  assert.equal(fromBrew.binDir, join(brewRoot, 'postgresql@17', 'bin'));

  const brewUnversionedRoot = join(root, 'brew-unversioned');
  writeValidStubs(join(brewUnversionedRoot, 'postgresql', 'bin'), '14.0');
  const fromBrewBare = discoverPostgresBinaries({ pathEnv: '', linuxRoot: emptyDir, homebrewRoot: brewUnversionedRoot });
  assert.equal(fromBrewBare.status, 'ok');
  assert.equal(fromBrewBare.binDir, join(brewUnversionedRoot, 'postgresql', 'bin'));

  const missing = discoverPostgresBinaries({ pathEnv: '', linuxRoot: emptyDir, homebrewRoot: emptyDir });
  assert.equal(missing.status, 'missing');
  assert.match(missing.reason, /no PostgreSQL server binaries/i);

  const partialRoot = join(root, 'partial-pg');
  writeStub(join(partialRoot, '17', 'bin'), 'postgres', '#!/bin/sh\necho "17"\n');
  const partial = discoverPostgresBinaries({ pathEnv: '', linuxRoot: partialRoot, homebrewRoot: emptyDir });
  assert.equal(partial.status, 'error');
  assert.match(partial.error.message, /Incomplete PostgreSQL server binaries/);
  assert.match(partial.error.message, /missing initdb, pg_ctl/);

  const nonExecRoot = join(root, 'nonexec-pg');
  writeStub(join(nonExecRoot, '17', 'bin'), 'postgres', '#!/bin/sh\necho "17"\n', 0o644);
  const nonExec = discoverPostgresBinaries({ pathEnv: '', linuxRoot: nonExecRoot, homebrewRoot: emptyDir });
  assert.equal(nonExec.status, 'error');
  assert.match(nonExec.error.message, /not executable/);

  const brokenDir = join(root, 'broken-bin');
  writeValidStubs(brokenDir, '17.0');
  writeStub(brokenDir, 'postgres', '#!/bin/sh\necho "broken shared library" >&2\nexit 127\n');
  const broken = discoverPostgresBinaries({ pathEnv: brokenDir, linuxRoot: emptyDir, homebrewRoot: emptyDir });
  assert.equal(broken.status, 'error');
  assert.match(broken.error.message, /broken shared library/);
});

test('buildRootCommand prefers runuser, falls back to POSIX-quoted su, and throws if neither exists', () => {
  const viaRunuser = buildRootCommand('postgres', '/pg/pg_ctl', ['-o', "-k '/tmp/a b'"], {
    runuserBin: '/sbin/runuser',
    suBin: '/usr/bin/su',
    platform: 'linux',
  });
  assert.deepEqual(viaRunuser, {
    command: '/sbin/runuser',
    args: ['-u', 'postgres', '--', '/pg/pg_ctl', '-o', "-k '/tmp/a b'"],
  });

  const viaLinuxSu = buildRootCommand('postgres', '/pg/pg_ctl', ['-o', "-k '/tmp/a'"], {
    runuserBin: null,
    suBin: '/usr/bin/su',
    platform: 'linux',
  });
  assert.deepEqual(viaLinuxSu, {
    command: '/usr/bin/su',
    args: ['-s', '/bin/sh', 'postgres', '-c', `'/pg/pg_ctl' '-o' '-k '\\''/tmp/a'\\'''`],
  });

  const viaDarwinSu = buildRootCommand('_postgres', '/pg/initdb', ['-D', '/tmp/d'], {
    runuserBin: null,
    suBin: '/usr/bin/su',
    platform: 'darwin',
  });
  assert.deepEqual(viaDarwinSu, {
    command: '/usr/bin/su',
    args: ['_postgres', '-c', `'/pg/initdb' '-D' '/tmp/d'`],
  });

  assert.throws(
    () => buildRootCommand('postgres', '/pg/initdb', [], { runuserBin: null, suBin: null }),
    /neither runuser nor su/,
  );
});

test('a machine with PostgreSQL binaries that fails to start the cluster fails loudly instead of skipping', t => {
  const stubDir = mkdtempSync('/tmp/trantor-pg-failstub-');
  chmodSync(stubDir, 0o755);
  t.after(() => rmSync(stubDir, { recursive: true, force: true }));

  writeStub(stubDir, 'postgres', '#!/bin/sh\necho "postgres (PostgreSQL) 17.0"\n');
  writeStub(stubDir, 'pg_ctl', '#!/bin/sh\necho "pg_ctl (PostgreSQL) 17.0"\n');
  writeStub(stubDir, 'initdb', [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "initdb (PostgreSQL) 17.0"; exit 0; fi',
    'echo "simulated initdb startup failure" >&2',
    'exit 1',
    '',
  ].join('\n'));

  const childEnv = { ...process.env, PATH: `${stubDir}:${process.env.PATH || ''}` };
  delete childEnv.DISPATCHER_TEST_DATABASE_URL;
  delete childEnv.RELAY_TEST_PG_URL;

  const script = `
    import { pgTest, postgresConnection } from ${JSON.stringify(FIXTURE_URL)};
    pgTest('must fail when cluster cannot start', async () => {
      await postgresConnection();
    });
  `;
  const run = spawnSync(process.execPath, ['--test-reporter=tap', '--input-type=module', '-e', script], {
    env: childEnv,
    encoding: 'utf8',
  });
  const output = `${run.stdout || ''}\n${run.stderr || ''}`;
  assert.notEqual(run.status, 0, `expected non-zero exit when cluster fails to start:\n${output}`);
  assert.match(output, /# fail 1/);
  assert.match(output, /# skipped 0/);
  assert.match(output, /simulated initdb startup failure/);
});

pgTest('fixture ignores ambient database URLs and cleans up cluster and socket dirs on exit', () => {
  const childEnv = {
    ...process.env,
    DATABASE_URL: 'postgresql://bad:bad@127.0.0.1:1/bad',
    RELAY_DATABASE_URL: 'postgresql://bad:bad@127.0.0.1:1/bad',
    POSTGRES_URL: 'postgresql://bad:bad@127.0.0.1:1/bad',
    PGHOST: '/nonexistent-pg-host',
    PGPORT: '1',
    PGDATA: '/nonexistent-pg-data',
  };
  delete childEnv.DISPATCHER_TEST_DATABASE_URL;
  delete childEnv.RELAY_TEST_PG_URL;

  const script = `
    import pg from 'pg';
    import { pgTest, postgresConnection } from ${JSON.stringify(FIXTURE_URL)};
    pgTest('starts throwaway cluster and reports paths', async t => {
      const connection = await postgresConnection();
      const client = new pg.Client(connection);
      t.after(() => client.end());
      await client.connect();
      const dataDir = (await client.query('SHOW data_directory')).rows[0].data_directory;
      const socketDir = (await client.query('SHOW unix_socket_directories')).rows[0].unix_socket_directories;
      console.log('PG_FIXTURE_PATHS=' + JSON.stringify({ dataDir, socketDir }));
    });
  `;
  const run = spawnSync(process.execPath, ['--test-reporter=tap', '--input-type=module', '-e', script], {
    env: childEnv,
    encoding: 'utf8',
  });
  const output = `${run.stdout || ''}\n${run.stderr || ''}`;
  assert.equal(run.status, 0, `expected throwaway cluster child to pass:\n${output}`);
  assert.match(output, /# pass 1/);
  assert.match(output, /# skipped 0/);
  const match = output.match(/PG_FIXTURE_PATHS=(\{.*\})/);
  assert.ok(match, `missing PG_FIXTURE_PATHS marker in output:\n${output}`);
  const { dataDir, socketDir } = JSON.parse(match[1]);
  assert.match(socketDir, /^\/tmp\/trantor-pg-/);
  assert.equal(existsSync(dirname(dataDir)), false, `cluster dir should be removed after exit: ${dirname(dataDir)}`);
  assert.equal(existsSync(socketDir), false, `socket dir should be removed after exit: ${socketDir}`);
});

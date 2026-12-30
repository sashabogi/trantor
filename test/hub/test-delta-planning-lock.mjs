import '../isolate-bus.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import pg from 'pg';
import { PgStore } from '../../lib/store-pg.mjs';
import { pgTest, postgresConnection } from '../dispatcher/pg-fixture.mjs';

const moduleUrl = process.env.TRANTOR_DELTA_BASELINE || new URL('../../lib/store-pg.mjs', import.meta.url).href;
const { PgStore: MeasuredStore } = await import(moduleUrl);
const childCode = `
import pg from 'pg';
import { PgStore } from ${JSON.stringify(new URL('../../lib/store-pg.mjs', import.meta.url).href)};
process.on('message', async ({ config, org, point }) => {
  const pool = new pg.Pool(config);
  const store = new PgStore({ pool });
  const prev = await store.loadSnapshot(org);
  const next = { ...prev, taskSeq: 2, tasks: prev.tasks.map(t => ({ ...t, title: 'after' })), projectMeta: { fixture: { marker: 'after' } } };
  const stop = async () => { process.send({ point }); await new Promise(() => {}); };
  const wrapped = { connect: async () => {
    const c = await pool.connect();
    return { release: () => c.release(), query: async (sql, values) => {
      if (point === 'beforeCommit' && sql === 'COMMIT') await stop();
      const result = await c.query(sql, values);
      if ((point === 'meta' && sql.includes('INSERT INTO kv') && values[1] === 'meta') ||
          (point === 'kv' && sql.includes('INSERT INTO kv') && values[1] !== 'meta') ||
          (point === 'lock' && sql.includes('pg_advisory_xact_lock')) ||
          (point === 'task' && sql.includes('INSERT INTO tasks')) ||
          (point === 'notify' && sql.includes('pg_notify')) ||
          (point === 'afterCommit' && sql === 'COMMIT')) await stop();
      return result;
    } };
  } };
  try { await new PgStore({ pool: wrapped }).saveDelta(org, prev, next); }
  catch (error) { process.send({ error: error.message }); }
});`;

pgTest('KV staging does not hold planning lock; kills publish all or none', async t => {
  assert.ok(!process.env.DISPATCHER_TEST_DATABASE_URL && !process.env.RELAY_TEST_PG_URL);
  const config = await postgresConnection();
  const pool = new pg.Pool(config);
  t.after(() => pool.end());
  const store = new PgStore({ pool });
  await store.init();
  const org = 'fixture';
  let prev = await store.loadSnapshot(org);
  const bytes = Buffer.alloc(1200000);
  let seed = 18903;
  for (let i = 0; i < bytes.length; i++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    bytes[i] = seed & 255;
  }
  const board = bytes.toString('hex');
  let lockedAt, heldMs = 0, kvLockEpisodes = 0, kvWriteMs = 0;
  const probe = await pool.connect();
  const wrapped = { connect: async () => {
    const c = await pool.connect();
    return { release: () => c.release(), query: async (sql, values) => {
      const start = performance.now();
      const result = await c.query(sql, values);
      if (sql.includes('pg_advisory_xact_lock')) lockedAt = performance.now();
      if (sql.includes('INSERT INTO kv')) {
        kvWriteMs += performance.now() - start;
        const { rows } = await probe.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held', [`dispatcher:${org}`]);
        if (rows[0].held) await probe.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [`dispatcher:${org}`]);
        else kvLockEpisodes++;
      }
      if (sql === 'COMMIT' && lockedAt) { heldMs = Math.max(heldMs, performance.now() - lockedAt); lockedAt = undefined; }
      return result;
    } };
  } };
  try {
    const start = performance.now();
    for (let i = 0; i < 5; i++) {
      const next = { ...prev, tasks: [{ id: 1, project: 'fixture', title: `version ${i}`, status: 'todo', ts: 1 }],
        projectMeta: { fixture: { board, iteration: i } } };
      await new MeasuredStore({ pool: wrapped }).saveDelta(org, prev, next);
      prev = next;
    }
    console.log(JSON.stringify({ writes: 5, kvBytes: board.length, elapsedMs: performance.now() - start, heldMs, kvLockEpisodes, kvWriteMs }));
    if (!process.env.TRANTOR_DELTA_BASELINE) assert.equal(kvLockEpisodes, 0);
  } finally { probe.release(); }

  // A KV-only heartbeat can finish while a planner owns the advisory lock.
  const planner = await pool.connect();
  try {
    await planner.query('BEGIN');
    await planner.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`dispatcher:${org}`]);
    const before = await store.loadSnapshot(org);
    await store.saveDelta(org, before, { ...before, projectMeta: { fixture: { marker: 'heartbeat' } } });
  } finally { await planner.query('ROLLBACK'); planner.release(); }

  for (const point of ['meta', 'kv', 'lock', 'task', 'notify', 'beforeCommit', 'afterCommit']) {
    const before = await store.loadSnapshot(org);
    const seed = { ...before, taskSeq: 1, tasks: [{ id: 1, project: 'fixture', title: 'before', status: 'todo', ts: 1 }], projectMeta: { fixture: { marker: 'before' } } };
    await store.saveDelta(org, before, seed);
    const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const exited = once(child, 'exit');
    let errors = '';
    child.stderr.on('data', data => { errors += data; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    try {
      const reached = Promise.race([once(child, 'message'), exited.then(() => { throw new Error(`child exited: ${errors}`); })]);
      child.send({ config, org, point });
      const [message] = await reached;
      assert.deepEqual(message, { point });
      child.kill('SIGKILL');
      await exited;
      const loaded = await store.loadSnapshot(org);
      const expected = point === 'afterCommit' ? 'after' : 'before';
      assert.equal(loaded.tasks[0].title, expected, point);
      assert.equal(loaded.projectMeta.fixture.marker, expected, point);
      assert.equal(loaded.taskSeq, point === 'afterCommit' ? 2 : 1, point);
    } finally { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } }
  }
});

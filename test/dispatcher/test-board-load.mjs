import '../isolate-bus.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { setTimeout as pause } from 'node:timers/promises';
import { createHubDiagnostics } from '../../lib/hub-diagnostics.mjs';
import { PgStore } from '../../lib/store-pg.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { createDispatcherOperations, PACING_PREVIOUS_SQL } from '../../lib/dispatcher/operations.mjs';
import { createPolicy, DEFAULT_POLICY } from '../../lib/dispatcher/policy.mjs';
import { projectBoardCards, BOARD_TASKS_SQL } from '../../lib/dispatcher/board-bridge.mjs';
import { pgTest, postgresConnection } from './pg-fixture.mjs';

pgTest('toasted board: parity, pre-lock reads, query plans and steady contention', async t => {
  assert.ok(!process.env.DISPATCHER_TEST_DATABASE_URL && !process.env.RELAY_TEST_PG_URL, 'private fixture only');
  const connection = await postgresConnection();
  const pool = new pg.Pool(connection);
  t.after(() => pool.end());
  const store = new PgStore({ pool });
  await store.init();
  await store.upsertIdentity('local', { pubkey: 'owner', kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  await migrateDispatcher({ store });
  const diagnostics = createHubDiagnostics({ log: () => {} });
  const service = createDispatcherOperations({ durableStore: store, orgId: 'local', diagnostics });
  const { hash: _hash, ...raw } = DEFAULT_POLICY;
  const projects = Array.from({ length: 30 }, (_, i) => `p${i}`);
  const policy = createPolicy({ ...raw, version: 'load', modeByProject: Object.fromEntries(projects.map(p => [p, 'shadow'])) });
  const owner = { pubkey: 'owner' };
  await service.activatePolicy('local', { expectedVersion: null, policy, reason: 'synthetic load', approvalId: 'load' }, owner);
  await service.registerBridgeGrant('local', { grantId: 'board', scope: 'org', revoked: false, kinds: ['card'], sources: ['board'] }, owner);
  for (let i = 0; i < 1806; i++) {
    await store.upsertTask('local', { id: i + 1, project: i < 600 ? 'p0' : projects[1 + i % 29],
      title: `Synthetic ${i}`, status: i % 3 ? 'done' : 'todo', difficulty: 'easy', created: 1, updated: 1,
      deps: i < 600 && i % 3 === 0 && i > 0 ? [i] : [], history: [{ to: 'done', ts: 1 }], drill: 'Inspect result',
      log: Array.from({ length: 40 }, () => ({ by: 'fixture', ts: 1, text: randomBytes(768).toString('base64') })) });
  }
  await pool.query('ANALYZE tasks');
  const report = { baseline: [], ticks: [], locked: [], plans: {} };
  const storage = (await pool.query("SELECT pg_total_relation_size('tasks')::int bytes, avg(pg_column_size(extra))::int extra FROM tasks")).rows[0];
  assert.ok(storage.bytes > 70_000_000, JSON.stringify(storage));
  report.storage = storage;
  const dump = async () => JSON.stringify((await pool.query('SELECT * FROM dispatcher_cards ORDER BY project,card')).rows);
  if (process.env.TRANTOR_BOARD_BASELINE) {
    const legacy = (await import(process.env.TRANTOR_BOARD_BASELINE)).projectBoardCards;
    // Identical data and projection bytes, including revision, with the actual base implementation.
    await legacy(pool, 'local', policy);
    const before = await dump();
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      try { await service.store.locked('local', c => legacy(c, 'local', policy));
        report.baseline.push({ ms: performance.now() - started, ok: true }); }
      catch (error) { report.baseline.push({ ms: performance.now() - started, code: error.code }); }
    }
    assert.equal(await projectBoardCards(pool, 'local', policy), 0);
    assert.equal(await dump(), before, 'every projected row is byte-identical to the base');
  }
  await projectBoardCards(pool, 'local', policy);
  // Index plans at realistic log size, without disabling sequential scans.
  await pool.query(`INSERT INTO dispatcher_audit SELECT 'local','fixture-'||i,i,
    jsonb_build_object('action',CASE WHEN i%100=0 THEN 'pacing-sample' ELSE 'unrelated' END,'accountId','fixture-account')
    FROM generate_series(1,40000) i`);
  await pool.query('ANALYZE dispatcher_audit');
  await pool.query('ANALYZE dispatcher_cards');
  await pool.query('ANALYZE dispatcher_board_revisions');
  const explain = async (name, sql, args) => {
    report.plans[name] = (await pool.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + sql, args)).rows[0]['QUERY PLAN'];
  };
  await explain('todoTasks', BOARD_TASKS_SQL, ['local', ['p1']]);
  await explain('card', 'SELECT * FROM dispatcher_cards WHERE org_id=$1 AND project=$2 AND card=$3', ['local','p0',1]);
  await explain('revision', 'SELECT * FROM dispatcher_board_revisions WHERE org_id=$1 AND project=$2 AND card=$3', ['local','p0',1]);
  await explain('audit', PACING_PREVIOUS_SQL, ['local','fixture-account']);
  for (const name of ['todoTasks','card','revision','audit']) assert.match(JSON.stringify(report.plans[name]), /Index/, name);
  let taskReads = 0;
  const originalQuery = pool.query.bind(pool);
  pool.query = (...args) => { if (args[0] === BOARD_TASKS_SQL) taskReads++; return originalQuery(...args); };
  const originalLocked = service.store.locked;
  service.store.locked = (org, operation) => originalLocked(org, async client => {
    const start = performance.now();
    try { return await operation(client); }
    finally { report.locked.push(performance.now() - start); }
  });
  await service.tick();
  const readsAfterWarmup = taskReads;
  const steadyMs = Number(process.env.TRANTOR_BOARD_STEADY_MS || 1000);
  const start = performance.now();
  let admissions = 0;
  const writesPerSecond = Number(process.env.TRANTOR_BOARD_WRITES_PER_SECOND || 0);
  let writing = writesPerSecond > 0;
  let writerError = null;
  let writes = 0, noteWrites = 0, readyTick = null;
  const writer = (async () => {
    while (writing) {
      const nextWrite = start + writes * 1000 / writesPerSecond;
      await pause(Math.max(0, nextWrite - performance.now()));
      if (!writing) break;
      if (writes % 2 === 0) {
        await pool.query(`UPDATE tasks SET updated=updated+1,
          extra=jsonb_set(extra,'{log,0,text}',to_jsonb($1::text)) WHERE org_id='local' AND id=1`, [`note-${writes}`]);
        noteWrites++;
      } else {
        await pool.query(`UPDATE tasks SET extra=jsonb_set(extra,'{drill}',to_jsonb($1::text))
          WHERE org_id='local' AND id=1`, [`Inspect result ${writes}`]);
      }
      writes++;
    }
  })().catch(error => { writerError = error; writing = false; });
  try {
    if (writesPerSecond) await store.upsertTask('local', { id: 1807, project: 'p0', title: 'New ready card',
      status: 'todo', difficulty: 'easy', created: 1, updated: 1, deps: [], history: [], drill: 'Inspect new card' });
    do {
      const tickStart = performance.now();
      await Promise.all([service.tick(), ...Array.from({ length: 4 }, () => service.store.locked('local', async client => {
        await client.query('SELECT 1'); admissions++;
      }))]);
      report.ticks.push(performance.now() - tickStart);
      if (writesPerSecond && !readyTick) {
        const ready = await pool.query("SELECT 1 FROM dispatcher_cards WHERE org_id='local' AND card=1807");
        if (ready.rows.length) readyTick = report.ticks.length;
        assert.ok(readyTick || report.ticks.length < 3, 'ready card must appear within three ticks with the writer active');
      }
      if (writerError) throw writerError;
      await pause(100);
    } while (performance.now() - start < steadyMs);
  } finally { writing = false; await writer; }
  if (writerError) throw writerError;
  if (!writesPerSecond) assert.equal(taskReads, readsAfterWarmup, 'unchanged ticks do not read or allocate task projections');
  else {
    assert.ok(writes >= Math.floor(steadyMs / 1000 * writesPerSecond), `writer completed ${writes} writes`);
    assert.ok(Math.abs(noteWrites - writes / 2) <= 1);
  }
  report.writes = writes;
  report.noteWrites = noteWrites;
  report.readyTick = readyTick;
  report.discardedTicks = diagnostics.counters()['dispatcher.board.discarded'] || 0;
  report.lockedFallbacks = diagnostics.counters()['dispatcher.board.lockedFallback'] || 0;
  assert.ok(Math.max(...report.locked) < 100, `locked max ${Math.max(...report.locked)}ms`);
  report.elapsedMs = performance.now() - start;
  report.admissions = admissions;
  report.taskReads = taskReads;
  report.maxLockedMs = Math.max(...report.locked);
  report.maxTickMs = Math.max(...report.ticks);
  report.tickCount = report.ticks.length;
  delete report.locked; delete report.ticks;
  console.log(JSON.stringify(report));
});

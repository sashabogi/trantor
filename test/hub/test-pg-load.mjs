import '../isolate-bus.mjs';
import assert from 'node:assert/strict';
import pg from 'pg';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { startTestHub } from '../lib/test-hub.mjs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { PgStore } from '../../lib/store-pg.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { createDispatcherOperations } from '../../lib/dispatcher/operations.mjs';
import { createPolicy, DEFAULT_POLICY } from '../../lib/dispatcher/policy.mjs';
import { projectBoardCards } from '../../lib/dispatcher/board-bridge.mjs';
import { pgTest, postgresConnection } from '../dispatcher/pg-fixture.mjs';

pgTest('private Postgres board projection and kv load', async t => {
  assert.ok(!process.env.DISPATCHER_TEST_DATABASE_URL && !process.env.RELAY_TEST_PG_URL, 'private fixture only');
  const connection = await postgresConnection();
  const pool = new pg.Pool(connection);
  const writes = [];
  pool.on('connect', client => {
    const query = client.query.bind(client);
    client.query = (...args) => {
      if (/INSERT INTO kv/.test(args[0])) writes.push({ key: args[1][1], bytes: Buffer.byteLength(JSON.stringify(args[1])) });
      return query(...args);
    };
  });
  t.after(() => pool.end());
  const phases = {};
  const diagnostics = { recordStep() {}, recordDuration(name, ms) { phases[name] = Math.max(phases[name] || 0, ms); } };
  const store = new PgStore({ pool, diagnostics });
  await store.init();
  await store.upsertIdentity('local', { pubkey: 'owner', kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  await migrateDispatcher({ store });
  const service = createDispatcherOperations({ durableStore: store, orgId: 'local', diagnostics });
  const { hash: _hash, ...raw } = DEFAULT_POLICY;
  const modeByProject = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`p${i}`, 'shadow']));
  const policy = createPolicy({ ...raw, version: 'load', modeByProject });
  await service.activatePolicy('local', { expectedVersion: null, policy, reason: 'synthetic load', approvalId: 'load' }, { pubkey: 'owner' });
  await service.registerBridgeGrant('local', { grantId: 'board', scope: 'org', revoked: false, kinds: ['card'], sources: ['board'] }, { pubkey: 'owner' });
  const tasks = Array.from({ length: 1806 }, (_, i) => ({ id: i + 1, project: i < 600 ? 'p0' : `p${1 + i % 29}`,
    title: `Synthetic task ${i}`, status: i % 3 ? 'done' : 'todo', difficulty: 'easy', created: 1, updated: 1,
    deps: [], history: [{ to: 'done', ts: 1 }], drill: 'Inspect synthetic result',
    log: Array.from({ length: 40 }, (_, n) => ({ by: 'fixture', ts: n + 1, text: `note ${i}/${n} ` + 'Synthetic progress. '.repeat(40) })) }));
  for (const task of tasks) await store.upsertTask('local', task);
  const client = await pool.connect();
  try {
    await projectBoardCards(client, 'local', policy);
    assert.equal(Number((await client.query('SELECT count(*) AS n FROM dispatcher_cards')).rows[0].n), 602);
    const legacy = { query: (sql, values) => client.query(/FROM tasks WHERE/.test(sql)
      ? 'SELECT * FROM tasks WHERE org_id=$1 AND project=ANY($2::text[])' : sql, values) };
    assert.equal(await projectBoardCards(legacy, 'local', policy), 0, 'wide and narrow reads project identical cards');
  }
  finally { client.release(); }
  const report = { board: [], ticks: [], kv: [] };
  const lag = monitorEventLoopDelay({ resolution: 5 }); lag.enable();
  for (let i = 0; i < 3; i++) {
    const client = await pool.connect();
    const start = performance.now();
    let bytes = 0;
    try {
      const changed = await projectBoardCards({ query: async (...args) => {
        const result = await client.query(...args);
        if (/FROM tasks WHERE/.test(args[0])) bytes += Buffer.byteLength(JSON.stringify(result.rows));
        return result;
      } }, 'local', policy);
      assert.equal(changed, 0, 'unchanged cards do not write revisions');
    } finally { client.release(); }
    report.board.push({ ms: Math.round(performance.now() - start), bytes });
    const tickStart = performance.now();
    try { await service.tick(); report.ticks.push({ ms: Math.round(performance.now() - tickStart), ok: true }); }
    catch (e) { report.ticks.push({ ms: Math.round(performance.now() - tickStart), code: e.code }); }
  }
  const state = await store.loadSnapshot('local');
  state.projectMeta = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`p${i}`, { notes: 'Metadata. '.repeat(4600) }]));
  await store.saveDelta('local', {}, state);
  for (let i = 0; i < 3; i++) {
    const next = { ...state, seq: i + 1 };
    writes.length = 0;
    const start = performance.now();
    const pending = store.saveDelta('local', state, next);
    const syncMs = performance.now() - start;
    await pending;
    report.kv.push({ ms: Math.round(performance.now() - start), syncMs: Math.round(syncMs), writes: [...writes] });
    assert.deepEqual(writes.map(row => row.key), ["seq"]);
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  report.phases = phases;
  report.maxLag = lag.max / 1e6; lag.disable();
  report.taskStorageBytes = Number((await pool.query("SELECT pg_total_relation_size('tasks') AS bytes")).rows[0].bytes);
  if (!process.env.TRANTOR_TEST_PG_BASELINE) {
    assert.ok(report.board.every(row => row.bytes < 500000), 'board projection excludes notes');
    assert.ok(report.ticks.every(row => row.ok), 'steady projection stays within the admission budget');
  }
  const scratch = resolve(import.meta.dirname, '../../.agent-bus-out');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(scratch + '/pg-routes-');
  const url = `postgres://trantor@localhost:${connection.port}/postgres?host=${encodeURIComponent(connection.host)}`;
  const hub = await startTestHub({ dir, env: { RELAY_STORE: 'pg', RELAY_DATABASE_URL: url, RELAY_AUTH: 'warn',
    RELAY_ORG_ID: 'local', AGENT_BUS_DIR: dir + '/.agent-bus' } });
  try {
    report.one = []; report.full = []; report.send = []; report.health = [];
    const request = async (path, body) => {
      const started = performance.now();
      const response = await fetch(hub.base + path, body ? { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
      await response.text();
      assert.equal(response.status, 200);
      return Math.round(performance.now() - started);
    };
    for (let i = 0; i < 30; i++) {
      report.one.push(await request('/tasks?project=p0&fields=slim&card=7'));
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    for (let i = 0; i < 3; i++) {
      report.full.push(await request('/tasks?project=p0'));
      report.send.push(await request('/send', { project: 'p0', from: 'lead:p0', to: 'seat:p0', text: 'Synthetic receipt', kind: 'receipt' }));
      report.health.push(await request('/machines/health', { machine: 'fixture', cpuPct: 10, memUsed: 1, memTotal: 10 }));
    }
  } finally { await hub.stop(); rmSync(dir, { recursive: true, force: true }); }
  console.log(JSON.stringify(report));
});

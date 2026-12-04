import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PgStore } from '../../lib/store-pg.mjs';

function transactionPool({ rollbackError = null, commitError = null } = {}) {
  const calls = [];
  const releases = [];
  let connections = 0;
  const pool = { async connect() {
    const id = ++connections;
    return { async query(sql) {
      calls.push([id, sql]);
      if (sql === 'ROLLBACK' && rollbackError) throw rollbackError;
      if (sql === 'COMMIT' && commitError) throw commitError;
    }, release(error) { releases.push([id, error]); } };
  } };
  return { store: new PgStore({ pool }), calls, releases };
}

test('PgStore transaction commits each allowed isolation and returns the callback value', async () => {
  for (const isolation of ['serializable', 'repeatable read', 'read committed']) {
    const f = transactionPool();
    assert.equal(await f.store.transaction(async client => { await client.query('WORK'); return 42; }, { isolation }), 42);
    assert.deepEqual(f.calls, [[1, `BEGIN ISOLATION LEVEL ${isolation.toUpperCase()}`], [1, 'WORK'], [1, 'COMMIT']]);
    assert.deepEqual(f.releases, [[1, undefined]]);
  }
  const f = transactionPool();
  await assert.rejects(f.store.transaction(() => {}, { isolation: 'serializable; DROP TABLE tasks' }), RangeError);
  assert.deepEqual(f.calls, []);
});

test('transaction rolls back callback and commit errors without replacing the original failure', async () => {
  const original = new Error('callback failed');
  const rollbackError = new Error('connection lost');
  const f = transactionPool({ rollbackError });
  await assert.rejects(f.store.transaction(() => { throw original; }), error => error === original);
  assert.deepEqual(f.calls, [[1, 'BEGIN ISOLATION LEVEL SERIALIZABLE'], [1, 'ROLLBACK']]);
  assert.deepEqual(f.releases, [[1, rollbackError]]);
  const g = transactionPool({ commitError: original });
  await assert.rejects(g.store.transaction(() => 1), error => error === original);
  assert.equal(g.calls.at(-1)[1], 'ROLLBACK');
  assert.equal(g.releases.length, 1);
});

test('serialization and deadlock retry the whole callback on fresh clients, at most three attempts', async () => {
  for (const code of ['40001', '40P01']) {
    const f = transactionPool();
    let attempts = 0;
    const failure = Object.assign(new Error(code), { code });
    assert.equal(await f.store.transaction(() => { if (++attempts < 3) throw failure; return 'ok'; }), 'ok');
    assert.equal(attempts, 3);
    assert.equal(f.releases.length, 3);
    const g = transactionPool();
    await assert.rejects(g.store.transaction(() => { throw failure; }), error => error === failure);
    assert.equal(g.releases.length, 3);
    assert.equal(g.calls.filter(([, sql]) => sql === 'COMMIT').length, 0);
  }
});

test('dispatcher store uses the bound PgStore transaction hook', async () => {
  const f = transactionPool();
  assert.equal(await f.store.createDispatcherStore().locked('org', () => 7), 7);
  assert.equal(f.calls[0][1], 'BEGIN ISOLATION LEVEL SERIALIZABLE');
  assert.equal(f.calls.at(-1)[1], 'COMMIT');
});

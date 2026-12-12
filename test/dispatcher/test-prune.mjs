import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { PgStore } from '../../lib/store-pg.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { createDispatcherOperations, requireRole } from '../../lib/dispatcher/operations.mjs';
import { draftPolicyFromStore } from '../../lib/dispatcher/policy-draft.mjs';
import { calibrateQuotaRates } from '../../lib/dispatcher/quota-calibration.mjs';
import { createPolicy, DEFAULT_POLICY } from '../../lib/dispatcher/policy.mjs';
import { canonicalHash } from '../../lib/dispatcher/snapshot.mjs';
import {
  PROTECTED_AUDIT_ACTIONS,
  createDispatcherPruner,
  pruneDispatcherTables,
  resolvePruneMode,
  seatPruneRevisions,
} from '../../lib/dispatcher/prune.mjs';
import { pgTest, postgresConnection } from './pg-fixture.mjs';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const SHA = 'a'.repeat(40);
const owner = { pubkey: 'owner' };

async function setupDb(t, clock = () => NOW) {
  const connection = await postgresConnection();
  const schema = `prune_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool(connection);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ ...connection, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const durableStore = new PgStore({ pool });
  await durableStore.init();
  await durableStore.upsertIdentity('local', { pubkey: 'owner', kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  await durableStore.createOrg({ id: 'other-org', name: 'Other', ownerPubkey: 'other-owner' });
  await durableStore.upsertIdentity('other-org', { pubkey: 'other-owner', kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  await migrateDispatcher({ store: durableStore });
  const service = createDispatcherOperations({ durableStore, orgId: 'local', clock });
  const { hash: _h, ...raw } = DEFAULT_POLICY;
  const policy = createPolicy({ ...raw, version: 'prune-v1', modeByProject: { 'p-active': 'shadow', 'p-off': 'off' } });
  await service.activatePolicy('local', { expectedVersion: null, policy, reason: 'prune fixture', approvalId: 'shadow' }, owner);
  return { pool, durableStore, service, policy };
}

test('resolvePruneMode defaults to dryrun, respects env over config, and fails safe on invalid values', () => {
  const warnings = [];
  const log = line => warnings.push(line);
  assert.equal(resolvePruneMode({ env: {}, config: {}, log }), 'dryrun');
  assert.equal(resolvePruneMode({ env: {}, config: { dispatcherPrune: 'on' }, log }), 'on');
  assert.equal(resolvePruneMode({ env: {}, config: { dispatcherPrune: 'OFF' }, log }), 'off');
  assert.equal(resolvePruneMode({ env: { RELAY_DISPATCHER_PRUNE: 'off' }, config: { dispatcherPrune: 'on' }, log }), 'off');
  assert.equal(resolvePruneMode({ env: { RELAY_DISPATCHER_PRUNE: '  On  ' }, config: { dispatcherPrune: 'off' }, log }), 'on');
  assert.equal(resolvePruneMode({ env: { RELAY_DISPATCHER_PRUNE: 'delete-all' }, config: {}, log }), 'dryrun');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /defaulting to dryrun/);
});

test('seatPruneRevisions preserves newest-1, pre-cutoff anchor, earliest in-window anchor, and accountId transitions idempotently', () => {
  const cutoff = NOW - 14 * DAY;
  assert.deepEqual(seatPruneRevisions([{ revision: '1', observedAtMs: NOW - 100 * DAY, lastBeatMs: NOW - 100 * DAY, accountId: 'a1' }], cutoff, 200), []);

  const allOld = Array.from({ length: 5 }, (_, i) => ({
    revision: String(i + 1), observedAtMs: cutoff - (5 - i) * DAY, lastBeatMs: cutoff - (5 - i) * DAY, accountId: 'a1',
  }));
  assert.deepEqual(seatPruneRevisions(allOld, cutoff, 200), ['1', '2', '3', '4']);

  const mixed = [
    { revision: '1', observedAtMs: cutoff - 6 * DAY, lastBeatMs: cutoff - 6 * DAY, accountId: 'a1' },
    { revision: '2', observedAtMs: cutoff - 2 * DAY, lastBeatMs: cutoff - 2 * DAY, accountId: 'a1' },
    { revision: '3', observedAtMs: cutoff + 1 * DAY, lastBeatMs: cutoff + 1 * DAY, accountId: 'a2' },
    ...Array.from({ length: 10 }, (_, i) => ({
      revision: String(i + 4), observedAtMs: cutoff + (2 + i) * DAY, lastBeatMs: cutoff + (2 + i) * DAY, accountId: 'a2',
    })),
  ];
  const drop = seatPruneRevisions(mixed, cutoff, 5);
  assert.deepEqual(drop, ['1', '4', '5', '6', '7', '8']);
  const kept = mixed.filter(r => !drop.includes(r.revision));
  assert.deepEqual(kept.map(r => r.revision), ['2', '3', '9', '10', '11', '12', '13']);
  assert.deepEqual(seatPruneRevisions(kept, cutoff, 5), []);

  const allInWindow = Array.from({ length: 8 }, (_, i) => ({
    revision: String(i + 1), observedAtMs: cutoff + (i + 1) * DAY, lastBeatMs: cutoff + (i + 1) * DAY, accountId: 'a1',
  }));
  const dropIn = seatPruneRevisions(allInWindow, cutoff, 4);
  assert.deepEqual(dropIn, ['2', '3', '4']);
  const keptIn = allInWindow.filter(r => !dropIn.includes(r.revision));
  assert.deepEqual(keptIn.map(r => r.revision), ['1', '5', '6', '7', '8']);
  assert.deepEqual(seatPruneRevisions(keptIn, cutoff, 4), []);
});

pgTest('audit_sequence seeds from MAX in migration and stays strictly monotonic across prunes', async t => {
  const f = await setupDb(t);
  await f.pool.query(`INSERT INTO dispatcher_audit(org_id,id,at_ms,row) VALUES
    ('local','legacy-seq-1',$1::bigint,jsonb_build_object('action','rollout-drill','id','legacy-seq-1','atMs',$1::bigint,'sequence',42,'drill','D1','result','pass','testedSha',$2::text,'evidenceRef','ref','reason','seed')),
    ('local','legacy-seq-2',$1::bigint,jsonb_build_object('action','rollout-drill','id','legacy-seq-2','atMs',$1::bigint,'sequence',500,'drill','D2','result','pass','testedSha',$2::text,'evidenceRef','ref','reason','seed'))`,
  [NOW - 10 * DAY, SHA]);
  await f.pool.query("UPDATE dispatcher_locks SET audit_sequence=0 WHERE org_id='local'");
  await migrateDispatcher({ store: f.durableStore });
  await migrateDispatcher({ store: f.durableStore });
  const seeded = (await f.pool.query("SELECT audit_sequence FROM dispatcher_locks WHERE org_id='local'")).rows[0];
  assert.equal(Number(seeded.audit_sequence), 500);

  const first = await f.service.recordDrill('local', { drill: 'D15', result: 'fail', testedSha: SHA, evidenceRef: 'ev-1', reason: 'before prune' }, owner);
  assert.equal(first.sequence, 501);

  await f.pool.query(`INSERT INTO dispatcher_audit(org_id,id,at_ms,row)
    SELECT 'local','old-ev-'||n,$1::bigint,jsonb_build_object('action','evidence-registered','atMs',$1::bigint,'n',n)
    FROM generate_series(1, 200) n`, [NOW - 20 * DAY]);
  const pruned = await pruneDispatcherTables({ store: f.service.store, orgId: 'local', mode: 'on', clock: () => NOW, batchSize: 50, yieldMs: 0, log: () => {} });
  assert.equal(pruned.audit.byAction['evidence-registered'], 200);

  // Re-running migration after a prune never regresses audit_sequence.
  await migrateDispatcher({ store: f.durableStore });
  const second = await f.service.recordDrill('local', { drill: 'D15', result: 'pass', testedSha: SHA, evidenceRef: 'ev-2', reason: 'after prune' }, owner);
  assert.equal(second.sequence, 502);
  assert.ok(second.sequence > first.sequence);

  const report = await f.service.rolloutReport('local', { project: 'p-active' }, owner);
  const d15 = report.drills.filter(d => d.drill === 'D15');
  assert.deepEqual(d15.map(d => d.result), ['fail', 'pass']);
});

pgTest('draftPolicyFromStore releases store.locked before running pure draftPolicy computation', async t => {
  const f = await setupDb(t);
  const ts = NOW - 10_000;
  const acct = { id: 'acct-1', provider: 'codex', bindingRevision: '1', status: 'verified', orchestratorCount: 0, windows: [] };
  const seat = { id: 'codex-1:p-active', project: 'p-active', machine: 'host-1', accountId: 'acct-1',
    accountBindingReason: null, harness: 'crew', agent: 'codex', model: null, busy: false, lastBeatMs: ts, lastTurnMs: ts };
  const machine = { id: 'host-1', health: { value: { cores: 4, cpuPct: 10, memUsed: 100, memTotal: 1000, memPressurePct: 10,
    swapUsed: 0, swapTotal: 100, diskFree: 1000, diskTotal: 2000, seatsRunning: 1 }, observedAtMs: ts, receivedAtMs: ts,
    source: 'machine-beats', status: 'ok', reason: null, sourceRevision: '1' },
    tools: [], credentialBindings: ['acct-1'], maxSeats: 4, activeSeats: 1, adapterVersions: ['crew-v1'] };
  for (const [kind, id, row] of [['account', acct.id, acct], ['seat', seat.id, seat], ['machine', machine.id, machine]]) {
    await f.pool.query(`INSERT INTO dispatcher_evidence
      (org_id,kind,id,revision,source,source_ref,observed_at_ms,expires_at_ms,registered_by,registered_at_ms,hash,row,grant_id)
      VALUES('local',$1,$2,1,'balances','ref',$3,$4,'owner',$3,$5,$6,NULL)`,
    [kind, id, ts, NOW + 60_000, canonicalHash(row), row]);
  }
  await f.durableStore.upsertTask('local', { id: 1, project: 'p-active', title: 'work', status: 'done', difficulty: 'easy', deps: [] });
  await f.pool.query(`INSERT INTO turns(org_id,id,ts,project,agent,persona,machine,outcome,model,duration_ms,tokens,card,row)
    VALUES('local','t-1',$1,'p-active','codex','codex-1','host-1','completed','gpt-5.4',1000,100,1,$2)`,
  [ts, { id: 't-1', project: 'p-active', ts, persona: 'codex-1', agent: 'codex', card: 1, duration_ms: 1000,
    outcome: 'completed', usage: { input: 80, output: 20 } }]);

  let inLock = false;
  let usageReadsDuringLock = 0;
  let usageReadsOutsideLock = 0;
  const originalLocked = f.service.store.locked;
  f.service.store.locked = async (orgId, fn) => originalLocked(orgId, async client => {
    inLock = true;
    const wrappedClient = {
      query: async (sql, args) => {
        const res = await client.query(sql, args);
        if (sql.includes('FROM turns')) {
          res.rows = res.rows.map(r => {
            const rawUsage = r.row.usage;
            const observed = { ...r.row };
            Object.defineProperty(observed, 'usage', {
              enumerable: true,
              get() {
                if (inLock) usageReadsDuringLock++;
                else usageReadsOutsideLock++;
                return rawUsage;
              },
            });
            return { row: observed };
          });
        }
        return res;
      },
    };
    try { return await fn(wrappedClient); }
    finally { inLock = false; }
  });

  const drafted = await draftPolicyFromStore({
    service: f.service, orgId: 'local', input: { project: 'p-active' }, actor: owner, requireRole, clock: () => NOW,
  });
  assert.equal(drafted.summary.rowsRead, 1);
  assert.equal(usageReadsDuringLock, 0, 'draftPolicy must not parse turns while holding store.locked');
  assert.ok(usageReadsOutsideLock > 0, 'draftPolicy should run after store.locked releases');
});

pgTest('dispatcher_evidence retention enforces every window, cap, newest-1, seat anchor and transitions with dryrun=on parity', async t => {
  const f = await setupDb(t);

  const insertEvidenceSeries = async ({ orgId = 'local', kind, id, count, makeRow, makeObs }) => {
    const revs = [], obs = [], exps = [], hashes = [], rows = [];
    for (let i = 1; i <= count; i++) {
      const ts = makeObs(i);
      const row = makeRow(i, ts);
      revs.push(i); obs.push(ts); exps.push(ts + 60_000);
      hashes.push(i === count ? canonicalHash(row) : 'hist');
      rows.push(JSON.stringify(row));
    }
    await f.pool.query(`INSERT INTO dispatcher_evidence
      (org_id,kind,id,revision,source,source_ref,observed_at_ms,expires_at_ms,registered_by,registered_at_ms,hash,row,grant_id)
      SELECT $1,$2,$3,u.rev,'balances','ref:'||u.rev,u.obs,u.exp,$4,u.obs,u.h,u.r::jsonb,NULL
      FROM unnest($5::bigint[],$6::bigint[],$7::bigint[],$8::text[],$9::text[]) AS u(rev,obs,exp,h,r)`,
    [orgId, kind, id, orgId === 'local' ? 'owner' : 'other-owner', revs, obs, exps, hashes, rows]);
  };

  const quotaAcctRow = (id, ts) => ({
    id, provider: 'codex', bindingRevision: String(ts), status: 'verified', orchestratorCount: 0,
    windows: [{ id: 'quota:5h', accountId: id, kind: 'quota', unit: 'quotaMillionths', startsAtMs: null,
      resetsAtMs: ts + 3600_000, capacity: 1_000_000,
      remaining: { value: 900_000, observedAtMs: ts, receivedAtMs: ts, source: 'balances', status: 'ok', reason: null, sourceRevision: String(ts) },
      accountedThroughEvent: null, reserve: 0, heldLiability: 0, dailyTimeZone: null }],
  });
  const prepaidAcctRow = (id, ts) => ({
    id, provider: 'openrouter', bindingRevision: String(ts), status: 'verified', orchestratorCount: 0,
    windows: [{ id: 'prepaid:USD', accountId: id, kind: 'prepaid', unit: 'usdMicros', startsAtMs: null,
      resetsAtMs: null, capacity: null,
      remaining: { value: 10_000_000, observedAtMs: ts, receivedAtMs: ts, source: 'balances', status: 'ok', reason: null, sourceRevision: String(ts) },
      accountedThroughEvent: null, reserve: 0, heldLiability: 0, dailyTimeZone: null }],
  });

  // 1. Quota accounts: cap (2020 in 14d -> prune 20) + age (10 > 14d + 5 in 14d -> prune 10) + expired newest-1 (3 old -> prune 2, keep 1)
  await insertEvidenceSeries({ kind: 'account', id: 'acct-quota-cap', count: 2020,
    makeObs: i => NOW - (2020 - i) * 60_000, makeRow: (_i, ts) => quotaAcctRow('acct-quota-cap', ts) });
  await insertEvidenceSeries({ kind: 'account', id: 'acct-quota-age', count: 15,
    makeObs: i => i <= 10 ? NOW - (25 - i) * DAY : NOW - (16 - i) * DAY,
    makeRow: (_i, ts) => quotaAcctRow('acct-quota-age', ts) });
  await insertEvidenceSeries({ kind: 'account', id: 'acct-quota-old', count: 3,
    makeObs: i => NOW - (40 - i) * DAY, makeRow: (_i, ts) => quotaAcctRow('acct-quota-old', ts) });

  // 2. Prepaid accounts: cap (115 in 24h -> prune 15) + age (5 > 24h + 2 in 24h -> prune 5) + single 50d-old (prune 0)
  await insertEvidenceSeries({ kind: 'account', id: 'acct-prepaid-cap', count: 115,
    makeObs: i => NOW - (115 - i) * 60_000, makeRow: (_i, ts) => prepaidAcctRow('acct-prepaid-cap', ts) });
  await insertEvidenceSeries({ kind: 'account', id: 'acct-prepaid-age', count: 7,
    makeObs: i => i <= 5 ? NOW - (10 - i) * DAY : NOW - (8 - i) * 3600_000,
    makeRow: (_i, ts) => prepaidAcctRow('acct-prepaid-age', ts) });
  await insertEvidenceSeries({ kind: 'account', id: 'acct-prepaid-single', count: 1,
    makeObs: () => NOW - 50 * DAY, makeRow: (_i, ts) => prepaidAcctRow('acct-prepaid-single', ts) });

  // 3. Seats:
  // seat-a: 3 pre-cutoff (-20d,-17d,-15d anchor) on acct-quota-cap, rev 4 transitions to acct-quota-age at -12d, rev 5..214 on acct-quota-age inside 14d
  // Expect kept: rev 3 (anchor), rev 4 (transition), rev 15..214 (newest 200) -> 202 kept, 12 pruned (revs 1,2 and 5..14).
  const seatRow = (id, accountId, ts) => ({
    id, project: 'p-active', machine: 'host-1', accountId, accountBindingReason: null,
    harness: 'crew', agent: 'codex', model: null, busy: false, lastBeatMs: ts, lastTurnMs: null,
  });
  await insertEvidenceSeries({ kind: 'seat', id: 'seat-a:p-active', count: 214,
    makeObs: i => {
      if (i === 1) return NOW - 20 * DAY;
      if (i === 2) return NOW - 17 * DAY;
      if (i === 3) return NOW - 15 * DAY;
      if (i === 4) return NOW - 12 * DAY;
      return NOW - (215 - i) * 3600_000;
    },
    makeRow: (i, ts) => seatRow('seat-a:p-active', i <= 3 ? 'acct-quota-cap' : 'acct-quota-age', ts) });
  // seat-b: all 210 inside 14d -> keep rev 1 (anchor) + rev 11..210 (newest 200) -> prune 9 (revs 2..10).
  await insertEvidenceSeries({ kind: 'seat', id: 'seat-b:p-active', count: 210,
    makeObs: i => NOW - (211 - i) * 3600_000,
    makeRow: (_i, ts) => seatRow('seat-b:p-active', 'acct-quota-cap', ts) });
  // seat-old: 4 old revisions (> 14d) -> keep newest 1 -> prune 3.
  await insertEvidenceSeries({ kind: 'seat', id: 'seat-old:p-active', count: 4,
    makeObs: i => NOW - (30 - i) * DAY,
    makeRow: (_i, ts) => seatRow('seat-old:p-active', 'acct-quota-cap', ts) });

  // 4. Ephemeral kinds (machine, ledger, model): 24h / cap 100
  const machineRow = ts => ({ id: 'host-1', health: { value: null, observedAtMs: ts, receivedAtMs: ts, source: 'presence', status: 'unknown', reason: 'none', sourceRevision: String(ts) },
    tools: [], credentialBindings: [], maxSeats: 4, activeSeats: 0, adapterVersions: [] });
  await insertEvidenceSeries({ kind: 'machine', id: 'host-1', count: 120,
    makeObs: i => i <= 10 ? NOW - 3 * DAY + i * 1000 : NOW - (120 - i) * 60_000, makeRow: (_i, ts) => machineRow(ts) });
  await insertEvidenceSeries({ kind: 'ledger', id: 'led-1', count: 105,
    makeObs: i => NOW - (105 - i) * 60_000,
    makeRow: () => ({ accountId: 'acct-quota-cap', windowId: 'quota:5h', unit: 'quotaMillionths', availableBeforeReserve: null, externalHold: 0, reflection: [], evidenceId: 'ev' }) });
  await insertEvidenceSeries({ kind: 'model', id: 'model-1', count: 6,
    makeObs: i => i <= 4 ? NOW - 5 * DAY + i * 1000 : NOW - (6 - i) * 60_000,
    makeRow: (_i, ts) => ({ provider: 'codex', model: 'm1', accountId: null,
      catalog: { value: true, observedAtMs: ts, receivedAtMs: ts, source: 'disc', status: 'ok', reason: null, sourceRevision: '1' },
      entitlement: { value: true, observedAtMs: ts, receivedAtMs: ts, source: 'disc', status: 'ok', reason: null, sourceRevision: '1' },
      invocation: { value: null, observedAtMs: null, receivedAtMs: ts, source: 'disc', status: 'unknown', reason: 'none', sourceRevision: null },
      liveUse: null, capabilities: [], efforts: [], breakerId: null }) });

  // 5. Authority kind (drill): 90d / cap 50 -> 5 old (>90d) + 55 in 90d -> prune 10 (5 old + 5 over cap 50)
  await insertEvidenceSeries({ kind: 'drill', id: 'drill-1', count: 60,
    makeObs: i => i <= 5 ? NOW - (120 - i) * DAY : NOW - (60 - i) * DAY,
    makeRow: () => ({ id: 'drill-1', project: 'p-active', kind: 'command', registryHash: 'h', probeIds: [], machine: 'host-1', argv: ['true'], environment: {}, timeoutMs: 1000, evidenceRequirements: [] }) });

  // 6. Another org's old rows must NEVER be touched when pruning 'local'.
  await insertEvidenceSeries({ orgId: 'other-org', kind: 'machine', id: 'foreign-host', count: 5,
    makeObs: i => NOW - (30 - i) * DAY, makeRow: (_i, ts) => machineRow(ts) });

  const totalBefore = (await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_evidence WHERE org_id='local'")).rows[0].n;
  const foreignBefore = (await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_evidence WHERE org_id='other-org'")).rows[0].n;

  // off mode: no-op, no log
  const offLogs = [];
  const offRes = await pruneDispatcherTables({ store: f.service.store, orgId: 'local', mode: 'off', clock: () => NOW, log: l => offLogs.push(l) });
  assert.equal(offRes.evidence.total, 0);
  assert.equal(offLogs.length, 0);

  // dryrun mode: logs 1 summary line, deletes nothing, matches exact expected breakdown
  const dryLogs = [];
  const dryRes = await pruneDispatcherTables({ store: f.service.store, orgId: 'local', mode: 'dryrun', clock: () => NOW, log: l => dryLogs.push(l) });
  assert.equal(dryLogs.length, 1);
  assert.match(dryLogs[0], /dispatcher prune \(dryrun\): would delete evidence=/);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_evidence WHERE org_id='local'")).rows[0].n, totalBefore);
  assert.deepEqual(dryRes.evidence.byKind, {
    account_quota: 32,
    account_prepaid: 20,
    seat: 24,
    machine: 20,
    ledger: 5,
    model: 4,
    drill: 10,
  });
  assert.equal(dryRes.evidence.total, 115);

  // Capture calibration before prune for seat-a
  const calBefore = calibrateQuotaRates({
    accounts: [quotaAcctRow('acct-quota-cap', NOW), quotaAcctRow('acct-quota-age', NOW)],
    seatHistory: (await f.pool.query("SELECT row FROM dispatcher_evidence WHERE org_id='local' AND kind='seat' ORDER BY observed_at_ms,id,revision")).rows.map(r => r.row),
    turns: [
      { id: 't-pre', ts: NOW - 13 * DAY, project: 'p-active', persona: 'seat-a', usage: { input: 100, output: 10 } },
      { id: 't-post', ts: NOW - 11 * DAY, project: 'p-active', persona: 'seat-a', usage: { input: 100, output: 10 } },
      { id: 't-b-early', ts: NOW - 208 * 3600_000, project: 'p-active', persona: 'seat-b', usage: { input: 100, output: 10 } },
    ],
    nowMs: NOW,
  });

  // on mode in small batches (batchSize: 15): deletes EXACT same counts as dryrun and logs 1 summary line
  const onLogs = [];
  const onRes = await pruneDispatcherTables({ store: f.service.store, orgId: 'local', mode: 'on', clock: () => NOW, batchSize: 15, yieldMs: 0, log: l => onLogs.push(l) });
  assert.equal(onLogs.length, 1);
  assert.match(onLogs[0], /dispatcher prune \(on\): deleted evidence=115/);
  assert.ok(onRes.batches > 5, `expected multiple batches, got ${onRes.batches}`);
  assert.deepEqual(onRes.evidence, dryRes.evidence);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_evidence WHERE org_id='local'")).rows[0].n, totalBefore - 115);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_evidence WHERE org_id='other-org'")).rows[0].n, foreignBefore);

  // Verify newest-1 kept for expired keys
  for (const [kind, id, expectedRev] of [
    ['account', 'acct-quota-old', 3],
    ['account', 'acct-prepaid-single', 1],
    ['seat', 'seat-old:p-active', 4],
  ]) {
    const rows = (await f.pool.query("SELECT revision FROM dispatcher_evidence WHERE org_id='local' AND kind=$1 AND id=$2", [kind, id])).rows;
    assert.deepEqual(rows.map(r => Number(r.revision)), [expectedRev]);
  }

  // Verify seat-a anchor (rev 3) and transition (rev 4) survived and calibration is byte-identical
  const seatARevs = (await f.pool.query("SELECT revision FROM dispatcher_evidence WHERE org_id='local' AND kind='seat' AND id='seat-a:p-active' ORDER BY revision")).rows.map(r => Number(r.revision));
  assert.ok(seatARevs.includes(3) && seatARevs.includes(4) && !seatARevs.includes(1) && !seatARevs.includes(5));
  const calAfter = calibrateQuotaRates({
    accounts: [quotaAcctRow('acct-quota-cap', NOW), quotaAcctRow('acct-quota-age', NOW)],
    seatHistory: (await f.pool.query("SELECT row FROM dispatcher_evidence WHERE org_id='local' AND kind='seat' ORDER BY observed_at_ms,id,revision")).rows.map(r => r.row),
    turns: [
      { id: 't-pre', ts: NOW - 13 * DAY, project: 'p-active', persona: 'seat-a', usage: { input: 100, output: 10 } },
      { id: 't-post', ts: NOW - 11 * DAY, project: 'p-active', persona: 'seat-a', usage: { input: 100, output: 10 } },
      { id: 't-b-early', ts: NOW - 208 * 3600_000, project: 'p-active', persona: 'seat-b', usage: { input: 100, output: 10 } },
    ],
    nowMs: NOW,
  });
  assert.deepEqual(calAfter, calBefore);
  assert.equal(calAfter.turnsAttributed, 3);
  assert.equal(calAfter.accounts.find(a => a.accountId === 'acct-quota-cap').turnsAttributed, 2);
  assert.equal(calAfter.accounts.find(a => a.accountId === 'acct-quota-age').turnsAttributed, 1);

  // Second dryrun is idempotent (0 to delete)
  const secondDry = await pruneDispatcherTables({ store: f.service.store, orgId: 'local', mode: 'dryrun', clock: () => NOW, log: () => {} });
  assert.equal(secondDry.evidence.total, 0);
});

pgTest('dispatcher_audit retention protects governance actions and active shadow cohorts and matches dryrun=on counts', async t => {
  const f = await setupDb(t);

  // 1. All 5 protected actions aged 365 days -> NEVER pruned
  for (const action of PROTECTED_AUDIT_ACTIONS) {
    await f.pool.query(`INSERT INTO dispatcher_audit(org_id,id,at_ms,row) VALUES('local',$1,$2,$3)`,
      [`prot-${action}`, NOW - 365 * DAY, { action, id: `prot-${action}`, atMs: NOW - 365 * DAY }]);
  }

  // 2. rollout-shadow + rollout-rating:
  // active shadow project 'p-active' on active policy 'prune-v1' aged 45d -> PROTECTED
  // superseded policy 'old-v0' on 'p-active' aged 45d -> PRUNED (both tick and rating)
  // non-shadow project 'p-off' aged 45d -> PRUNED; aged 15d -> KEPT
  const shadowRows = [
    ['sh-active-old', NOW - 45 * DAY, { action: 'rollout-shadow', id: 'tick-active', project: 'p-active', policyVersion: 'prune-v1', atMs: NOW - 45 * DAY }],
    ['rt-active-old', NOW - 45 * DAY, { action: 'rollout-rating', id: 'rt-active', project: 'p-active', tickId: 'tick-active', atMs: NOW - 45 * DAY }],
    ['sh-old-ver', NOW - 45 * DAY, { action: 'rollout-shadow', id: 'tick-old-ver', project: 'p-active', policyVersion: 'old-v0', atMs: NOW - 45 * DAY }],
    ['rt-old-ver', NOW - 45 * DAY, { action: 'rollout-rating', id: 'rt-old-ver', project: 'p-active', tickId: 'tick-old-ver', atMs: NOW - 45 * DAY }],
    ['sh-off-old', NOW - 45 * DAY, { action: 'rollout-shadow', id: 'tick-off-old', project: 'p-off', policyVersion: 'prune-v1', atMs: NOW - 45 * DAY }],
    ['sh-off-recent', NOW - 15 * DAY, { action: 'rollout-shadow', id: 'tick-off-new', project: 'p-off', policyVersion: 'prune-v1', atMs: NOW - 15 * DAY }],
    ['rt-off-recent', NOW - 15 * DAY, { action: 'rollout-rating', id: 'rt-off-new', project: 'p-off', tickId: 'tick-off-new', atMs: NOW - 15 * DAY }],
  ];
  for (const [id, atMs, row] of shadowRows) {
    await f.pool.query("INSERT INTO dispatcher_audit(org_id,id,at_ms,row) VALUES('local',$1,$2,$3)", [id, atMs, row]);
  }

  // 3. evidence-registered: 20,030 inside 7d (cap prunes 30) + 15 older than 7d (age prunes 15) -> 45 total
  await f.pool.query(`INSERT INTO dispatcher_audit(org_id,id,at_ms,row)
    SELECT 'local','ev-in-'||n, $1::bigint - (20030 - n)::bigint * 1000,
      jsonb_build_object('action','evidence-registered','atMs',$1::bigint - (20030 - n)::bigint * 1000)
    FROM generate_series(1, 20030) n`, [NOW]);
  await f.pool.query(`INSERT INTO dispatcher_audit(org_id,id,at_ms,row)
    SELECT 'local','ev-old-'||n, $1::bigint - (10 * 86400000::bigint) + n * 1000,
      jsonb_build_object('action','evidence-registered','atMs',$1::bigint - (10 * 86400000::bigint) + n * 1000)
    FROM generate_series(1, 15) n`, [NOW]);

  // 4. pacing-sample: acct-1 has 510 in 7d + 5 >7d (prune 15); acct-2 has 4 all >7d (prune 3, keep newest 1) -> 18 total
  await f.pool.query(`INSERT INTO dispatcher_audit(org_id,id,at_ms,row)
    SELECT 'local','ps1-in-'||n, $1::bigint - (510 - n)::bigint * 60000,
      jsonb_build_object('action','pacing-sample','accountId','acct-1','atMs',$1::bigint - (510 - n)::bigint * 60000)
    FROM generate_series(1, 510) n`, [NOW]);
  await f.pool.query(`INSERT INTO dispatcher_audit(org_id,id,at_ms,row)
    SELECT 'local','ps1-old-'||n, $1::bigint - (10 * 86400000::bigint) + n * 1000,
      jsonb_build_object('action','pacing-sample','accountId','acct-1','atMs',$1::bigint - (10 * 86400000::bigint) + n * 1000)
    FROM generate_series(1, 5) n`, [NOW]);
  await f.pool.query(`INSERT INTO dispatcher_audit(org_id,id,at_ms,row)
    SELECT 'local','ps2-old-'||n, $1::bigint - ((15 - n)::bigint * 86400000::bigint),
      jsonb_build_object('action','pacing-sample','accountId','acct-2','atMs',$1::bigint - ((15 - n)::bigint * 86400000::bigint))
    FROM generate_series(1, 4) n`, [NOW]);

  // 5. board-projected (14d): 3 >14d pruned, 2 <=14d kept; operational actions (90d): 2 >90d pruned, 1 <=90d kept
  for (let i = 1; i <= 5; i++) {
    const atMs = i <= 3 ? NOW - (20 - i) * DAY : NOW - (6 - i) * DAY;
    await f.pool.query("INSERT INTO dispatcher_audit(org_id,id,at_ms,row) VALUES('local',$1,$2,$3)",
      [`bp-${i}`, atMs, { action: 'board-projected', atMs }]);
  }
  for (const [id, ageDays] of [['cm-old-1', 120], ['cm-old-2', 95], ['cm-new', 40]]) {
    const atMs = NOW - ageDays * DAY;
    await f.pool.query("INSERT INTO dispatcher_audit(org_id,id,at_ms,row) VALUES('local',$1,$2,$3)",
      [id, atMs, { action: 'card-mutated', atMs }]);
  }

  const totalBefore = (await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_audit WHERE org_id='local'")).rows[0].n;
  const dryRes = await pruneDispatcherTables({ store: f.service.store, orgId: 'local', mode: 'dryrun', clock: () => NOW, log: () => {} });
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_audit WHERE org_id='local'")).rows[0].n, totalBefore);
  assert.deepEqual(dryRes.audit.byAction, {
    'board-projected': 3,
    'card-mutated': 2,
    'evidence-registered': 45,
    'pacing-sample': 18,
    'rollout-rating': 1,
    'rollout-shadow': 2,
  });
  assert.equal(dryRes.audit.total, 71);

  const onRes = await pruneDispatcherTables({ store: f.service.store, orgId: 'local', mode: 'on', clock: () => NOW, batchSize: 10, yieldMs: 0, log: () => {} });
  assert.deepEqual(onRes.audit, dryRes.audit);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_audit WHERE org_id='local'")).rows[0].n, totalBefore - 71);

  // Every protected action survived untouched
  for (const action of PROTECTED_AUDIT_ACTIONS) {
    const row = (await f.pool.query("SELECT id FROM dispatcher_audit WHERE org_id='local' AND id=$1", [`prot-${action}`])).rows[0];
    assert.ok(row, `protected action ${action} must never be pruned`);
  }
  // Active shadow tick + rating survived; superseded ones were pruned
  const survivingIds = new Set((await f.pool.query("SELECT id FROM dispatcher_audit WHERE org_id='local'")).rows.map(r => r.id));
  assert.ok(survivingIds.has('sh-active-old') && survivingIds.has('rt-active-old'));
  assert.ok(survivingIds.has('sh-off-recent') && survivingIds.has('rt-off-recent'));
  assert.ok(!survivingIds.has('sh-old-ver') && !survivingIds.has('rt-old-ver') && !survivingIds.has('sh-off-old'));
  // Newest 1 pacing-sample for acct-2 survived even though older than 7d
  assert.ok(survivingIds.has('ps2-old-4') && !survivingIds.has('ps2-old-3'));

  // Idempotent on second run
  const secondDry = await pruneDispatcherTables({ store: f.service.store, orgId: 'local', mode: 'dryrun', clock: () => NOW, log: () => {} });
  assert.equal(secondDry.audit.total, 0);
});

pgTest('pruner retries transient admission_busy batches and coalesces overlapping scheduled runs', async t => {
  const f = await setupDb(t);
  await f.pool.query(`INSERT INTO dispatcher_audit(org_id,id,at_ms,row)
    SELECT 'local','old-'||n,$1::bigint,jsonb_build_object('action','board-projected','atMs',$1::bigint)
    FROM generate_series(1, 25) n`, [NOW - 30 * DAY]);

  let busyOnce = true;
  const locked = f.service.store.locked;
  f.service.store.locked = async (orgId, op) => {
    if (busyOnce) {
      busyOnce = false;
      throw Object.assign(new Error('admission_busy'), { code: 'admission_busy', status: 503 });
    }
    return locked(orgId, op);
  };

  const logs = [];
  const pruner = createDispatcherPruner({
    store: f.service.store, orgId: 'local', mode: 'on', clock: () => NOW,
    batchSize: 10, yieldMs: 1, initialDelayMs: 60_000, intervalMs: 60_000, log: l => logs.push(l),
  });
  pruner.start();
  const [first, overlap] = await Promise.all([pruner.runOnce(), pruner.runOnce()]);
  pruner.stop();
  assert.equal(first.audit.total, 25);
  assert.equal(first.batches, 3);
  assert.equal(overlap, null);
  assert.equal(logs.length, 1);
});

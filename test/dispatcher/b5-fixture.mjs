import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { DISPATCHER_SCHEMA_SQL, createDispatcherStore } from '../../lib/dispatcher/store.mjs';
import { createAdmission } from '../../lib/dispatcher/admission.mjs';
import { DEFAULT_POLICY, createPolicy } from '../../lib/dispatcher/policy.mjs';
import { createSnapshot } from '../../lib/dispatcher/snapshot.mjs';
import { plan } from '../../lib/dispatcher/planner.mjs';
import { CREW_ADAPTER_VERSION } from '../../lib/dispatcher/harness/contract.mjs';

export const NOW = 40 * 86400_000;
const observation = value => ({ value, observedAtMs: NOW, receivedAtMs: NOW, source: 'fixture',
  status: value === null ? 'unknown' : 'ok', reason: null, sourceRevision: 'r1' });

export async function database(t) {
  const connectionString = process.env.DISPATCHER_TEST_DATABASE_URL || process.env.RELAY_TEST_PG_URL;
  assert.ok(connectionString, 'B5 tests require an isolated PostgreSQL via DISPATCHER_TEST_DATABASE_URL');
  const schema = `b5_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool({ connectionString });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString, max: 24, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  await pool.query(`CREATE TABLE turns(org_id text,id text,ts bigint,row jsonb,PRIMARY KEY(org_id,id));
    CREATE TABLE identities(pubkey text PRIMARY KEY,org_id text NOT NULL,kind text,scopes jsonb,revoked_at bigint)`);
  await pool.query(DISPATCHER_SCHEMA_SQL);
  await pool.query("INSERT INTO dispatcher_migrations VALUES('dispatcher-v1',1,'{}',$1)", [NOW]);
  const transaction = async (operation, { isolation = 'serializable' } = {}) => {
    assert.equal(isolation, 'serializable');
    for (let attempt = 0; ; attempt++) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        const result = await operation(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        if (!['40001', '40P01'].includes(error.code) || attempt >= 3) throw error;
      } finally { client.release(); }
      await delay(attempt + 1);
    }
  };
  return { pool, transaction, store: createDispatcherStore({ pool, transaction }) };
}

export async function fixture(t, { count = 1, remaining = 1_000_000, estimate = 100, bound = 50, projects = ['p'], windowCount = 1, maxCalls = 1 } = {}) {
  const db = await database(t);
  let nowMs = NOW;
  const clock = () => nowMs;
  const cards = Array.from({ length: count }, (_, i) => ({ project: projects[i % projects.length], card: i + 1, revision: 1,
    kind: 'cli', difficulty: 'easy', subsystem: 'dispatcher', size: 's', deps: [],
    resources: [{ repoId: 'repo', kind: 'file', key: `file-${i}`, mode: 'write' }],
    needs: ['node'], features: [], effectClass: 'workspace', artifactKind: 'commit', drillSpecId: 'drill',
    featureRegistryHash: 'registry', drill: 'Inspect result', readySinceMs: NOW - 3600_000, pin: null }));
  const rawPolicy = structuredClone(DEFAULT_POLICY);
  delete rawPolicy.hash;
  rawPolicy.version = 'p1';
  rawPolicy.modeByProject = { p: 'admit', q: 'admit' };
  rawPolicy.placementByKind = { cli: 'host', default: 'host' };
  rawPolicy.roster = cards.map((_, i) => ({ seatId: `seat-${i}`, harness: 'crew', enabled: true, host: 'host' }));
  rawPolicy.qualityPriors = [{ provider: 'provider', model: 'model', effort: 'high', kind: 'cli', difficulty: 'easy',
    durationMs: 100, tokenEstimate: 1_000_000, capabilityScorePpm: 900_000, successPseudoCount: 9,
    failurePseudoCount: 1, priceVersion: 'price', source: 'fixture', sourceDateMs: NOW,
    rates: { usdMicrosPerMTok: estimate, quotaMillionthsPerMTok: estimate }, rateSource: 'fixture', rateAsOfMs: NOW }];
  const policy = createPolicy(rawPolicy);
  const window = { id: 'daily', accountId: 'account', kind: 'daily', unit: 'usdMicros', startsAtMs: NOW,
    resetsAtMs: NOW + 86400_000, capacity: remaining, remaining: observation(remaining), accountedThroughEvent: 'anchor',
    reserve: 0, heldLiability: 0, dailyTimeZone: 'UTC' };
  const windows = Array.from({ length: windowCount }, (_, index) => ({ ...window, id: index ? `window-${index}` : 'daily' }));
  const snapshot = createSnapshot({ schemaVersion: 1, asOfMs: NOW, revision: 1, policyVersion: policy.version,
    plannerVersion: policy.plannerVersion, models: [{ provider: 'provider', model: 'model', accountId: 'account',
      catalog: observation(true), entitlement: observation(true), invocation: observation({ model: 'model', seatId: 'seat-0', harness: 'crew' }),
      liveUse: null, capabilities: ['code'], efforts: ['high'], breakerId: null }],
    accounts: [{ id: 'account', provider: 'provider', bindingRevision: 'r1', status: 'verified', orchestratorCount: 0, windows }],
    machines: [{ id: 'host', health: observation({ cores: 8, cpuPct: 5, memUsed: 1_000_000, memTotal: 8_000_000_000,
      memPressurePct: 5, swapUsed: 0, swapTotal: 1_000_000, diskFree: 8_000_000_000, diskTotal: 16_000_000_000,
      seatsRunning: 0 }), tools: ['node', 'git'], credentialBindings: ['account'], maxSeats: count,
      activeSeats: 0, adapterVersions: [CREW_ADAPTER_VERSION] }],
    seats: rawPolicy.roster.map(r => ({ id: r.seatId, machine: 'host', accountId: 'account', harness: 'crew',
      model: 'model', busy: false, lastBeatMs: NOW, lastTurnMs: NOW })), breakers: [], claims: [], fitness: [],
    projectScheduling: ['p', 'q'].map((project, sidebarIndex) => ({ project, sidebarIndex, priorityRevision: 1,
      deadlineMs: null, readySinceMs: NOW - 3600_000, fairnessWaitSinceMs: NOW - 3600_000 })), readyQueue: cards,
    schedulingCounters: { schedulingRevision: 1, admissions: 0, accounts: [{ accountId: 'account', lowRiskCards24h: 9,
      explorationAdmissions24h: 0, admittedCardRevisions: [] }] }, acceptedDependencies: [], degraded: [] });
  const decision = plan({ snapshot, policy, cards });
  const decisions = new Map([['p', decision], ...projects.filter(p => p !== 'p').map(project =>
    [project, plan({ snapshot, policy, cards: cards.filter(c => c.project === project) })])]);
  await db.pool.query("INSERT INTO identities VALUES('writer','org','agent','{\"p\":\"write\",\"q\":\"write\"}',NULL),('owner','org','human','{\"*\":\"owner\"}',NULL)");
  await db.pool.query('INSERT INTO dispatcher_policies VALUES($1,$2,$3,$4)', ['org', policy.version, policy.hash, policy]);
  await db.pool.query('INSERT INTO dispatcher_snapshots VALUES($1,$2,$3,$4,$5,$6)', ['org', snapshot.id, snapshot.hash, policy.version, NOW, snapshot]);
  for (const [project, choice] of decisions) await db.pool.query('INSERT INTO dispatcher_decisions VALUES($1,$2,$3,$4,$5,$6,$7)',
    ['org', choice.id, project, snapshot.id, policy.version, NOW, choice]);
  await db.pool.query('INSERT INTO dispatcher_scheduling VALUES($1,1,0,$2)', ['org', snapshot.schedulingCounters]);
  await db.pool.query('CREATE TABLE test_authority(card bigint PRIMARY KEY,row jsonb NOT NULL)');
  for (const card of cards) await db.pool.query('INSERT INTO test_authority VALUES($1,$2)', [card.card, {
    snapshot, policy, card, binding: { accountId: 'account', revision: 'r1', frozen: false },
    windowLedgers: windows.map(w => ({ accountId: 'account', windowId: w.id, unit: 'usdMicros', availableBeforeReserve: remaining,
      externalHold: 0, reflection: [], evidenceId: 'anchor' })),
    adapter: { version: CREW_ADAPTER_VERSION, qualified: true, generationFencing: true, heartbeat: true, boundedSpend: true,
      writeBoundary: true, effectClasses: ['workspace'], inFlightBounds: windows.map(w => ({ accountId: 'account', windowId: w.id, unit: 'usdMicros', amount: bound })) },
    launch: { contract: { effectClass: 'workspace' }, baseSha: 'a'.repeat(40), manifest: card.resources.map(({ kind, key, mode }) => ({ kind, key, mode })),
      accountBindingRef: 'r1', limits: { maxCalls, maxSpendMicros: Math.ceil(1.5 * estimate) + bound, estimateMicros: estimate },
      project: card.project, repoId: 'repo', host: 'host' }, producerIdentityIds: ['writer'], orchestrator: false,
  }]);
  const readAuthority = async (client, { request }) => (await client.query('SELECT row FROM test_authority WHERE card=$1', [request.card])).rows[0].row;
  const admission = createAdmission({ store: db.store, readAuthority, clock });
  db.store.markRecovered('org');
  const request = (card = 1, key = `key-${card}`) => {
    const project = cards.find(c => c.card === card)?.project || 'p';
    return { schemaVersion: 1, project, decisionId: decisions.get(project).id,
      card, cardRevision: 1, idempotencyKey: key, expectedPolicyVersion: policy.version };
  };
  return { ...db, clock, setNow: value => { nowMs = value; }, policy, snapshot, decision, admission, readAuthority, request,
    actor: { pubkey: 'writer' }, async change(card, operation) {
      await db.store.locked('org', async client => {
        const authority = await readAuthority(client, { request: { card } });
        operation(authority);
        await client.query('UPDATE test_authority SET row=$2 WHERE card=$1', [card, authority]);
      });
    } };
}

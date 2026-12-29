import { measureSync } from '../hub-diagnostics.mjs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SnapshotSchema, DecisionSchema, WorkCardSchema, PolicySchema } from './schemas.mjs';

const unordered = new Set(['models', 'accounts', 'windows', 'machines', 'seats', 'breakers',
  'claims', 'fitness', 'acceptedDependencies', 'degraded', 'capabilities', 'efforts', 'tools',
  'credentialBindings', 'adapterVersions', 'admittedCardRevisions', 'deps', 'resources',
  'needs', 'features', 'roster', 'accountOverrides', 'qualityPriors', 'capabilityFloors',
  'exclusions', 'projects', 'eligible', 'excluded', 'estimates', 'expectedSpend', 'charges',
  'actualCharges', 'unresolvedLiability', 'producerIdentityIds', 'eventIds']);
const json = z.json();
const compare = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

// SAFETY: canonicalization handles validated JSON primitives, arrays and records without coercion.
/* oxlint-disable anti-slop/no-runtime-typeof */
function encode(value, field = '') {
  if (Array.isArray(value)) {
    const entries = value.map(item => ({ item, encoded: encode(item) }));
    if (unordered.has(field)) entries.sort((a, b) => {
      const aId = a.item?.id;
      const bId = b.item?.id;
      return typeof aId === 'string' && typeof bId === 'string'
        ? compare(aId, bId) || compare(a.encoded, b.encoded) : compare(a.encoded, b.encoded);
    });
    return `[${entries.map(entry => entry.encoded).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort(compare)
      .map(key => `${JSON.stringify(key)}:${encode(value[key], key)}`).join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Non-finite JSON number');
  return JSON.stringify(value);
}

export function canonicalJson(value) {
  return encode(json.parse(value));
}
export function canonicalHash(value) {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
}
export function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
/* oxlint-enable anti-slop/no-runtime-typeof */

export function hashSnapshot(input) {
  const { id: _id, hash: _hash, ...snapshot } = SnapshotSchema.parse(input);
  return canonicalHash(snapshot);
}
export function createSnapshot(input) {
  const snapshot = SnapshotSchema.omit({ id: true, hash: true }).parse(input);
  const hash = canonicalHash(snapshot);
  return deepFreeze({ ...snapshot, id: `s-${hash.slice(7)}`, hash });
}
export function verifySnapshot(input) {
  const snapshot = SnapshotSchema.parse(input);
  if (hashSnapshot(snapshot) !== snapshot.hash) throw new Error('snapshot_invalid');
  return deepFreeze(snapshot);
}
export function hashDecision(input) {
  const { id: _id, ...decision } = DecisionSchema.parse(input);
  return canonicalHash(decision);
}
export function hashCards(cards) {
  return canonicalHash(z.array(WorkCardSchema).max(200).parse(cards));
}

export async function currentEvidence(client, orgId, nowMs, diagnostics) {
  diagnostics?.recordStep("dispatcher.evidence.read");
  // walk the keys and take each newest revision: sorting every stored revision passed the 500 ms budget (#15196)
  const rows = (await client.query(`WITH RECURSIVE keys AS (
      (SELECT kind,id FROM dispatcher_evidence WHERE org_id=$1 ORDER BY kind,id LIMIT 1)
      UNION ALL
      SELECT next.kind,next.id FROM keys CROSS JOIN LATERAL (
        SELECT kind,id FROM dispatcher_evidence e WHERE e.org_id=$1 AND (e.kind,e.id)>(keys.kind,keys.id)
        ORDER BY kind,id LIMIT 1) next)
    SELECT latest.* FROM keys CROSS JOIN LATERAL (
      SELECT * FROM dispatcher_evidence e WHERE e.org_id=$1 AND e.kind=keys.kind AND e.id=keys.id
      ORDER BY revision DESC LIMIT 1) latest
    WHERE latest.expires_at_ms>$2 AND latest.observed_at_ms<=$2
    ORDER BY latest.kind,latest.id`, [orgId, nowMs])).rows;
  return measureSync(diagnostics, "dispatcher.evidence.verify", () => rows.filter(record => canonicalHash(record.row) === record.hash));
}

// All inputs are read under the admission lock. Empty observations stay empty, never funded defaults.
export async function buildStoredSnapshot(client, orgId, nowMs, degraded = [], diagnostics) {
  diagnostics?.recordStep("dispatcher.snapshot.read");
  const state = (await client.query('SELECT * FROM dispatcher_authority_state WHERE org_id=$1', [orgId])).rows[0];
  const policyRow = state?.policy_version && (await client.query(
    'SELECT row FROM dispatcher_policies WHERE org_id=$1 AND version=$2', [orgId, state.policy_version])).rows[0];
  if (!policyRow) throw Object.assign(new Error('policy_missing'), { code: 'policy_missing', status: 503 });
  const policy = PolicySchema.parse(policyRow.row);
  const evidence = await currentEvidence(client, orgId, nowMs, diagnostics);
  const values = kind => evidence.filter(e => e.kind === kind).map(e => e.row);
  const acceptedDependencies = (await client.query(`SELECT a.row FROM dispatcher_acceptances a
    JOIN dispatcher_verification_jobs j ON j.org_id=a.org_id AND j.id=a.job_id
    WHERE a.org_id=$1 AND j.state='passed'`, [orgId])).rows.map(({ row }) => row);
  const cards = (await client.query('SELECT * FROM dispatcher_cards WHERE org_id=$1 ORDER BY project,card', [orgId])).rows;
  const accepted = cards.filter(card => card.status === 'done').flatMap(card => acceptedDependencies.filter(a => a.cardRevision === Number(card.revision))
    .filter(a => a.attemptId).map(a => ({ card, acceptance: a })));
  const attempts = (await client.query('SELECT row FROM dispatcher_attempts WHERE org_id=$1', [orgId])).rows.map(r => r.row);
  const dependencies = accepted.filter(({ card, acceptance }) => attempts.some(a => a.id === acceptance.attemptId
    && a.project === card.project && a.card === Number(card.card))).map(({ card, acceptance }) => ({
    project: card.project, card: Number(card.card), revision: Number(card.revision), acceptanceId: acceptance.id }));
  const readyQueue = [];
  for (const record of cards) {
    const card = WorkCardSchema.parse(record.row);
    const board = card.depsBasis === 'board';
    const ready = board
      ? record.status === 'todo' && policy.modeByProject[card.project] === 'shadow'
        && record.ready_since_ms != null
      : ['todo', 'doing', 'testing'].includes(record.status)
        && card.deps.every(dep => dependencies.some(d => d.project === dep.project && d.card === dep.card));
    const readySinceMs = ready ? record.ready_since_ms == null ? nowMs : Number(record.ready_since_ms) : null;
    if (!board && readySinceMs !== (record.ready_since_ms == null ? null : Number(record.ready_since_ms))) {
      await client.query('UPDATE dispatcher_cards SET ready_since_ms=$4 WHERE org_id=$1 AND project=$2 AND card=$3',
        [orgId, card.project, card.card, readySinceMs]);
    }
    if (ready) readyQueue.push({ ...card, readySinceMs });
  }
  const scheduling = (await client.query('SELECT row FROM dispatcher_scheduling WHERE org_id=$1', [orgId])).rows[0]?.row;
  if (!scheduling) throw Object.assign(new Error('scheduling_missing'), { code: 'scheduling_missing', status: 503 });
  const seats = evidence.filter(e => e.kind === 'seat').map(e => {
    const observedAtMs = Number(e.observed_at_ms);
    return e.row.lastBeatMs !== null && observedAtMs > e.row.lastBeatMs
      ? { ...e.row, lastBeatMs: observedAtMs } : e.row;
  });
  const breakers = (await client.query('SELECT row FROM dispatcher_breakers WHERE org_id=$1', [orgId])).rows.map(r => r.row);
  const claims = (await client.query('SELECT row FROM dispatcher_claims WHERE org_id=$1', [orgId])).rows.map(r => r.row);
  const snapshot = measureSync(diagnostics, "dispatcher.snapshot.encode", () => createSnapshot({ schemaVersion: 1, asOfMs: nowMs, revision: Number(state.revision),
    policyVersion: policy.version, plannerVersion: policy.plannerVersion,
    models: values('model'), accounts: values('account'), machines: values('machine'), seats,
    breakers,
    claims,
    fitness: values('fitness'), projectScheduling: values('projectSchedule'), readyQueue,
    schedulingCounters: scheduling, acceptedDependencies: dependencies,
    degraded: [...degraded, ...['account', 'machine', 'seat', 'model'].filter(kind => !values(kind).length).map(kind => `${kind}_unknown`)] }));
  await client.query(`INSERT INTO dispatcher_snapshots VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(org_id,id) DO NOTHING`,
    [orgId, snapshot.id, snapshot.hash, policy.version, nowMs, snapshot]);
  return { snapshot, policy };
}

export function projectSnapshot(snapshot, readableProjects) {
  const projects = [...new Set(readableProjects)].sort(compare);
  const visible = project => projects.includes(project);
  const visibleSeats = snapshot.seats.filter(seat => visible(seat.project));
  const bound = seat => seat.accountId != null && snapshot.accounts.some(account =>
    account.id === seat.accountId && account.status === 'verified');
  const degraded = [...new Set([...snapshot.degraded, ...visibleSeats.filter(seat => !bound(seat))
    .map(seat => seat.accountBindingReason || 'account_unmapped')])];
  const payload = { accounts: snapshot.accounts.map(({ subject: _subject, billingSubject: _billingSubject, ...account }) => account), models: snapshot.models.map(({ invocation: _invocation, liveUse: _liveUse, ...model }) => model),
    machines: snapshot.machines.map(({ id, health, maxSeats, activeSeats }) => ({ id, health, maxSeats, activeSeats })),
    seats: visibleSeats.filter(bound), claims: [], readyQueue: snapshot.readyQueue.filter(card => visible(card.project))
      .map(card => ({ ...card, deps: card.deps.filter(dep => visible(dep.project)) })),
    projectScheduling: snapshot.projectScheduling.filter(row => visible(row.project)),
    acceptedDependencies: snapshot.acceptedDependencies.filter(row => visible(row.project)), degraded };
  const visibility = { projects, aggregates: ['budgets', 'machine-headroom'], redactionVersion: 1 };
  const hashed = { schemaVersion: 1, projectionVersion: 1, snapshotId: snapshot.id, asOfMs: snapshot.asOfMs,
    policyVersion: snapshot.policyVersion, plannerVersion: snapshot.plannerVersion, visibility, payload };
  const projectionHash = canonicalHash(hashed);
  return { schemaVersion: 1, snapshotId: snapshot.id, snapshotHash: projectionHash, projectionHash,
    hashKind: 'projection', projectionVersion: 1, visibility, asOfMs: snapshot.asOfMs,
    policyVersion: snapshot.policyVersion, localOnly: false, snapshot: payload, degraded };
}

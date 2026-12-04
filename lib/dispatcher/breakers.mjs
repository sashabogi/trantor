import { canonicalHash } from './snapshot.mjs';
import { BreakerScopeSchema, BreakerSchema } from './schemas.mjs';
import { scopeMatches } from './planner.mjs';
import { redactKeys } from '../redact.mjs';

export function breakerFailure({ previous = null, scope, code, cause, nowMs, retryAtMs = null, resetAtMs = null }) {
  const parsed = BreakerScopeSchema.parse(scope);
  const failureCount = (previous?.failureCount || 0) + 1;
  return { ...BreakerSchema.parse({ id: previous?.id || `breaker-${canonicalHash(parsed).slice(7)}`,
    scope: parsed, state: 'open', failureCount, openedAtMs: nowMs,
    retryAtMs: Math.max(nowMs + Math.min(1_800_000, 60_000 * 2 ** Math.min(failureCount - 1, 5)),
      retryAtMs ?? 0, resetAtMs ?? 0), probeAttemptId: null, lastCause: redactKeys(cause).slice(-8192) }),
  requiresEvidenceChange: code === '401' || code === '403' };
}

export function blockingBreakers(breakers, candidate) {
  return breakers.filter(breaker => breaker.state !== 'closed' && scopeMatches(breaker.scope, candidate));
}

export function createBreakers({ store, clock = Date.now }) {
  return {
    async fail(orgId, input) {
      return store.locked(orgId, async client => {
        const scopeHash = canonicalHash(BreakerScopeSchema.parse(input.scope));
        const current = (await client.query('SELECT row FROM dispatcher_breakers WHERE org_id=$1 AND scope_hash=$2',
          [orgId, scopeHash])).rows[0]?.row;
        const next = breakerFailure({ ...input, previous: current, nowMs: clock() });
        await client.query(`INSERT INTO dispatcher_breakers(org_id,id,scope_hash,row) VALUES($1,$2,$3,$4)
          ON CONFLICT(org_id,scope_hash) DO UPDATE SET row=EXCLUDED.row`, [orgId, next.id, scopeHash, next]);
        await store.audit(client, orgId, { atMs: clock(), action: 'breaker-open', breaker: next });
        return next;
      });
    },
    async probe(orgId, { breakerId, evidenceChanged = false, operatorRecheck = false, reserve }) {
      return store.locked(orgId, async client => {
        const current = (await client.query('SELECT row FROM dispatcher_breakers WHERE org_id=$1 AND id=$2',
          [orgId, breakerId])).rows[0]?.row;
        if (!current || current.state !== 'open' || current.retryAtMs > clock()
          || (current.requiresEvidenceChange && !evidenceChanged && !operatorRecheck)) return null;
        // Only the trusted adapter service supplies reserve; it must insert the bounded probe's lease in this transaction.
        const attemptId = await reserve(client, current);
        if (!attemptId) return null;
        const funded = (await client.query(`SELECT a.row AS attempt,l.row AS lease FROM dispatcher_attempts a
          JOIN dispatcher_leases l ON l.org_id=a.org_id AND l.id=a.lease_id WHERE a.org_id=$1 AND a.id=$2`, [orgId, attemptId])).rows[0];
        if (!funded || funded.attempt.probe !== true || funded.attempt.state !== 'reserved'
          || funded.lease.state !== 'held' || funded.lease.expiresAtMs <= clock()
          || !scopeMatches(current.scope, funded.attempt.candidate) || !funded.lease.charges.length
          || funded.lease.charges.some(c => !Number.isSafeInteger(c.maxLiability) || c.maxLiability <= 0
            || !funded.lease.holds.some(h => h.accountId === c.accountId && h.windowId === c.windowId
              && h.unit === c.unit && h.amount >= c.maxLiability))) {
          throw Object.assign(new Error('probe_unfunded'), { code: 'probe_unfunded', status: 409 });
        }
        const next = { ...current, state: 'half-open', probeAttemptId: attemptId };
        await client.query('UPDATE dispatcher_breakers SET row=$3 WHERE org_id=$1 AND id=$2', [orgId, breakerId, next]);
        return next;
      });
    },
    async succeed(orgId, { breakerId, attemptId }) {
      return store.locked(orgId, async client => {
        const current = (await client.query('SELECT row FROM dispatcher_breakers WHERE org_id=$1 AND id=$2',
          [orgId, breakerId])).rows[0]?.row;
        if (current?.state !== 'half-open' || current.probeAttemptId !== attemptId) return false;
        await client.query('UPDATE dispatcher_breakers SET row=$3 WHERE org_id=$1 AND id=$2',
          [orgId, breakerId, { ...current, state: 'closed', failureCount: 0, retryAtMs: null,
            probeAttemptId: null, requiresEvidenceChange: false }]);
        return true;
      });
    },
  };
}

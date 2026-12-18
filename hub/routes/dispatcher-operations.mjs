import { withLease } from "../orchestrator-leases.mjs";
import { z } from 'zod';
import { reject } from '../../lib/dispatcher/admission.mjs';
import { requireRole } from '../../lib/dispatcher/operations.mjs';
import { draftPolicyFromStore } from '../../lib/dispatcher/policy-draft.mjs';

export function dispatcherEndpoint(method, path, query) {
  return path === '/dispatch' || path.startsWith('/dispatch/') || path.startsWith('/dispatcher/')
    || method === 'POST' && path === '/advise'
    || method === 'GET' && path === '/capacity' && query.version !== undefined;
}

export async function routeDispatcherOperations({ req, res, P, q, auth, ctx }) {
  if (!dispatcherEndpoint(req.method, P, q) || P === '/dispatch' || P === '/advise'
    || /^\/dispatch\/[^/]+(?:\/(heartbeat|events|stop))?$/.test(P)) return false;
  try {
    if (ctx.AUTH_MODE === 'off' || !ctx.dispatcher) reject('dispatch_unavailable', 503);
    if (!auth?.ok || !auth.identity || !auth.pubkey || auth.warning) reject('permission_denied', 403);
    const service = ctx.dispatcher;
    const orgId = service.orgId(auth);
    if (!orgId) reject('permission_denied', 403);
    const actor = { pubkey: auth.pubkey };
    const rolloutRoutes = { '/dispatcher/rollout/shadow': 'shadowTick', '/dispatcher/rollout/rating': 'rateShadow',
      '/dispatcher/rollout/freeze': 'freezeRollout', '/dispatcher/rollout/baseline': 'freezeBaseline', '/dispatcher/rollout/drill': 'recordDrill',
      '/dispatcher/policy/rollback': 'rollbackPolicy' };
    if (req.method === 'POST' && Object.hasOwn(rolloutRoutes, P)) {
      return ctx.json(res, 200, await service[rolloutRoutes[P]](orgId, await ctx.body(req), actor));
    }
    if (req.method === 'GET' && P === '/dispatcher/rollout') {
      return ctx.json(res, 200, await service.rolloutReport(orgId, q, actor));
    }
    if (req.method === 'POST' && P === '/dispatcher/verifiers') {
      return ctx.json(res, 200, await service.verifier.registerGrant(orgId, await ctx.body(req), actor));
    }
    if (req.method === 'POST' && P === '/dispatcher/verification-jobs/claim') {
      return ctx.json(res, 200, await service.verifier.claim(orgId, await ctx.body(req), actor));
    }
    const beat = /^\/dispatcher\/verification-jobs\/([^/]+)\/heartbeat$/.exec(P);
    if (req.method === 'POST' && beat) {
      return ctx.json(res, 200, await service.verifier.heartbeat(orgId, decodeURIComponent(beat[1]), await ctx.body(req), actor));
    }
    const verify = /^\/dispatch\/([^/]+)\/(verify|acceptance)$/.exec(P);
    if (req.method === 'POST' && verify) {
      const id = decodeURIComponent(verify[1]);
      const attempt = await service.store.attempt(orgId, id);
      if (!attempt || !ctx.canRead(auth, attempt.project)) reject('attempt_missing', 404);
      const input = await ctx.body(req);
      const run = async () => {
        const result = verify[2] === 'verify'
          ? await service.verifier.enqueue(orgId, id, input, { ...actor, checkOrchestrator: auth.checkOrchestrator })
          : await service.verifier.accept(orgId, id, input, actor);
        return ctx.json(res, verify[2] === 'verify' && !result.replayed ? 202 : 200, result);
      };
      if (verify[2] !== 'verify') return await run();
      return await withLease({ ctx, auth, path: "/verify", input, project: attempt.project, res, attempt }, run);
    }
    const read = async (project, operation) => service.store.locked(orgId, async client => {
      await requireRole(client, orgId, actor, project, ['read', 'write', 'approver', 'owner']);
      return operation(client);
    });
    if (req.method === 'GET' && P === '/dispatcher/pacing') {
      const request = z.strictObject({ project: z.string().min(1).max(8192) }).parse(q);
      return ctx.json(res, 200, await service.pacing(orgId, request, actor));
    }
    if (req.method === 'GET' && P === '/capacity') {
      if (q.version !== '1' || !q.project) reject('schema_invalid', 422);
      return ctx.json(res, 200, await service.capacity(orgId, q, actor));
    }
    if (req.method === 'POST' && P === '/dispatcher/evidence') {
      return ctx.json(res, 201, await service.registerEvidence(orgId, await ctx.body(req), actor));
    }
    if (req.method === 'POST' && P === '/dispatcher/cards') {
      return ctx.json(res, 201, await service.registerCard(orgId, await ctx.body(req), actor));
    }
    if (req.method === 'POST' && P === '/dispatcher/collectors') {
      return ctx.json(res, 200, await service.registerCollector(orgId, await ctx.body(req), actor));
    }
    if (req.method === 'POST' && P === '/dispatcher/bridge-grants') {
      return ctx.json(res, 200, await service.registerBridgeGrant(orgId, await ctx.body(req), actor));
    }
    if (req.method === 'POST' && P === '/dispatcher/shadow-grants') {
      return ctx.json(res, 200, await service.registerShadowGrant(orgId, await ctx.body(req), actor));
    }
    if (req.method === 'POST' && P === '/dispatcher/policy/activate') {
      return ctx.json(res, 200, await service.activatePolicy(orgId, await ctx.body(req), actor));
    }
    if (req.method === 'POST' && P === '/dispatcher/policy/draft') {
      return ctx.json(res, 200, await draftPolicyFromStore({ service, orgId, input: await ctx.body(req), actor, requireRole }));
    }
    if (req.method === 'POST' && P === '/dispatcher/control') {
      return ctx.json(res, 200, await service.executor.kill(orgId, await ctx.body(req), actor));
    }
    if (req.method === 'GET' && P === '/dispatcher/policy') {
      const result = await service.store.locked(orgId, async client => {
        await requireRole(client, orgId, actor, '*', ['owner'], true);
        return (await client.query(`SELECT p.row FROM dispatcher_policies p JOIN dispatcher_authority_state s
          ON s.org_id=p.org_id AND s.policy_version=p.version WHERE p.org_id=$1`, [orgId])).rows[0]?.row || null;
      });
      return ctx.json(res, 200, { schemaVersion: 1, policy: result });
    }
    const topUp = /^\/dispatch\/([^/]+)\/top-up$/.exec(P);
    const decide = /^\/dispatch\/([^/]+)\/top-ups\/([^/]+)\/decision$/.exec(P);
    if (topUp || decide) {
      const id = decodeURIComponent((topUp || decide)[1]);
      const attempt = await service.store.attempt(orgId, id);
      if (!attempt || !ctx.canRead(auth, attempt.project)) reject('attempt_missing', 404);
      if (topUp && req.method === 'GET') {
        const asks = await read(attempt.project, async client => (await client.query(
          'SELECT row FROM dispatcher_budget_asks WHERE org_id=$1 AND attempt_id=$2 ORDER BY expires_at_ms DESC', [orgId, id])).rows.map(r => r.row));
        return ctx.json(res, 200, { schemaVersion: 1, asks });
      }
      if (decide && req.method === 'POST') {
        const result = await service.finance.topUp(orgId, id, decodeURIComponent(decide[2]), await ctx.body(req), actor);
        return ctx.json(res, result.replayed ? 200 : result.state === 'cancelled' ? 200 : 202, { schemaVersion: 1, ...result });
      }
    }
    const repair = /^\/dispatcher\/account-bindings\/([^/]+)\/repairs$/.exec(P);
    if (repair && req.method === 'POST') {
      const result = await service.finance.repairBinding(orgId, decodeURIComponent(repair[1]), await ctx.body(req), actor);
      return ctx.json(res, result.state === 'applied' || result.replayed ? 200 : 202, { schemaVersion: 1, ...result });
    }
    const repairRead = /^\/dispatcher\/account-binding-repairs\/([^/]+)$/.exec(P);
    if (repairRead && req.method === 'GET') {
      const row = await service.store.locked(orgId, async client => {
        await requireRole(client, orgId, actor, '*', ['owner'], true);
        return (await client.query('SELECT row FROM dispatcher_account_binding_repairs WHERE org_id=$1 AND id=$2',
          [orgId, decodeURIComponent(repairRead[1])])).rows[0]?.row;
      });
      if (!row) reject('repair_missing', 404);
      return ctx.json(res, 200, { schemaVersion: 1, repair: row });
    }
    return false;
  } catch (error) {
    const status = error instanceof z.ZodError || error instanceof URIError ? 422 : error.status || 503;
    const code = status === 422 ? 'schema_invalid' : error.code || 'dispatch_unavailable';
    return ctx.json(res, status, { schemaVersion: 1, code,
      reasons: [{ code, resource: null, retryAtMs: null }], retryable: status === 429 || status === 503 });
  }
}

export function dispatcherUnavailable({ req, res, P, q, ctx }) {
  if (!dispatcherEndpoint(req.method, P, q)) return false;
  if (ctx.AUTH_MODE !== 'off' && ctx.dispatcher) return false;
  const code = 'dispatch_unavailable';
  return ctx.json(res, 503, { schemaVersion: 1, code,
    reasons: [{ code, resource: null, retryAtMs: null }], retryable: true });
}

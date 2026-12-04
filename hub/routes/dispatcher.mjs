import { z } from 'zod';
import { WorkCardSchema, UsageEventSchema, ArtifactSchema, SnapshotSchema, PolicySchema } from '../../lib/dispatcher/schemas.mjs';
import { DispatchRequestSchema, reject } from '../../lib/dispatcher/admission.mjs';
import { canonicalJson, verifySnapshot } from '../../lib/dispatcher/snapshot.mjs';
import { verifyPolicy } from '../../lib/dispatcher/policy.mjs';
import { plan } from '../../lib/dispatcher/planner.mjs';

const text = z.string().min(1).max(8192);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const AdviceRequestSchema = z.strictObject({ schemaVersion: z.literal(1), project: text,
  snapshotId: text.optional(), policyVersion: text.optional(), cards: z.array(WorkCardSchema),
  drafts: z.array(WorkCardSchema).optional() });
export const AdviceAuthoritySchema = z.strictObject({ snapshot: SnapshotSchema, policy: PolicySchema });
export const AttemptEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('usage'), event: UsageEventSchema }),
  z.strictObject({ kind: z.literal('artifact'), artifact: ArtifactSchema,
    capability: z.strictObject({ generation: positive, launchToken: text }) }),
]);

async function readable(client, orgId, actor, project) {
  const row = (await client.query('SELECT scopes,revoked_at FROM identities WHERE org_id=$1 AND pubkey=$2', [orgId, actor.pubkey])).rows[0];
  if (!row || row.revoked_at != null || !['read','write','approver','owner'].includes(row.scopes[project])
    && !['read','write','approver','owner'].includes(row.scopes['*'])) reject('permission_denied', 403);
}

async function advise(service, orgId, input, actor, auth) {
  const request = AdviceRequestSchema.parse(input);
  if ([...request.cards, ...request.drafts || []].some(c => c.project !== request.project)) reject('permission_denied', 403);
  return service.store.locked(orgId, async client => {
    await readable(client, orgId, actor, request.project);
    const authority = AdviceAuthoritySchema.parse(await service.readAdvice(client, { orgId, request, actor }));
    let snapshot;
    try { snapshot = verifySnapshot(authority.snapshot); verifyPolicy(authority.policy); } catch { reject('snapshot_invalid'); }
    if (request.snapshotId && request.snapshotId !== snapshot.id) reject('snapshot_gone', 410);
    if (request.policyVersion && request.policyVersion !== authority.policy.version) reject('policy_stale');
    for (const card of request.cards) {
      const stored = snapshot.readyQueue.find(c => c.project === card.project && c.card === card.card);
      if (!stored || canonicalJson(stored) !== canonicalJson(card)) reject('card_stale');
    }
    const decision = plan({ ...authority, cards: [...request.cards, ...request.drafts || []] });
    const dispatchable = !request.drafts?.length;
    if (dispatchable) await client.query(`INSERT INTO dispatcher_decisions VALUES($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT(org_id,id) DO NOTHING`, [orgId, decision.id, request.project, decision.snapshotId,
      decision.policyVersion, decision.createdAtMs, decision]);
    return { schemaVersion: 1, dispatchable, decision: service.projectDecision(decision, auth) };
  });
}

export async function routeDispatcher({ req, res, q: _q, P, auth, ctx }) {
  const match = /^\/dispatch\/([^/]+)(?:\/(heartbeat|events|stop))?$/.exec(P);
  const advice = req.method === 'POST' && P === '/advise';
  const dispatch = req.method === 'POST' && P === '/dispatch';
  if (!advice && !dispatch && !(match && (req.method === 'POST' && match[2] || req.method === 'GET' && !match[2]))) return false;
  try {
    if (ctx.AUTH_MODE === 'off' || !auth?.ok || !auth.identity || !auth.pubkey) reject('permission_denied', 403);
    const service = ctx.dispatcher;
    if (!service) reject('dispatch_unavailable', 503);
    const orgId = service.orgId(auth);
    if (!orgId) reject('permission_denied', 403);
    const actor = { pubkey: auth.pubkey };
    if (advice) return ctx.json(res, 200, await advise(service, orgId, await ctx.body(req), actor, auth));
    if (dispatch) {
      const input = DispatchRequestSchema.parse(await ctx.body(req));
      const result = await service.admission.dispatch(orgId, input, actor);
      return ctx.json(res, result.replayed ? 200 : 202, result);
    }
    const attemptId = decodeURIComponent(match[1]);
    const attempt = await service.store.attempt(orgId, attemptId);
    if (!attempt || !ctx.canRead(auth, attempt.project)) reject('attempt_missing', 404);
    if (req.method === 'GET') {
      await service.store.locked(orgId, client => readable(client, orgId, actor, attempt.project));
      return ctx.json(res, 200, { schemaVersion: 1, attemptId, project: attempt.project, card: attempt.card,
        leaseId: attempt.leaseId, state: attempt.state, generation: attempt.generation, artifact: attempt.artifact,
        acceptance: attempt.acceptance, failure: attempt.failure, endedAtMs: attempt.endedAtMs });
    }
    const input = await ctx.body(req);
    let result;
    if (match[2] === 'heartbeat') result = await service.executor.heartbeat(orgId, attemptId, input, actor);
    if (match[2] === 'stop') {
      const stop = z.strictObject({ reason: text }).parse(input);
      result = await service.executor.stop(orgId, attemptId, stop.reason, actor);
    }
    if (match[2] === 'events') {
      const event = AttemptEventSchema.parse(input);
      result = event.kind === 'usage' ? await service.executor.usage(orgId, attemptId, event.event, actor)
        : await service.executor.artifact(orgId, attemptId, event.artifact, event.capability, actor);
      if (event.kind === 'artifact') result = { state: result.state, generation: result.generation };
    }
    return ctx.json(res, 200, { schemaVersion: 1, ...result });
  } catch (error) {
    const status = error instanceof z.ZodError || error instanceof URIError ? 422 : error.status || 503;
    const code = status === 422 ? 'schema_invalid' : error.code || 'dispatch_unavailable';
    if (code === 'admission_busy') res.setHeader('Retry-After', '1');
    return ctx.json(res, status, { schemaVersion: 1, code, reasons: [{ code, resource: null, retryAtMs: null }],
      retryable: status === 429 || status === 503 });
  }
}

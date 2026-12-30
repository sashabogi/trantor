import { createHash } from 'node:crypto';
import { measureSync } from '../hub-diagnostics.mjs';
import { setImmediate } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { WorkCardSchema } from './schemas.mjs';
import { canonicalHash } from './snapshot.mjs';
import { loadRegistry, registryHash } from '../canary/registry.mjs';

export function currentRegistryHash() {
  try { return registryHash(loadRegistry()); }
  catch (error) {
    if (error.code === 'ENOENT') return 'unregistered';
    throw error;
  }
}

function closedAt(task) {
  const closed = (task.history || []).filter(entry => entry.to === 'done').at(-1);
  return closed?.ts ?? null;
}

const drillInput = z.string().min(1).refine(value => value.trim().length > 0);
const sourceRevisionInput = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

function projectCard(task, tasks, featureRegistryHash, shadow) {
  if (task.status !== 'todo') return null;
  const parsedDrill = drillInput.safeParse(task.extra?.drill);
  if (!parsedDrill.success) return null;
  const deps = (task.deps || []).map(id => tasks.get(Number(id)));
  if (deps.some(dep => !dep || dep.project !== task.project || dep.status !== 'done')) return null;
  const closeTimes = deps.map(closedAt);
  if (closeTimes.some(time => time == null)) return null;
  const drill = parsedDrill.data;
  const row = {
    project: task.project, card: Number(task.id), revision: 0,
    kind: task.extra.kind || 'unknown', difficulty: task.difficulty,
    subsystem: task.extra.subsystem || 'unknown', size: { easy: 's', medium: 'm', hard: 'l' }[task.difficulty],
    deps: deps.map(dep => ({ project: dep.project, card: Number(dep.id) })), depsBasis: 'board',
    resources: shadow ? [{ repoId: task.project, kind: 'tree', key: '.', mode: 'write' }] : [],
    needs: [], features: [], effectClass: 'workspace', artifactKind: 'commit',
    drillSpecId: `board:${task.project}#${task.id}:${createHash('sha256').update(drill).digest('hex').slice(0, 16)}`,
    featureRegistryHash, drill, readySinceMs: deps.length ? Math.max(...closeTimes) : Number(task.created), pin: null,
  };
  const parsed = WorkCardSchema.safeParse(row);
  return parsed.success ? parsed.data : null;
}

export const BOARD_TASKS_SQL = `SELECT id,project,status,difficulty,created,deps,history,
  jsonb_build_object('drill',extra->'drill','kind',extra->'kind',
    'subsystem',extra->'subsystem','revision',extra->'revision') AS extra
  FROM tasks WHERE org_id=$1 AND project=ANY($2::text[]) AND status='todo'`;

export async function boardChangeVersion(client, orgId, lock = false) {
  return (await client.query(`SELECT revision FROM dispatcher_board_changes WHERE org_id=$1${lock ? ' FOR UPDATE' : ''}`, [orgId])).rows[0]?.revision ?? '0';
}

export async function prepareBoardProjection(client, orgId, policy, { featureRegistryHash = currentRegistryHash(), diagnostics } = {}) {
  const projects = Object.entries(policy.modeByProject).filter(([, mode]) => mode === 'shadow' || mode === 'admit').map(([project]) => project);
  if (!projects.length) return { updates: [], removals: [] };
  diagnostics?.recordStep("dispatcher.board.read");
  const tasks = (await client.query(BOARD_TASKS_SQL, [orgId, projects])).rows;
  const depIds = [...new Set(tasks.flatMap(task => task.deps || []).map(Number).filter(Number.isSafeInteger))];
  // Dependency readiness needs the last done time, never the toasted note payload.
  const deps = depIds.length ? (await client.query(`SELECT id,project,status,
    (SELECT entry->'ts' FROM jsonb_array_elements(COALESCE(NULLIF(history,'null'::jsonb),'[]'::jsonb)) WITH ORDINALITY AS h(entry,n)
      WHERE entry->>'to'='done' ORDER BY n DESC LIMIT 1) AS closed_at
    FROM tasks WHERE org_id=$1 AND id=ANY($2::bigint[])`, [orgId, depIds])).rows : [];
  const byId = new Map(deps.map(task => [Number(task.id), { ...task, history: [{ to: 'done', ts: task.closed_at }] }]));
  const records = (await client.query('SELECT * FROM dispatcher_cards WHERE org_id=$1 AND project=ANY($2::text[])', [orgId, projects])).rows;
  const existing = new Map(records.map(record => [Number(record.card), record]));
  const revisions = (await client.query('SELECT * FROM dispatcher_board_revisions WHERE org_id=$1 AND project=ANY($2::text[]) AND card=ANY($3::bigint[])', [orgId, projects, tasks.map(task => task.id)])).rows;
  const prior = new Map(revisions.map(record => [Number(record.card), record]));
  const retained = new Set();
  const updates = [];
  for (let offset = 0; offset < tasks.length; offset += 100) {
    const batch = measureSync(diagnostics, "dispatcher.board.project", () => {
      const updates = [];
      for (const task of tasks.slice(offset, offset + 100)) {
        const id = Number(task.id);
        const managed = existing.get(id);
        if (managed && managed.row.depsBasis !== 'board') continue;
        const card = projectCard(task, byId, featureRegistryHash, policy.modeByProject[task.project] === 'shadow');
        if (!card) continue;
        retained.add(id);
        const contentHash = canonicalHash(card);
        const previous = prior.get(id);
        const revision = sourceRevisionInput.safeParse(task.extra?.revision);
        const sourceRevision = Math.max(task.history?.length || 0, revision.success ? revision.data : 0);
        card.revision = Math.max(sourceRevision, previous ? Number(previous.revision) + (previous.content_hash === contentHash ? 0 : 1) : 0);
        if (managed && (isDeepStrictEqual(managed.row, card) || canonicalHash(managed.row) === canonicalHash(card))) continue;
        updates.push({ task, id, card, contentHash });
      }
      return updates;
    });
    updates.push(...batch);
    if (offset + 100 < tasks.length) await setImmediate();
  }
  return { updates, removals: records.filter(record => record.row.depsBasis === 'board' && !retained.has(Number(record.card))) };
}

export async function applyBoardProjection(client, orgId, { updates, removals }, diagnostics) {
  diagnostics?.recordStep("dispatcher.board.write");
  // One round trip per batch, including the initial projection of a large board.
  for (let offset = 0; offset < updates.length; offset += 100) {
    const batch = updates.slice(offset, offset + 100).map(({ task, id, card, contentHash }) =>
      ({ project: task.project, card: id, revision: card.revision, content_hash: contentHash, ready_since_ms: card.readySinceMs, row: card }));
    const data = JSON.stringify(batch);
    await client.query(`INSERT INTO dispatcher_board_revisions
      SELECT $1,project,card,revision,content_hash FROM jsonb_to_recordset($2::jsonb)
        AS x(project text,card bigint,revision bigint,content_hash text)
      ON CONFLICT(org_id,project,card) DO UPDATE SET revision=EXCLUDED.revision,content_hash=EXCLUDED.content_hash`, [orgId, data]);
    await client.query(`INSERT INTO dispatcher_cards
      SELECT $1,project,card,revision,'todo',ready_since_ms,row FROM jsonb_to_recordset($2::jsonb)
        AS x(project text,card bigint,revision bigint,ready_since_ms bigint,row jsonb)
      ON CONFLICT(org_id,project,card) DO UPDATE SET revision=EXCLUDED.revision,status='todo',ready_since_ms=EXCLUDED.ready_since_ms,row=EXCLUDED.row`, [orgId, data]);
  }
  if (removals.length) {
    const data = JSON.stringify(removals.map(({ project, card }) => ({ project, card })));
    await client.query(`DELETE FROM dispatcher_cards c USING jsonb_to_recordset($2::jsonb) AS x(project text,card bigint)
      WHERE c.org_id=$1 AND c.project=x.project AND c.card=x.card`, [orgId, data]);
    await client.query(`UPDATE dispatcher_board_revisions r SET revision=r.revision+1,content_hash='removed'
      FROM jsonb_to_recordset($2::jsonb) AS x(project text,card bigint)
      WHERE r.org_id=$1 AND r.project=x.project AND r.card=x.card`, [orgId, data]);
  }
  const changed = updates.length + removals.length;
  if (changed) await client.query('UPDATE dispatcher_authority_state SET revision=revision+1 WHERE org_id=$1', [orgId]);
  return changed;
}

export async function projectBoardCards(client, orgId, policy, options = {}) {
  return applyBoardProjection(client, orgId, await prepareBoardProjection(client, orgId, policy, options), options.diagnostics);
}

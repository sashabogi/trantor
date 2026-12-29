import { createHash } from 'node:crypto';
import { measureSync } from '../hub-diagnostics.mjs';
import { setImmediate } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { WorkCardSchema } from './schemas.mjs';
import { canonicalHash } from './snapshot.mjs';
import { loadRegistry, registryHash } from '../canary/registry.mjs';

function currentRegistryHash() {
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

export async function projectBoardCards(client, orgId, policy, { featureRegistryHash = currentRegistryHash(), diagnostics } = {}) {
  const projects = Object.entries(policy.modeByProject).filter(([, mode]) => mode === 'shadow' || mode === 'admit').map(([project]) => project);
  if (!projects.length) return 0;
  diagnostics?.recordStep("dispatcher.board.read");
  const tasks = (await client.query(`SELECT id,project,status,difficulty,created,deps,history,
    jsonb_build_object('drill',extra->'drill','kind',extra->'kind',
      'subsystem',extra->'subsystem','revision',extra->'revision') AS extra
    FROM tasks WHERE org_id=$1 AND project=ANY($2::text[])`, [orgId, projects])).rows;
  const byId = new Map(tasks.map(task => [Number(task.id), task]));
  const records = (await client.query('SELECT * FROM dispatcher_cards WHERE org_id=$1 AND project=ANY($2::text[])', [orgId, projects])).rows;
  const existing = new Map(records.map(record => [Number(record.card), record]));
  const revisions = (await client.query('SELECT * FROM dispatcher_board_revisions WHERE org_id=$1 AND project=ANY($2::text[])', [orgId, projects])).rows;
  const prior = new Map(revisions.map(record => [Number(record.card), record]));
  const retained = new Set();
  let changed = 0;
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
  for (const { task, id, card, contentHash } of updates) {
    diagnostics?.recordStep("dispatcher.board.write");
    await client.query(`INSERT INTO dispatcher_board_revisions VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(org_id,project,card) DO UPDATE SET revision=EXCLUDED.revision,content_hash=EXCLUDED.content_hash`,
    [orgId, task.project, id, card.revision, contentHash]);
    await client.query(`INSERT INTO dispatcher_cards VALUES($1,$2,$3,$4,'todo',$5,$6)
      ON CONFLICT(org_id,project,card) DO UPDATE SET revision=EXCLUDED.revision,status='todo',ready_since_ms=EXCLUDED.ready_since_ms,row=EXCLUDED.row`,
    [orgId, task.project, id, card.revision, card.readySinceMs, card]);
    changed++;
  }
  for (const record of records) {
    if (record.row.depsBasis !== 'board' || retained.has(Number(record.card))) continue;
    await client.query('DELETE FROM dispatcher_cards WHERE org_id=$1 AND project=$2 AND card=$3', [orgId, record.project, record.card]);
    await client.query(`UPDATE dispatcher_board_revisions SET revision=revision+1,content_hash='removed'
      WHERE org_id=$1 AND project=$2 AND card=$3`, [orgId, record.project, record.card]);
    changed++;
  }
  if (changed) await client.query('UPDATE dispatcher_authority_state SET revision=revision+1 WHERE org_id=$1', [orgId]);
  return changed;
}

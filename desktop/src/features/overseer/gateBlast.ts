// #7971: the gate's card is the #<id> its claim cites, else the opening session's newest
// doing/testing card whose log carries a blast line; no join, no line, never a guessed one.
import type { HubClient } from "../../shared/api/client";
import { loadTasks } from "../../shared/tasks";
import { blastFromLog, claimCardId, fallbackCandidates, type BlastNote } from "../code/reviewTier";

export type GateBlast = { card: number; note: BlastNote };
const FALLBACK_CARDS_MAX = 5;

export async function resolveGateBlast(client: HubClient, gate: { claim?: string; by?: string; project?: string }): Promise<GateBlast | null> {
  const cited = claimCardId(gate.claim ?? "");
  const ids = cited !== null
    ? [cited]
    : await loadTasks(client, gate.project).then(cards => fallbackCandidates(gate.by ?? "", gate.project ?? "", cards).map(c => c.id)).catch((): number[] => []);
  for (const id of ids.slice(0, FALLBACK_CARDS_MAX)) {
    const task = await client.card(id).then(r => r.task).catch(() => null);
    const note = task?.log ? blastFromLog(task.log) : null;
    if (note) return { card: id, note };
  }
  return null;
}

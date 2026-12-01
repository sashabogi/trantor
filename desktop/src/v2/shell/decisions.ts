// #14590: the ONE count of what waits on the operator, per project. Questions, proposals and held
// edits come from the Inbox's own model, so the lens-row button, the rail badges, the bell and the
// Inbox can never disagree. Stale questions are the Inbox's "safe to clear" group, not decisions.
import { useMemo } from "react";
import type { HubClient } from "../../shared/api/client";
import { useTasks } from "../../shared/tasks";
import { useInboxData } from "../screens/Inbox/useInboxData";
import { isStale, makeInboxItems, type InboxItem } from "../screens/Inbox/model";

/** Decisions per project name; items with no project are left out of every project's count. */
export function decisionsByProject(items: InboxItem[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    if (isStale(item) || !item.project) continue;
    counts[item.project] = (counts[item.project] ?? 0) + 1;
  }
  return counts;
}

function useDecisionItems(client: HubClient): InboxItem[] {
  const data = useInboxData(client);
  const cards = useTasks(client);
  return useMemo(() => makeInboxItems({
    messages: data.messages, proposals: data.proposals, holds: data.holds, peers: data.peers, cards,
  }).filter(item => !isStale(item)), [data.messages, data.proposals, data.holds, data.peers, cards]);
}

/** Decisions for many projects at once (the rail). Pass `projects` to get a zero for each name. */
export function useDecisionCounts(client: HubClient, projects?: readonly string[]): Record<string, number> {
  const items = useDecisionItems(client);
  return useMemo(() => {
    const counts = decisionsByProject(items);
    if (!projects) return counts;
    return Object.fromEntries(projects.map(p => [p, counts[p] ?? 0]));
  }, [items, projects]);
}

/** One project's decisions: the count and the items behind it. */
export function useProjectDecisions(client: HubClient, project: string): { count: number; items: InboxItem[] } {
  const all = useDecisionItems(client);
  return useMemo(() => {
    const items = all.filter(item => item.project === project);
    return { count: items.length, items };
  }, [all, project]);
}

/** Every decision across the hub, for the bell. */
export function useDecisionTotal(client: HubClient): number {
  return useDecisionItems(client).length;
}

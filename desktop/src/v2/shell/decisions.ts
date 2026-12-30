// #14590: the ONE count of what waits on the operator, per project. Questions, proposals and held
// edits come from the Inbox's own model, so the lens-row button, the rail badges, the bell and the
// Inbox can never disagree (#14060: the Inbox rail badge too). Stale or answered questions are the Inbox's "safe to clear" group, not decisions.
import { useEffect, useMemo, useState } from "react";
import type { HubClient } from "../../shared/api/client";
import { onSeenChange } from "../../shared/seen";
import { useTasks } from "../../shared/tasks";
import { inboxFromReading } from "../../features/inbox/needsYouAdapter";
import { useInboxData } from "../screens/Inbox/useInboxData";
import { waitsOnYou, type InboxItem } from "../screens/Inbox/model";

/** Decisions per project name; items with no project are left out of every project's count. */
export function decisionsByProject(items: InboxItem[]) {
  const counts: Record<string, number> = {};
  for (const item of items) {
    if (!waitsOnYou(item) || !item.project) continue;
    counts[item.project] = (counts[item.project] ?? 0) + 1;
  }
  return counts;
}

function useDecisionReading(client: HubClient): { known: boolean; items: InboxItem[] } {
  const data = useInboxData(client, false);
  const cards = useTasks(client);
  // An answer recorded anywhere drops the question from every count at once.
  const [answers, bump] = useState(0);
  useEffect(() => onSeenChange(() => bump(n => n + 1)), []);
  return useMemo(() => ({ known: data.loaded, items: data.loaded ? inboxFromReading(data.view, {
    intake: data.intake, filings: data.filings, messages: data.messages, proposals: data.proposals, holds: data.holds, peers: data.peers, cards,
  }).filter(item => waitsOnYou(item)) : [] }), [data.loaded, data.view, data.intake, data.filings, data.messages, data.proposals, data.holds, data.peers, cards, answers]);
}
export const useDecisionItems = (client: HubClient): InboxItem[] => useDecisionReading(client).items;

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

/** Share one inbox subscription. Unassigned decisions still contribute to the bell. */
export function useShellDecisions(client: HubClient) {
  const { known, items } = useDecisionReading(client);
  return useMemo(() => {
    const counts = decisionsByProject(items);
    // Zero is an answer only once the hub has given one.
    return { needsYou: items.length, needsYouKnown: known, decisionsFor: (project: string) => counts[project] ?? 0 };
  }, [known, items]);
}

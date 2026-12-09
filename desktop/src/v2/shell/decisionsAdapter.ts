// One "how many decisions wait on the human in this project" for the palette and the rail: the
// shared per-project count from #14590 (questions, proposals and held edits), as a lookup function.
import { useCallback } from "react";
import type { HubClient } from "../../shared/api/client";
import { useDecisionCounts } from "./decisions";

export type DecisionsFor = (project: string) => number;

export function useDecisionsFor(client: HubClient): DecisionsFor {
  const counts = useDecisionCounts(client);
  return useCallback((project: string) => counts[project] ?? 0, [counts]);
}

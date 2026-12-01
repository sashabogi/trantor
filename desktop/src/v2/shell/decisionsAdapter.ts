// #14592: the palette's one seam for "how many decisions wait on the human in this project".
// For now it counts what the hub already lists as pending (proposals and file holds). Swap the body of
// useDecisionsFor for the shared per-project count (#14590) and nothing else in the palette changes.
import { useCallback } from "react";
import type { FileHold, HubClient, Proposal } from "../../shared/api/client";
import { usePendingHolds } from "../../shared/FileHolds";
import { usePendingProposals } from "../../shared/Proposals";

export type DecisionsFor = (project: string) => number;

export function countDecisions(project: string, proposals: Proposal[], holds: FileHold[]): number {
  return proposals.filter(p => p.project === project && p.status === "pending").length
    + holds.filter(h => h.project === project && h.status === "pending").length;
}

export function useDecisionsFor(client: HubClient): DecisionsFor {
  const proposals = usePendingProposals(client);
  const holds = usePendingHolds(client);
  return useCallback((project: string) => countDecisions(project, proposals, holds), [proposals, holds]);
}

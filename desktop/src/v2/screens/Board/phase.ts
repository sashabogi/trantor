// #14268: current work follows card activity, independent of phase ordering. Moved from the header band (#14590).
import { useCallback, useEffect, useState } from "react";
import type { HubClient, PhaseCard, ProjectPhase, ProjectPhases } from "../../../shared/api/client";

const CLOSED = new Set(["done", "archived", "cancelled", "rejected"]);
const priority = (card: PhaseCard) => card.status === "doing" ? 3 : card.status === "testing" ? 2 : card.status === "todo" ? 1 : 0;
const activity = (card: PhaseCard) => Math.max(card.updated ?? 0, card.ts ?? 0);

export function phaseProgress(phases: ProjectPhase[]) {
  const populated = phases.map(phase => ({ phase, cards: [...phase.crew, ...phase.orchestrators] })).filter(p => p.cards.length);
  const open = populated.flatMap(group => group.cards.filter(c => !CLOSED.has(c.status)).map(card => ({ group, card })))
    .sort((a, b) => priority(b.card) - priority(a.card) || activity(b.card) - activity(a.card));
  const recent = [...populated].sort((a, b) => Math.max(...b.cards.map(activity)) - Math.max(...a.cards.map(activity)));
  const current = open[0]?.group ?? recent[0];
  if (!current) return null;
  const done = current.cards.filter(c => CLOSED.has(c.status)).length;
  const openCards = current.cards.filter(c => !CLOSED.has(c.status));
  // #14268: a derived "Setup N" bucket name means nothing to a person, so name the phase by its latest open card.
  const latest = [...openCards].sort((a, b) => activity(b) - activity(a))[0];
  const goal = current.phase.goal || (/^Setup \d+$/.test(current.phase.key) && latest ? latest.title : current.phase.key);
  return { goal, done, total: current.cards.length,
    fraction: done / current.cards.length, open: current.cards.filter(c => !CLOSED.has(c.status)).slice(0, 3) };
}

/** The project's phases, refreshed every 30 seconds; a failed read keeps the last good one. */
export function usePhases(client: HubClient, project: string): ProjectPhases | null {
  const [phases, setPhases] = useState<ProjectPhases | null>(null);
  const read = useCallback(() => client.phases(project), [client, project]);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    setPhases(null);
    const load = async () => {
      try { const next = await read(); if (active) setPhases(next); } catch { /* keep the last sample */ }
      if (active) timer = setTimeout(load, 30_000);
    };
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [read]);
  return phases;
}

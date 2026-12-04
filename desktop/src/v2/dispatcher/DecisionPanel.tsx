// #14675 (Dispatcher B8): one planner Decision (B0 DecisionSchema) as the operator reads it:
// who got each card and why, the runners-up, and what is waiting on what.

export type DecisionCandidate = { id: string; provider: string; model: string; effort: string; harness: string; machine: string };
export type DecisionScore = DecisionCandidate & { expectedMs: number | null; qualityProbabilityPpm: number | null; rank: number; sampleCount: number };
export type DecisionAssignment = {
  project: string; card: number; candidate: DecisionCandidate | null; eligible: DecisionScore[];
  excluded: { candidateId: string; reasons: string[] }[]; expectedMs: number | null; reason: string; exploration: boolean;
};
/** The B0 DecisionSchema fields this panel reads. */
export type Decision = {
  id: string; mode: "shadow" | "admit"; feasible: boolean; assignments: DecisionAssignment[];
  waiting: { project: string; card: number; reasons: string[] }[]; explanation: string[];
};

export function formatMs(ms: number | null): string {
  if (ms === null) return "unknown";
  const min = Math.round(ms / 60_000);
  return min < 60 ? `${min}m` : `${Math.floor(min / 60)}h${String(min % 60).padStart(2, "0")}`;
}

export function candidateLabel(c: DecisionCandidate): string {
  return `${c.model} ${c.effort} · ${c.harness}@${c.machine}`;
}

export function DecisionPanel({ decision }: { decision: Decision | null }) {
  if (!decision) return <section aria-label="Decision" className="px-2 py-1.5 text-v2-small text-[var(--v2-muted)]">No planner decision yet.</section>;
  return (
    <section aria-label="Decision" className="flex flex-col gap-1 px-2 py-1.5 text-v2-small">
      <div className="text-[var(--v2-muted)]">
        {decision.mode === "shadow" ? "Shadow plan (advice only)" : "Admission plan"}{decision.feasible ? "" : ", not feasible"}
      </div>
      {decision.assignments.map(a => (
        <div key={`${a.project}#${a.card}`}>
          <div className="font-medium text-[var(--v2-text)]">
            {a.project} #{a.card} → {a.candidate ? candidateLabel(a.candidate) : "no candidate"}{a.exploration && <span className="text-[var(--v2-muted)]"> (exploration)</span>}
          </div>
          <div className="text-[var(--v2-muted)]">{a.reason} · expected {formatMs(a.expectedMs)}</div>
          {a.eligible.filter(s => s.id !== a.candidate?.id).slice(0, 2).map(s => (
            <div key={s.id} className="v2-mono truncate text-[var(--v2-muted)]">#{s.rank} {candidateLabel(s)} · {formatMs(s.expectedMs)} · n={s.sampleCount}</div>
          ))}
        </div>
      ))}
      {decision.waiting.map(w => (
        <div key={`${w.project}#${w.card}`} className="text-[var(--v2-warn)]">{w.project} #{w.card} waits: {w.reasons.join(", ")}</div>
      ))}
      {decision.explanation.map((line, i) => <div key={i} className="text-[var(--v2-muted)]">{line}</div>)}
    </section>
  );
}

// #14590: the current phase and its progress, at the top of the Board where planning lives.
import type { ProjectPhases } from "../../../shared/api/client";
import { phaseProgress } from "./phase";

const CIRCUMFERENCE = 2 * Math.PI * 14;

export function PhaseStrip({ data }: { data: ProjectPhases | null }) {
  const progress = phaseProgress(data?.phases ?? []);
  if (!progress) return null;
  return (
    <div aria-label="Current phase" className="flex shrink-0 items-center gap-3 px-5 pb-2 pt-3">
      <svg width="30" height="30" viewBox="0 0 36 36" className="shrink-0" aria-hidden="true">
        <circle cx="18" cy="18" r="14" fill="none" stroke="var(--v2-track)" strokeWidth="4" />
        <circle data-fraction={progress.fraction} cx="18" cy="18" r="14" fill="none" stroke="var(--v2-accent)" strokeWidth="4"
          strokeDasharray={`${CIRCUMFERENCE} ${CIRCUMFERENCE}`} strokeDashoffset={CIRCUMFERENCE * (1 - progress.fraction)} transform="rotate(-90 18 18)" />
      </svg>
      <div className="min-w-0">
        <div className="text-v2-small text-[var(--v2-muted)]">Phase goal · {progress.done} of {progress.total}</div>
        <div className="truncate text-v2-base font-medium" title={progress.goal}>{progress.goal}</div>
      </div>
    </div>
  );
}

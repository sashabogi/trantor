import { Icon as UIIcon } from "./Icon";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { LoaderCircle } from "lucide-react";
import { useAppearance } from "./appearance";
import { Button } from "./Button";

export function Spinner({ label = "Loading…" }: { label?: string }) {
  const appearance = useAppearance();
  return <span className="inline-flex items-center gap-2 text-v2-base text-[var(--v2-muted)]">
    <UIIcon icon={LoaderCircle} size={16} aria-hidden className={appearance.motionEnabled && !appearance.hidden ? "animate-spin" : undefined} />
    <span>{label}</span>
  </span>;
}

export function useLoadingState(loading: boolean) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    setElapsed(0);
    if (!loading) return;
    const start = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [loading]);
  const seconds = loading ? elapsed : 0;
  return { elapsed: seconds, phase: !loading ? "idle" : seconds < 1 ? "pending" : seconds < 3 ? "loading" : seconds < 10 ? "working" : "extended" } as const;
}

export type LoadingStateProps = {
  loading: boolean; label: string; children?: ReactNode; skeleton?: ReactNode;
  step?: string; progress?: { value: number; max: number }; onCancel?: () => void;
  backgroundAction?: ReactNode; stale?: boolean; completionLabel?: string; announce?: boolean;
};
/** Keep this region mounted across the request; elapsed time never implies failure or percentage. */
export function LoadingState({ loading, label, children, skeleton, step, progress, onCancel, backgroundAction, stale,
  completionLabel = "Loading finished", announce = true }: LoadingStateProps) {
  const { phase, elapsed } = useLoadingState(loading);
  const wasLoading = useRef(loading);
  const [completion, setCompletion] = useState("");
  useEffect(() => {
    if (loading) setCompletion("");
    else if (wasLoading.current) setCompletion(completionLabel);
    wasLoading.current = loading;
  }, [loading, completionLabel]);
  const visible = loading && phase !== "pending";
  const measured = progress && Number.isFinite(progress.value) && Number.isFinite(progress.max) && progress.max > 0 && progress.value >= 0 && progress.value <= progress.max;
  const showProgress = visible && phase !== "loading" && measured;
  return <div data-loading-phase={phase} aria-busy={loading || undefined}>
    {children}
    {loading && stale && <p className="text-v2-body text-[var(--v2-muted)]">Showing last known data while refreshing.</p>}
    <div role={announce ? "status" : undefined} aria-live={announce ? "polite" : "off"} aria-atomic="true">
      {visible ? <div className="flex flex-col gap-2 py-2">
        {showProgress ? <span className="text-v2-base text-[var(--v2-muted)]">{label}</span> : skeleton && !children ? <><div aria-hidden>{skeleton}</div><span className="text-v2-base text-[var(--v2-muted)]">{label}</span></> : <Spinner label={label} />}
        {phase !== "loading" && step && <span className="text-v2-base text-[var(--v2-muted)]">{step}</span>}
        {showProgress && <label className="text-v2-body text-[var(--v2-muted)]">{progress.value} of {progress.max}
          <progress aria-label={label} value={progress.value} max={progress.max} className="block w-full" /></label>}
      </div> : <span className="sr-only">{loading ? "" : completion}</span>}
    </div>
    {phase === "extended" && <div className="flex flex-wrap items-center gap-2 text-v2-base text-[var(--v2-muted)]">
      <span>{elapsed}s elapsed</span>{onCancel && <Button onClick={onCancel}>Cancel</Button>}{backgroundAction}
    </div>}
  </div>;
}

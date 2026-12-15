import { Icon as UIIcon } from "./Icon";
import { CircleX } from "lucide-react";
import { Button } from "./Button";
import type { StateAction } from "./EmptyState";

export function ErrorState({ title, detail, action, onRetry, stale = false, announce = true }: {
  title: string; detail?: string; action?: StateAction; onRetry?: () => void; stale?: boolean; announce?: boolean;
}) {
  const recovery = action ?? (onRetry ? { label: "Retry", onClick: onRetry } : undefined);
  return <div role={announce ? "alert" : undefined} className="flex items-start gap-2 p-4 text-v2-base text-[var(--v2-bad)]">
    <UIIcon icon={CircleX} size={20} aria-hidden className="shrink-0" />
    <div className="flex min-w-0 flex-col items-start gap-2">
      <p className="m-0 font-medium">{title}</p>
      {detail && <p className="m-0 text-[var(--v2-text-2)]">{detail}</p>}
      {stale && <p className="m-0 text-[var(--v2-text-2)]">Showing last known data.</p>}
      {recovery && <Button onClick={recovery.onClick}>{recovery.label}</Button>}
    </div>
  </div>;
}

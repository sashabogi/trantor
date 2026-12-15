import { Icon as UIIcon } from "./Icon";
import { Check } from "lucide-react";
import { useId, type ComponentPropsWithoutRef } from "react";
import "./appearance.css";

export type CheckboxProps = Omit<ComponentPropsWithoutRef<"input">, "type" | "size"> & { label?: string; disabledReason?: string | null };

export function Checkbox({ className = "", label, disabledReason, disabled, ...props }: CheckboxProps) {
  const reason = useId();
  return <>
    <label className={`v2-control inline-flex items-center gap-2 text-v2-body text-[var(--v2-text)] ${className}`}>
      <span className="relative inline-flex min-h-7 min-w-7 items-center justify-center">
        <input {...props} type="checkbox" disabled={disabled || !!disabledReason}
          aria-describedby={[props["aria-describedby"], disabledReason ? reason : undefined].filter(Boolean).join(" ") || undefined}
          className="v2-control peer m-0 h-7 w-7 appearance-none rounded-sm border border-[var(--v2-control-edge)] bg-[var(--v2-panel-2)] checked:border-[var(--v2-accent-text)] checked:bg-[var(--v2-accent-solid)]" />
        <UIIcon icon={Check} aria-hidden className="pointer-events-none absolute h-4 w-4 text-[var(--v2-on-accent)] opacity-0 peer-checked:opacity-100"  />
      </span>{label}
    </label>
    {disabledReason && <span id={reason} className="v2-disabled-reason text-v2-small text-[var(--v2-muted)]">{disabledReason}</span>}
  </>;
}

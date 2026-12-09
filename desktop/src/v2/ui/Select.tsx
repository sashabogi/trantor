import { useId, type ComponentPropsWithoutRef } from "react";
import type { ControlSize } from "./Button";
import "./appearance.css";

export type SelectProps = ComponentPropsWithoutRef<"select"> & { label?: string; disabledReason?: string | null; controlSize?: ControlSize };

export function Select({ className = "", children, label, id, disabledReason, disabled, controlSize = "md", ...props }: SelectProps) {
  const generatedId = useId();
  const reason = useId();
  const fieldId = id ?? generatedId;
  return <>
    {label && <label htmlFor={fieldId} className="text-v2-body text-[var(--v2-text)]">{label}</label>}
    <select {...props} id={fieldId} disabled={disabled || !!disabledReason} data-size={controlSize}
      aria-describedby={[props["aria-describedby"], disabledReason ? reason : undefined].filter(Boolean).join(" ") || undefined}
      className={`v2-control cursor-pointer rounded-lg border border-[var(--v2-control-edge)] bg-[var(--v2-panel-2)] px-2 text-v2-body text-[var(--v2-text)] ${className}`}>
      {children}
    </select>
    {disabledReason && <span id={reason} className="v2-disabled-reason text-v2-small text-[var(--v2-muted)]">{disabledReason}</span>}
  </>;
}

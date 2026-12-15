import { useId } from "react";
import "./appearance.css";

export type ToggleProps = {
  label: string;
  labelledBy?: string;
  on: boolean;
  disabled?: boolean;
  disabledReason?: string | null;
  title?: string;
  onToggle: () => void;
};

export function Toggle({ label, labelledBy, on, disabled = false, disabledReason, title, onToggle }: ToggleProps) {
  const reason = useId();
  return <div className="flex shrink-0 flex-wrap items-center gap-2">
    <button type="button" role="switch" aria-checked={on} aria-label={label} aria-labelledby={labelledBy} title={title}
      aria-describedby={disabledReason ? reason : undefined} disabled={disabled || !!disabledReason} onClick={onToggle}
      className="v2-control v2-switch inline-flex items-center gap-2 rounded-lg border-0 bg-transparent px-1 text-v2-body text-[var(--v2-text)]">
      {!labelledBy && <span>{label}</span>}
      <span aria-hidden className="relative inline-flex h-5 w-9 shrink-0 rounded-full border border-[var(--v2-control-edge)]"
        style={{ background: on ? "var(--v2-accent-solid)" : "var(--v2-track)" }}>
        <span className="absolute top-px h-4 w-4 rounded-full bg-[var(--v2-knob)]" style={{ left: on ? 17 : 1 }} />
      </span>
      <span data-switch-state>{on ? "On" : "Off"}</span>
    </button>
    {disabledReason && <span id={reason} className="v2-disabled-reason text-v2-small text-[var(--v2-muted)]">{disabledReason}</span>}
  </div>;
}

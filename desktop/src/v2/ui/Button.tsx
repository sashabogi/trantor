import { useEffect, useId, useRef, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "./Tooltip";
import "./appearance.css";

export type ControlSize = "sm" | "md" | "lg";
export type ButtonVariant = "primary" | "secondary" | "quiet" | "danger" | "danger-confirm" | "ghost";
export type DisabledReasonPlacement = "inline" | "tooltip";

const VARIANT = {
  primary: "bg-[var(--v2-accent-solid)] text-[var(--v2-on-accent)] border-[var(--v2-accent-text)] hover:bg-[var(--v2-accent-solid-hover)] active:bg-[var(--v2-accent-solid-pressed)]",
  secondary: "bg-[var(--v2-panel-2)] text-[var(--v2-text)] border-[var(--v2-control-edge)] hover:bg-[var(--v2-raised)]",
  quiet: "bg-transparent text-[var(--v2-text-2)] border-transparent hover:bg-[var(--v2-raised)]",
  danger: "bg-transparent text-[var(--v2-danger-text)] border-[var(--v2-danger-text)] hover:bg-[var(--v2-bad-soft)]",
  "danger-confirm": "bg-[var(--v2-danger-solid)] text-[var(--v2-on-accent)] border-[var(--v2-danger-text)] hover:bg-[var(--v2-danger-hover)] active:bg-[var(--v2-danger-pressed)]",
} as const;

export type ButtonProps = ComponentPropsWithoutRef<"button"> & {
  /** @deprecated ghost is an alias for secondary. */
  variant?: ButtonVariant;
  size?: ControlSize;
  icon?: ReactNode;
  disabledReason?: string | null;
  disabledReasonPlacement?: DisabledReasonPlacement;
  busy?: boolean;
  busyLabel?: string;
  children: ReactNode;
};

export function Button({ variant = "secondary", size = "md", icon, disabledReason, disabledReasonPlacement = "inline",
  disabled, busy, busyLabel = "Working…", children, className = "", title, type = "button", onClick, onKeyDown, ...rest }: ButtonProps) {
  const reasonId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const canBeBusy = busy !== undefined;
  const isBusy = busy ?? false;
  const unavailable = disabled || !!disabledReason;
  const intent = variant === "ghost" ? "secondary" : variant;
  const tooltipText = disabledReason ?? title ?? "";
  // An implicit Enter submit must not bypass the busy submit button's click guard.
  useEffect(() => {
    const form = button.current?.form;
    if (!isBusy || type !== "submit" || !form) return;
    const block = (event: SubmitEvent) => {
      if (!event.submitter || event.submitter === button.current) { event.preventDefault(); event.stopImmediatePropagation(); }
    };
    form.addEventListener("submit", block, true);
    return () => form.removeEventListener("submit", block, true);
  }, [isBusy, type]);
  const control = (
    <button {...rest} ref={button} type={type} disabled={unavailable} aria-disabled={unavailable || isBusy || undefined}
      aria-busy={isBusy || undefined} aria-describedby={[rest["aria-describedby"], disabledReason ? reasonId : undefined].filter(Boolean).join(" ") || undefined}
      title={disabledReason ?? title} data-variant={intent} data-size={size}
      onClick={event => { if (isBusy || unavailable) { event.preventDefault(); event.stopPropagation(); return; } onClick?.(event); }}
      onKeyDown={event => { if (isBusy && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); return; } onKeyDown?.(event); }}
      className={`v2-control inline-flex items-center justify-center gap-2 rounded-lg border px-3 text-v2-body font-medium ${VARIANT[intent]} ${className}`}>
      {icon && <span aria-hidden className="inline-flex shrink-0">{icon}</span>}
      <span className="inline-grid min-w-0">
        <span className="col-start-1 row-start-1 min-w-0" style={{ visibility: isBusy ? "hidden" : undefined }} aria-hidden={isBusy || undefined}>{children}</span>
        {canBeBusy && <span className="v2-button-reserve col-start-1 row-start-1 h-0 min-w-0 overflow-hidden whitespace-nowrap" aria-hidden data-busy-label={busyLabel} />}
        {isBusy && <span className="col-start-1 row-start-1 truncate">{busyLabel}</span>}
      </span>
    </button>
  );
  const portalHost = globalThis.document?.body ?? null;
  return <>
    {disabledReasonPlacement === "tooltip" ? <Tooltip content={tooltipText}>{control}</Tooltip> : control}
    {disabledReason && disabledReasonPlacement === "inline" && (
      <span id={reasonId} className="v2-disabled-reason text-v2-small text-[var(--v2-muted)]">{disabledReason}</span>
    )}
    {disabledReason && disabledReasonPlacement === "tooltip" && (
      portalHost
        ? createPortal(<span id={reasonId} className="sr-only">{disabledReason}</span>, portalHost)
        : <span id={reasonId} className="sr-only">{disabledReason}</span>
    )}
  </>;
}

import { useId, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { Tooltip } from "./Tooltip";

export type IconButtonProps = Omit<ComponentPropsWithoutRef<"button">, "aria-label" | "title" | "children"> & {
  /** Accessible name, required: an icon alone says nothing to a screen reader. */
  label: string;
  /** Hover text, required: what the click does. */
  title: string;
  children: ReactNode;
  /** Legacy numeric sizes normalize to the 24/28px targets. */
  size?: number | "sm" | "md";
  shortcut?: string;
  disabledReason?: string | null;
  variant?: "outline" | "plain";
  round?: boolean;
  /** Count badge in the corner; 0 or null hides it. */
  badge?: number | null;
  badgeTone?: "warn" | "info";
};

// note: Tailwind emits .relative after .absolute, so forcing relative would beat a caller's absolute
const POSITIONED = /(^|\s)(absolute|fixed|sticky)(\s|$)/;

export function IconButton({ label, title, children, size = 28, variant = "plain", round, badge, badgeTone = "warn",
  className = "", type = "button", shortcut, disabledReason, disabled, style, ...rest }: IconButtonProps) {
  const reasonId = useId();
  const target = size === "sm" ? 24 : size === "md" ? 28 : size <= 24 ? 24 : 28;
  const border = variant === "outline" ? "1px solid var(--v2-control-edge)" : "1px solid transparent";
  return (
    <>
    <Tooltip content={title} shortcut={shortcut}><button {...rest} type={type} aria-label={label} title={title} disabled={disabled || !!disabledReason} data-size={target === 24 ? "sm" : "md"}
      aria-describedby={[rest["aria-describedby"], disabledReason ? reasonId : undefined].filter(Boolean).join(" ") || undefined}
      className={`v2-control v2-icon-control v2-hover ${POSITIONED.test(className) ? "" : "relative"} inline-flex shrink-0 items-center justify-center bg-transparent text-[var(--v2-text-2)]  ${className}`}
      style={{ ...style, width: target, borderRadius: round ? "50%" : 8, border }}>
      <span aria-hidden className="inline-flex">{children}</span>
      {!!badge && (
        <span data-badge className="absolute flex min-w-4 items-center justify-center rounded-full px-1 text-v2-micro font-bold"
          style={{ top: -4, right: -4, height: 16,
            background: badgeTone === "warn" ? "var(--v2-warn)" : "var(--v2-accent)",
            color: badgeTone === "warn" ? "var(--v2-warn-ink)" : "var(--v2-ink)" }}>
          {badge > 99 ? "99+" : badge}
        </span>
      )}
    </button></Tooltip>
    {disabledReason && <span id={reasonId} className="v2-disabled-reason text-v2-small text-[var(--v2-muted)]">{disabledReason}</span>}
    </>
  );
}

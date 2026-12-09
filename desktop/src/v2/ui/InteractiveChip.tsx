import { Check, ChevronDown, X } from "lucide-react";
import { Button, type ButtonProps } from "./Button";

export type InteractiveChipProps = Omit<ButtonProps, "variant" | "size" | "icon" | "role" | "aria-pressed" | "aria-checked" | "aria-expanded"> & {
  selected?: boolean;
  /** Radio mode belongs in a labelled radiogroup with one selected item. */
  mode?: "filter" | "radio" | "menu" | "remove";
  expanded?: boolean;
  size?: "sm" | "md";
};

export function InteractiveChip({ selected = false, mode = "filter", expanded = false, size = "md", children, className = "", ...rest }: InteractiveChipProps) {
  const Cue = mode === "menu" ? ChevronDown : mode === "remove" ? X : Check;
  return <Button {...rest} size={size} variant="secondary" role={mode === "radio" ? "radio" : undefined}
    aria-pressed={mode === "filter" ? selected : undefined} aria-checked={mode === "radio" ? selected : undefined}
    tabIndex={rest.tabIndex ?? (mode === "radio" ? (selected ? 0 : -1) : undefined)}
    onKeyDown={event => {
      rest.onKeyDown?.(event);
      if (mode !== "radio" || event.defaultPrevented) return;
      const group = event.currentTarget.closest('[role="radiogroup"]');
      const choices = [...(group?.querySelectorAll<HTMLButtonElement>('button[role="radio"]:not(:disabled)') ?? [])];
      const at = choices.indexOf(event.currentTarget);
      const next = event.key === "ArrowRight" || event.key === "ArrowDown" ? (at + 1) % choices.length
        : event.key === "ArrowLeft" || event.key === "ArrowUp" ? (at - 1 + choices.length) % choices.length : -1;
      if (!choices[next]) return;
      event.preventDefault(); choices[next].focus(); choices[next].click();
    }}
    aria-expanded={mode === "menu" ? expanded : undefined} aria-haspopup={mode === "menu" ? "menu" : undefined}
    data-selected={selected || undefined} className={`v2-interactive-chip ${className}`}
    icon={<Cue size={14} aria-hidden style={{ opacity: mode === "filter" || mode === "radio" ? (selected ? 1 : .45) : 1 }} />}>
    {children}
  </Button>;
}

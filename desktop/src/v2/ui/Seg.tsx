import { Icon as UIIcon } from "./Icon";
import { useId, useRef, type ReactNode } from "react";
import { Check } from "lucide-react";
import { Tooltip } from "./Tooltip";
import { StatusGlyph } from "./StatusGlyph";

export type SegOption<T extends string> = {
  value: T; label: string; icon?: ReactNode; title?: string;
  disabled?: boolean;
  disabledReason?: string;
  count?: number;
  signal?: "working" | "needs" | "loading";
};
export type SegProps<T extends string> = {
  label: string;
  options: readonly SegOption<T>[];
  value: T;
  onChange: (value: T) => void;
  fill?: boolean;
  compact?: boolean;
};

export function Seg<T extends string>({ label, options, value, onChange, fill, compact }: SegProps<T>) {
  const id = useId();
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const at = Math.max(0, options.findIndex(option => option.value === value));
  return <div className="flex flex-col gap-1">
    <div role="group" aria-label={label} style={fill ? { gridTemplateColumns: `repeat(${options.length}, 1fr)` } : undefined}
      className={`relative ${fill ? "grid" : "flex"} rounded-lg border border-[var(--v2-control-edge)] bg-[var(--v2-panel-2)] p-[2px]`}>
      {fill && <span aria-hidden data-seg-thumb className="pointer-events-none absolute inset-y-[2px] left-[2px] rounded-md border border-[var(--v2-accent-text)] bg-[var(--v2-accent-solid)]"
        style={{ width: `calc((100% - 4px) / ${options.length})`, transform: `translateX(${at * 100}%)`, transition: "transform var(--v2-dur-2) var(--v2-ease)" }} />}
      {options.map((option, index) => {
        const on = option.value === value;
        const disabled = option.disabled || !!option.disabledReason;
        const reason = option.disabledReason ?? (disabled ? option.title : undefined);
        return <Tooltip key={option.value} content={option.title ?? option.label}>
          <button ref={element => { buttons.current[index] = element; }} type="button" aria-pressed={on} disabled={disabled}
            aria-label={compact ? option.label : undefined} aria-describedby={reason ? `${id}-${index}` : undefined}
            onClick={() => onChange(option.value)} onKeyDown={event => {
              const available = options.map((o, i) => ({ o, i })).filter(item => !item.o.disabled && !item.o.disabledReason);
              const current = available.findIndex(item => item.i === index);
              const next = event.key === "Home" ? 0 : event.key === "End" ? available.length - 1
                : event.key === "ArrowRight" ? (current + 1) % available.length : event.key === "ArrowLeft" ? (current - 1 + available.length) % available.length : -1;
              if (!available[next]) return;
              event.preventDefault(); onChange(available[next].o.value); buttons.current[available[next].i]?.focus();
            }}
            className={`v2-control relative inline-flex items-center justify-center gap-2 rounded-md border ${on ? "border-[var(--v2-accent-text)]" : "border-transparent"} px-2 text-v2-body ${on ? `${fill ? "bg-transparent" : "bg-[var(--v2-accent-solid)]"} text-[var(--v2-on-accent)]` : "bg-transparent text-[var(--v2-text-2)] hover:bg-[var(--v2-raised)]"}`}>
            {on && <UIIcon icon={Check} size={14} aria-hidden />}{option.icon}{!compact && option.label}
            {!!option.count && <span className="v2-mono rounded-full bg-[var(--v2-raised)] px-1 text-v2-small text-[var(--v2-text-2)]">{option.count}</span>}
            {option.signal && <span className="rounded-sm bg-[var(--v2-panel-2)]"><StatusGlyph status={option.signal === "needs" ? "needs" : "working"} size={14} /></span>}
          </button>
        </Tooltip>;
      })}
    </div>
    {options.map((option, index) => {
      const reason = option.disabledReason ?? (option.disabled ? option.title : undefined);
      return reason ? <span key={option.value} id={`${id}-${index}`} className="v2-disabled-reason text-v2-small text-[var(--v2-muted)]">{option.label}: {reason}</span> : null;
    })}
  </div>;
}

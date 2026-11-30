import type { ReactNode } from "react";

export type SegOption<T extends string> = {
  value: T; label: string; icon?: ReactNode; title?: string;
  /** Shown but cannot be picked; the title says why (#14070). */
  disabled?: boolean;
  count?: number;
  signal?: "working" | "needs" | "loading";
};

export type SegProps<T extends string> = {
  /** Accessible name of the group, e.g. "Mode". */
  label: string;
  options: readonly SegOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** #14344: equal-width small segments across the row, with a thumb that slides to the choice. */
  fill?: boolean;
  /** Keep icons and signals while folding the option names. */
  compact?: boolean;
};

const signalLabels = { working: "working", needs: "needs you", loading: "page loading" };

function OptionContent<T extends string>({ option: o, compact }: { option: SegOption<T>; compact?: boolean }) {
  return <>{o.icon}{!compact && o.label}
    {!!o.count && <span className="v2-mono rounded-full bg-[var(--v2-raised)] px-1.5 text-v2-small leading-4 text-[var(--v2-text-2)]">{o.count}</span>}
    {o.signal && <span role="img" aria-label={signalLabels[o.signal]}
      className={`h-1.5 w-1.5 shrink-0 rounded-full ${o.signal === "needs" ? "bg-[var(--v2-warn)]" : o.signal === "working" ? "v2-pulse bg-[var(--v2-accent)]" : "v2-pulse bg-[var(--v2-muted)]"}`} />}
  </>;
}

function FilledSeg<T extends string>({ label, options, value, onChange, compact }: SegProps<T>) {
  const at = Math.max(0, options.findIndex(o => o.value === value));
  return (
    <div role="group" aria-label={label} style={{ gridTemplateColumns: `repeat(${options.length}, 1fr)` }}
      className="relative grid rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel-2)] p-[2px]">
      <span aria-hidden data-seg-thumb className="absolute inset-y-[2px] left-[2px] rounded-md bg-[var(--v2-hover)]"
        style={{ width: `calc((100% - 4px) / ${options.length})`, transform: `translateX(${at * 100}%)`, transition: "transform var(--v2-dur-2) var(--v2-ease)" }} />
      {options.map(o => (
        <button key={o.value} type="button" aria-pressed={o.value === value} title={o.title ?? (compact ? o.label : undefined)} aria-label={compact ? o.label : undefined}
          onClick={() => onChange(o.value)}
          className={`relative inline-flex items-center justify-center gap-1.5 rounded-md border-0 bg-transparent py-1 text-v2-small font-medium ${
            o.value === value ? "text-[var(--v2-text)]" : "text-[var(--v2-muted)] hover:text-[var(--v2-text)]"}`}>
          <OptionContent option={o} compact={compact} />
        </button>
      ))}
    </div>
  );
}

export function Seg<T extends string>(p: SegProps<T>) {
  if (p.fill) return <FilledSeg {...p} />;
  const { label, options, value, onChange, compact } = p;
  return (
    <div role="group" aria-label={label}
      className="flex shrink-0 rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel-2)] p-[2px]">
      {options.map(o => {
        const on = o.value === value;
        return (
          <button key={o.value} type="button" aria-pressed={on} aria-disabled={o.disabled || undefined} title={o.title ?? (compact ? o.label : undefined)} aria-label={compact ? o.label : undefined}
            onClick={() => { if (!o.disabled) onChange(o.value); }}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border-0 ${compact ? "px-2" : "px-[11px]"} py-[5px] text-v2-body font-medium ${
              o.disabled ? "cursor-not-allowed bg-transparent text-[var(--v2-muted)] opacity-50"
                : on ? "bg-[var(--v2-hover)] text-[var(--v2-text)]" : "bg-transparent text-[var(--v2-muted)] hover:text-[var(--v2-text)]"}`}>
            <OptionContent option={o} compact={compact} />
          </button>
        );
      })}
    </div>
  );
}

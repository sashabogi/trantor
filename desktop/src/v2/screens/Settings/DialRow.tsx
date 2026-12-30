// One dial row of the Autonomy page: name, default/changed tag, help, provenance, Off/On (#13994).
import { useId, type ReactNode } from "react";
import { Chip } from "../../ui/Chip";
import { InteractiveChip } from "../../ui/InteractiveChip";
import { Toggle } from "../../ui/Toggle";

export type DialChoice = { value: string; label: string; title?: string };

export type DialRowProps = {
  label: string;
  why: string;
  configKey?: string;
  choices: readonly DialChoice[];
  value: string;
  changed: boolean;
  /** Set when an outer dial is held shut by the dial it depends on. */
  blockedNote?: string | null;
  provenance?: string | null;
  note?: string | null;
  busy?: boolean;
  /** Stands before the switch: what the setting opens once it is on. */
  beside?: ReactNode;
  onPick: (value: string) => void;
};

/** An off/on pair is a boolean dial: it gets a real switch, not a segmented pick (#13984 drill). */
const isBoolean = (choices: readonly DialChoice[]) => choices.length === 2 && choices[0]?.value === "off" && choices[1]?.value === "on";

export function DialRow({ label, why, configKey, choices, value, changed, blockedNote, provenance, note, busy, beside, onPick }: DialRowProps) {
  const labelId = useId();
  const locked = !!blockedNote;
  return (
    <div data-dial={label} data-settings-control={label} data-settings-key={configKey} className="v2-settings-row flex flex-wrap items-start border-b border-[var(--v2-edge)] last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span id={labelId} className="text-v2-base font-medium leading-[var(--v2-density-leading)] text-[var(--v2-text)]">{label}</span>
          <Chip tone={changed ? "info" : "neutral"}>{changed ? "changed" : "default"}</Chip>
        </div>
        <div className="mt-0.5 text-v2-body leading-[var(--v2-density-leading)] text-[var(--v2-muted)]">{why}</div>
        {blockedNote && <div className="mt-1 text-v2-body text-[var(--v2-warn)]">{blockedNote}</div>}
        {note && <div className="mt-1 text-v2-body text-[var(--v2-warn)]">{note}</div>}
        {provenance && <div className="mt-1 text-v2-small text-[var(--v2-muted)]">{provenance}</div>}
      </div>
      {beside}
      {isBoolean(choices)
        ? <Toggle label={label} labelledBy={labelId} on={value === "on"} disabledReason={blockedNote ?? (busy ? "Saving…" : undefined)} title={blockedNote ?? undefined}
            onToggle={() => onPick(value === "on" ? "off" : "on")} />
        : (
      <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1">
        {choices.map(c => <InteractiveChip key={c.value} mode="radio" selected={c.value === value}
          disabledReason={locked ? blockedNote : busy ? "Saving…" : undefined} title={c.title}
          onClick={() => { if (c.value !== value) onPick(c.value); }}>{c.label}</InteractiveChip>)}
      </div>
        )}
    </div>
  );
}

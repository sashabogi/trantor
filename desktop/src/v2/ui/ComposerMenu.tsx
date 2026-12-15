import { Icon as UIIcon, iconSize } from "./Icon";
// The composer's two chips open menus that show every option with what it does (#13984 drill: a click used to cycle blind).
import { useRef, useState, type ReactNode } from "react";
import { ChevronDown, ClipboardList, Hand, Lock, Pencil, ShieldCheck, Sparkles, Zap } from "lucide-react";

import { Menu, MenuItem } from "./Menu";
import { Spinner } from "./Spinner";

export type Choice = {
  value: string;
  label: string;
  /** One line on what picking it does. */
  description?: string;
  icon?: "lock" | "shield" | "zap" | "hand" | "pencil" | "plan" | "sparkles";
  /** The chip's face when this choice is current ("Plan"); falls back to `label`. */
  short?: string;
  /** Amber: the option that removes a safeguard. */
  tone?: "warn";
};

const PILL = "v2-control inline-flex min-h-7 min-w-0 items-center rounded-md border border-[var(--v2-control-edge)] bg-transparent text-v2-body";

export function ChoiceIcon({ choice, size = 16 }: { choice?: Choice; size?: number }) {
  if (choice?.icon === "zap") return <UIIcon icon={Zap} size={iconSize(size)} aria-hidden />;
  if (choice?.icon === "shield") return <UIIcon icon={ShieldCheck} size={iconSize(size)} aria-hidden />;
  if (choice?.icon === "hand") return <UIIcon icon={Hand} size={iconSize(size)} aria-hidden />;
  if (choice?.icon === "pencil") return <UIIcon icon={Pencil} size={iconSize(size)} aria-hidden />;
  if (choice?.icon === "plan") return <UIIcon icon={ClipboardList} size={iconSize(size)} aria-hidden />;
  if (choice?.icon === "sparkles") return <UIIcon icon={Sparkles} size={iconSize(size)} aria-hidden />;
  return <UIIcon icon={Lock} size={iconSize(size)} aria-hidden />;
}

/** A chip that opens a menu above the composer; without a menu it is a plain label, never a dead button. */
export function ChipMenu({ label, title, group, className = "", chip, menuLabel, onOpen, children }: {
  label: string; title: string; group: string; className?: string; chip: ReactNode; menuLabel: string;
  onOpen?: () => void; children?: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  if (!children) {
    return <span data-group={group} aria-label={label} title={title} className={`inline-flex min-h-7 min-w-0 items-center text-v2-body ${className}`}>{chip}</span>;
  }
  return (
    <div data-group={group} className={`min-w-0 ${className.includes("shrink") ? "shrink" : "flex-none"}`}>
      <button ref={trigger} type="button" aria-haspopup="menu" aria-expanded={open} aria-label={label} title={title}
        onClick={() => { if (!open) onOpen?.(); setOpen(!open); }}
        onKeyDown={event => { if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); if (!open) onOpen?.(); setOpen(true); } }} className={`${PILL} v2-hover max-w-full ${className}`}>
        {chip}
        <UIIcon icon={ChevronDown} size={16} aria-hidden className="ml-1 flex-none text-[var(--v2-muted)]" style={{ transform: open ? "rotate(180deg)" : undefined }} />
      </button>
      <Menu open={open} onClose={() => setOpen(false)} label={menuLabel} anchorRef={trigger} placement="top">
        {children(() => setOpen(false))}
      </Menu>
    </div>
  );
}

export function MenuHeading({ children }: { children: ReactNode }) {
  return <div className="px-2 pt-1.5 pb-1 text-v2-micro font-semibold tracking-[0.08em] text-[var(--v2-muted)] uppercase">{children}</div>;
}

/** One option row: icon, name, what it does, and a check on the current one. */
export function ChoiceRow({ choice, current, onPick, leading, busy = false }: {
  choice: Choice; current: boolean; onPick: () => void; leading?: ReactNode;
  /** #14022: this pick is being applied; the row spins instead of checking. */
  busy?: boolean;
}) {
  return <MenuItem kind="radio" checked={current} busy={busy} label={choice.label} icon={leading} onSelect={onPick} closeOnSelect={false}>
    <span className={`block font-medium ${choice.tone === "warn" ? "text-[var(--v2-warn)]" : "text-[var(--v2-text)]"}`}>{choice.label}</span>
    {choice.description && <span className="block text-v2-body text-[var(--v2-muted)]">{choice.description}</span>}
    {busy && <span aria-label="Switching"><Spinner label="Switching…" /></span>}
  </MenuItem>;
}

/** Effort as a row of named levels, the current one outlined. */
export function LevelPills({ label, choices, value, onPick }: {
  label: string; choices: readonly Choice[]; value: string | null; onPick: (value: string) => void;
}) {
  return <div role="group" aria-label={label} className="py-1">
    {choices.map(choice => <MenuItem key={choice.value} kind="radio" checked={choice.value === value} label={choice.label}
      onSelect={() => onPick(choice.value)} closeOnSelect={false} title={choice.description}>{choice.label}</MenuItem>)}
  </div>;
}

// Shared popup surface for chip choices and file suggestions.
export function MenuPanel({ label, children }: { label: string; children: ReactNode }) {
  const [dismissed, setDismissed] = useState(false);
  return <Menu open={!dismissed} onClose={() => setDismissed(true)} label={label} placement="top" autoFocus={false}>{children}</Menu>;
}

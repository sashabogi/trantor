import { Icon as UIIcon } from "./Icon";
import { useId, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "./Button";
import { Menu, MenuItem } from "./Menu";
import { Tooltip } from "./Tooltip";

type SplitItem = { label: string; onSelect: () => void; disabledReason?: string | null };
export type SplitButtonProps = {
  label: string; onPrimary: () => void; disabledReason?: string | null; menuLabel: string;
  items: SplitItem[]; hint?: ReactNode; busy?: boolean; busyLabel?: string;
};

export function SplitButton({ label, onPrimary, disabledReason, menuLabel, items, hint, busy, busyLabel }: SplitButtonProps) {
  const [open, setOpen] = useState(false);
  const reasonId = useId();
  return <div className="min-w-0" data-split-button>
    <div className="relative flex items-center">
      <Button variant="primary" onClick={onPrimary} disabled={!!disabledReason} aria-describedby={disabledReason ? reasonId : undefined}
        busy={busy} busyLabel={busyLabel} className="min-w-0 flex-1 rounded-r-none">
        <span className="truncate">{label}</span>{hint}
      </Button>
      <Tooltip content={menuLabel}>
        <Button variant="primary" aria-haspopup="menu" aria-expanded={open} aria-label={menuLabel}
          onClick={() => setOpen(value => !value)} onKeyDown={event => { if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); } }} className="rounded-l-none px-2">
          <UIIcon icon={ChevronDown} size={16} aria-hidden />
        </Button>
      </Tooltip>
      <Menu open={open} onClose={() => setOpen(false)} label={menuLabel} align="right">
        {items.map(item => <MenuItem key={item.label} onSelect={item.onSelect} disabledReason={item.disabledReason}>{item.label}</MenuItem>)}
      </Menu>
    </div>
    {disabledReason && <span id={reasonId} className="text-v2-body text-[var(--v2-muted)]">{disabledReason}</span>}
  </div>;
}

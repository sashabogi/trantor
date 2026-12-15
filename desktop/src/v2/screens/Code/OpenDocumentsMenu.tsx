import { Icon as UIIcon } from "../../ui/Icon";
import { useState } from "react";
import { ChevronDown, X } from "lucide-react";
import { Button } from "../../ui/Button";
import { IconButton } from "../../ui/IconButton";
import { Menu, MenuItem } from "../../ui/Menu";
import type { CodeTab } from "./TabBar";

export function OpenDocumentsMenu({ tabs, activeId, onActivate, onClose }: {
  tabs: CodeTab[]; activeId: string | null; onActivate: (id: string) => void; onClose: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return <div className="relative shrink-0">
    <Button variant="quiet" size="sm" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}
      icon={<UIIcon icon={ChevronDown} size={14} aria-hidden />}>{tabs.length} open</Button>
    <Menu open={open} onClose={() => setOpen(false)} align="right" label="Open files" className="w-64">
      {!tabs.length && <div className="p-2 text-v2-small text-[var(--v2-muted)]">No open files</div>}
      {tabs.map(tab => <div key={tab.id} className="flex items-center">
        <MenuItem label={tab.label} checked={tab.id === activeId} onSelect={() => onActivate(tab.id)}>{tab.label}</MenuItem>
        <IconButton label={`Close ${tab.label}`} title="Close tab" size={24} onClick={() => onClose(tab.id)}><UIIcon icon={X} size={14} aria-hidden /></IconButton>
      </div>)}
    </Menu>
  </div>;
}

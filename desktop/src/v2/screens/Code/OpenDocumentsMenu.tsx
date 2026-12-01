import { useEffect, useRef, useState } from "react";
import { ChevronDown, X } from "lucide-react";
import { IconButton } from "../../ui/IconButton";
import type { CodeTab } from "./TabBar";

export function OpenDocumentsMenu({ tabs, activeId, onActivate, onClose }: {
  tabs: CodeTab[]; activeId: string | null; onActivate: (id: string) => void; onClose: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (e.target instanceof Node && !root.current?.contains(e.target)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [open]);
  return <div ref={root} className="relative shrink-0">
    <button type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}
      className="v2-hover flex items-center gap-1 rounded-md border-0 bg-transparent px-2 py-1 text-v2-small text-[var(--v2-muted)]">
      {tabs.length} open <ChevronDown size={12} aria-hidden />
    </button>
    {open && <div role="menu" aria-label="Open files" className="absolute right-0 top-full z-30 mt-1 max-h-80 w-64 overflow-auto rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel-2)] p-1 shadow-lg">
      {!tabs.length && <div className="p-2 text-v2-small text-[var(--v2-muted)]">No open files</div>}
      {tabs.map(t => <div key={t.id} className="flex items-center">
        <button type="button" role="menuitem" aria-current={t.id === activeId ? "page" : undefined} title={t.path ?? t.label}
          onClick={() => { onActivate(t.id); setOpen(false); }}
          className="v2-hover min-w-0 flex-1 truncate rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-v2-body text-[var(--v2-text)]">{t.label}</button>
        <IconButton label={`Close ${t.label}`} title="Close tab" size={22} onClick={() => onClose(t.id)}><X size={12} aria-hidden /></IconButton>
      </div>)}
    </div>}
  </div>;
}

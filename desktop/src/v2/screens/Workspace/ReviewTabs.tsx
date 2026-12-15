import { FileDiff, History, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { Icon as UIIcon } from "../../ui/Icon";
import { IconButton } from "../../ui/IconButton";
import { InteractiveChip } from "../../ui/InteractiveChip";
import { NavRow } from "../../ui/NavRow";
import { MENU_SURFACE, menuKeys, PointMenu } from "./ActionMenu";
import type { ReviewTarget } from "./chatColumnState";
import type { ReviewTab } from "./reviewTabsModel";

export function reviewLabel(target: ReviewTarget): string {
  if (target.path) return target.path.split("/").pop() ?? target.path;
  return target.kind === "commit" ? target.sha.slice(0, 7) : target.path;
}

export function reviewFolder(target: ReviewTarget): string {
  if (target.path?.includes("/")) return target.path.slice(0, target.path.lastIndexOf("/"));
  return target.scope ?? "Project checkout";
}

export function reviewTitle(target: ReviewTarget): string {
  const where = target.scope ? ` · ${target.scope}${target.kind === "diff" && target.machine ? ` on ${target.machine}` : ""}` : " · Project checkout";
  const name = target.kind === "commit" ? target.path ?? `Commit ${target.sha}` : target.path;
  return `${name}${where}`;
}

function TabText({ tab }: { tab: ReviewTab }) {
  return <>
    <UIIcon icon={tab.target.kind === "diff" ? FileDiff : History} size={14} aria-hidden className="shrink-0 text-[var(--v2-muted)]" />
    <span className="flex min-w-0 flex-1 flex-col">
      <span className={`truncate text-v2-body ${tab.pinned ? "font-medium" : "italic"}`}>{reviewLabel(tab.target)}</span>
      <span className="truncate text-v2-small text-[var(--v2-muted)]">{reviewFolder(tab.target)}</span>
    </span>
  </>;
}

function Measurement({ tabs, measureRef }: { tabs: ReviewTab[]; measureRef: RefObject<HTMLDivElement | null> }) {
  return <div ref={measureRef} aria-hidden data-review-measure className="pointer-events-none invisible absolute left-0 top-0 flex h-0 w-max overflow-hidden">
    {tabs.map(tab => <div key={tab.id} className="flex h-12 w-40 shrink-0 items-center gap-1.5 px-2.5"><TabText tab={tab} /><span className="w-6 shrink-0" /></div>)}
  </div>;
}

type TabProps = {
  tab: ReviewTab; active: boolean; expanded?: boolean;
  onActivate: (id: string) => void; onPin: (id: string) => void; onClose: (id: string) => void;
  onMenu: (tab: ReviewTab, event: MouseEvent<HTMLDivElement>) => void;
};

function ReviewTabButton({ tab, active, expanded, onActivate, onPin, onClose, onMenu }: TabProps) {
  const label = reviewLabel(tab.target);
  return <div data-review-tab={tab.id} data-preview={!tab.pinned || undefined} data-active={active || undefined}
    onAuxClick={event => { if (event.button === 1) { event.preventDefault(); onClose(tab.id); } }}
    onContextMenu={event => onMenu(tab, event)}
    className={`group relative flex h-12 min-w-0 items-center border-r border-[var(--v2-edge)] ${expanded ? "flex-1" : "w-40 shrink-0"} ${active ? "bg-[var(--v2-panel)]" : "bg-[var(--v2-chrome)] hover:bg-[var(--v2-row-hover)]"}`}>
    <button type="button" role="tab" aria-selected={active} aria-label={`${label}, ${reviewFolder(tab.target)}${tab.pinned ? "" : ", preview"}`}
      title={reviewTitle(tab.target)} onClick={() => onActivate(tab.id)} onDoubleClick={() => onPin(tab.id)}
      className="v2-control flex h-full min-w-0 flex-1 items-center gap-1.5 border-0 bg-transparent py-1 pl-2.5 pr-8 text-left text-[var(--v2-text)]">
      <TabText tab={tab} />
    </button>
    <IconButton label={`Close ${label}`} title={`Close ${label}`} size={24} tabIndex={-1} onClick={() => onClose(tab.id)} className="absolute right-1 top-3">
      <UIIcon icon={X} size={14} aria-hidden />
    </IconButton>
  </div>;
}

function OverflowMenu({ tabs, activeId, onActivate, onClose }: {
  tabs: ReviewTab[]; activeId: string | null; onActivate: (id: string) => void; onClose: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [open]);
  return <span ref={root} className="relative ml-1 inline-flex shrink-0 self-center">
    <InteractiveChip mode="menu" size="sm" expanded={open} onClick={() => setOpen(value => !value)} aria-label={`${tabs.length - 1} more reviews`}>
      {tabs.length - 1} more
    </InteractiveChip>
    {open && <div role="menu" aria-label="Open reviews" onKeyDown={menuKeys} className={`absolute right-0 top-full z-40 mt-1 max-h-80 w-64 overflow-y-auto ${MENU_SURFACE}`}>
      {tabs.map(tab => <div key={tab.id} className="relative flex items-center pr-8">
        <NavRow role="menuitem" selected={tab.id === activeId} title={reviewTitle(tab.target)} onClick={() => { onActivate(tab.id); setOpen(false); }}
          className="min-w-0 flex-1 flex-col items-start gap-0 px-2 py-1.5">
          <span className={`max-w-full truncate ${tab.pinned ? "" : "italic"}`}>{reviewLabel(tab.target)}</span>
          <span className="max-w-full truncate text-v2-small text-[var(--v2-muted)]">{reviewFolder(tab.target)}</span>
        </NavRow>
        <IconButton label={`Close ${reviewLabel(tab.target)}`} title={`Close ${reviewLabel(tab.target)}`} size={24} onClick={() => onClose(tab.id)} className="absolute right-1">
          <UIIcon icon={X} size={14} aria-hidden />
        </IconButton>
      </div>)}
    </div>}
  </span>;
}

export function ReviewTabs({ tabs, activeId, onActivate, onPin, onClose, onCloseOthers, onCloseAll }: {
  tabs: ReviewTab[]; activeId: string | null;
  onActivate: (id: string) => void; onPin: (id: string) => void; onClose: (id: string) => void;
  onCloseOthers: (id: string) => void; onCloseAll: () => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const full = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const active = tabs.find(tab => tab.id === activeId) ?? tabs[0];
  const shown = overflow && active ? [active] : tabs;
  useLayoutEffect(() => {
    const element = bar.current;
    if (!element) return;
    const measure = () => {
      if (!element.clientWidth) { setOverflow(false); return; }
      setOverflow(tabs.length > 1 && (full.current?.scrollWidth ?? 0) > element.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (full.current) observer.observe(full.current);
    return () => observer.disconnect();
  }, [tabs]);
  const menuTab = tabs.find(tab => tab.id === menu?.id);
  const openMenu = (tab: ReviewTab, event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    setMenu({ id: tab.id, x: event.clientX, y: event.clientY });
  };
  return <div ref={bar} data-review-tab-bar className="relative flex min-w-0 shrink-0 items-stretch border-b border-[var(--v2-edge)] bg-[var(--v2-chrome)]">
    <Measurement tabs={tabs} measureRef={full} />
    <div role="tablist" aria-label="Open reviews" className="flex min-w-0 flex-1 overflow-hidden">
      {shown.map(tab => <ReviewTabButton key={tab.id} tab={tab} active={tab.id === active?.id} expanded={overflow}
        onActivate={onActivate} onPin={onPin} onClose={onClose} onMenu={openMenu} />)}
    </div>
    {overflow && <OverflowMenu tabs={tabs} activeId={active?.id ?? null} onActivate={onActivate} onClose={onClose} />}
    {menu && menuTab && <PointMenu at={menu} label={`Actions for ${reviewLabel(menuTab.target)}`} onClose={() => setMenu(null)} items={[
      { id: "pin", label: "Pin review", disabledReason: menuTab.pinned ? "Already pinned" : null, onPick: () => onPin(menuTab.id) },
      { id: "close", label: "Close", onPick: () => onClose(menuTab.id) },
      { id: "others", label: "Close others", disabledReason: tabs.length === 1 ? "No other open reviews" : null, onPick: () => onCloseOthers(menuTab.id) },
      { id: "all", label: "Close all", onPick: onCloseAll },
    ]} />}
  </div>;
}

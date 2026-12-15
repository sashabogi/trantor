import { Icon as UIIcon } from "./Icon";
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Check, ChevronRight } from "lucide-react";
import { useEscape } from "./useEscape";
import "./appearance.css";

type Point = { x: number; y: number };
export type MenuProps = {
  open: boolean; onClose: () => void; label: string; children: ReactNode;
  anchorRef?: RefObject<HTMLElement | null>; point?: Point | null;
  align?: "left" | "right"; placement?: "top" | "bottom"; autoFocus?: boolean;
  className?: string;
};
const MenuContext = createContext({ close: () => {}, finish: () => {}, context: false, depth: 0 });
const ITEM = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';
function menuItems(menu: HTMLElement) {
  return [...menu.querySelectorAll<HTMLElement>(ITEM)].filter(item => item.closest('[role="menu"]') === menu && !item.hidden);
}

/** Position against the viewport, flipping before clamping so the trigger stays visible. */
export function menuPosition(anchor: DOMRect, width: number, height: number, viewport: { width: number; height: number }, align = "left", placement = "bottom", point?: Point | null) {
  const gap = 8;
  let left = point?.x ?? (align === "right" ? anchor.right - width : anchor.left);
  let top = point?.y ?? (placement === "top" ? anchor.top - height - gap : anchor.bottom + gap);
  if (point && left + width > viewport.width - gap) left = point.x - width;
  if (top + height > viewport.height - gap) top = (point?.y ?? anchor.top) - height - gap;
  if (top < gap && !point && placement === "top") top = anchor.bottom + gap;
  return { left: Math.max(gap, Math.min(left, viewport.width - width - gap)), top: Math.max(gap, Math.min(top, viewport.height - height - gap)) };
}

export function Menu({ open, onClose, label, children, anchorRef, point, align = "left", placement = "bottom", autoFocus = true, className = "" }: MenuProps) {
  const parent = useContext(MenuContext);
  const marker = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const restoreTarget = useRef<HTMLElement | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const search = useRef({ text: "", at: 0 });
  const [position, setPosition] = useState({ left: 8, top: 8 });
  useEscape(() => close.current(), open && autoFocus, 100 + parent.depth);
  useLayoutEffect(() => {
    if (!open || !panel.current) return;
    const menu = panel.current;
    const wrapper = marker.current?.parentElement;
    const anchor = anchorRef?.current ?? (autoFocus ? wrapper?.querySelector<HTMLElement>('[aria-haspopup="menu"]') : null) ?? wrapper;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    menu.showPopover?.();
    restoreTarget.current = anchor?.matches('button, [tabindex]') ? anchor : before;
    const positionMenu = () => {
      if (!anchor) return;
      const rect = menu.getBoundingClientRect();
      setPosition(menuPosition(anchor.getBoundingClientRect(), rect.width, rect.height, { width: window.innerWidth, height: window.innerHeight }, align, placement, point));
    };
    positionMenu();
    const observer = new ResizeObserver(positionMenu);
    observer.observe(menu);
    if (anchor) observer.observe(anchor);
    window.addEventListener("resize", positionMenu);
    window.addEventListener("scroll", positionMenu, true);
    const items = menuItems(menu);
    items.forEach(item => { item.tabIndex = -1; });
    if (autoFocus) (items.find(item => item.getAttribute("aria-checked") === "true") ?? items[0] ?? menu).focus();
    const outside = (event: MouseEvent) => {
      if (event.target instanceof Node && !menu.contains(event.target) && !anchor?.contains(event.target)) close.current();
    };
    document.addEventListener("mousedown", outside);
    return () => {
      if (menu.isConnected) menu.hidePopover?.();
      observer.disconnect();
      window.removeEventListener("resize", positionMenu);
      window.removeEventListener("scroll", positionMenu, true);
      document.removeEventListener("mousedown", outside);
    };
  }, [open, anchorRef, align, placement, point, autoFocus]);
  useEffect(() => {
    if (!open || !autoFocus) return;
    const restore = restoreTarget.current;
    return () => { if (restore?.isConnected) restore.focus(); };
  }, [open, autoFocus]);
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.target instanceof Element && event.target.closest('[role="menu"]') !== panel.current) return;
    const menu = panel.current;
    if (!menu) return;
    const items = menuItems(menu);
    const index = items.findIndex(item => item === document.activeElement);
    let next: number | undefined;
    if (event.key === "ArrowDown") next = (index + 1) % items.length;
    if (event.key === "ArrowUp") next = (index - 1 + items.length) % items.length;
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = items.length - 1;
    if (event.key === "Tab") { event.preventDefault(); close.current(); return; }
    if (event.key === "ArrowLeft" && parent.depth > 0) { event.preventDefault(); event.stopPropagation(); close.current(); return; }
    if (event.key.length === 1 && event.key !== " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const now = Date.now();
      search.current.text = (now - search.current.at < 700 ? search.current.text : "") + event.key.toLocaleLowerCase();
      search.current.at = now;
      const query = [...search.current.text].every(c => c === search.current.text[0]) ? search.current.text[0] : search.current.text;
      for (let offset = 1; offset <= items.length; offset++) {
        const candidate = (index + offset) % items.length;
        if ((items[candidate].dataset.menuLabel ?? items[candidate].textContent ?? "").trim().toLocaleLowerCase().startsWith(query)) { next = candidate; break; }
      }
    }
    if (next !== undefined && items[next]) { event.preventDefault(); items[next].focus(); }
  };
  return <><span ref={marker} hidden />{open && <MenuContext.Provider value={{ close: onClose, finish: () => { onClose(); parent.finish(); }, context: !!point || parent.context, depth: parent.depth + 1 }}>
    <div ref={panel} popover="manual" role="menu" aria-label={label} tabIndex={-1} onKeyDown={onKeyDown} onMouseDown={event => { if (!autoFocus) event.preventDefault(); }}
      className={`fixed z-[100] min-w-[220px] max-w-[calc(100vw-16px)] overflow-y-auto border border-[var(--v2-control-edge)] bg-[var(--v2-surface-overlay)] p-1 text-v2-base text-[var(--v2-text)] shadow-[var(--v2-shadow-menu)] ${className}`}
      style={{ ...position, margin: 0, right: "auto", bottom: "auto", borderRadius: 10, maxHeight: "calc(100vh - 16px)" }}>{children}</div>
  </MenuContext.Provider>}</>;
}

export type MenuItemProps = {
  children: ReactNode; onSelect?: () => void; label?: string; icon?: ReactNode; shortcut?: ReactNode;
  checked?: boolean; kind?: "radio" | "checkbox"; disabledReason?: string | null;
  destructive?: boolean; closeOnSelect?: boolean; title?: string; busy?: boolean;
};
export function MenuItem({ children, onSelect, label, icon, shortcut, checked, kind, disabledReason, destructive, closeOnSelect = true, title, busy }: MenuItemProps) {
  const menu = useContext(MenuContext);
  const reason = useId();
  if (menu.context && disabledReason) return null;
  return <div className={destructive ? "mt-1 border-t border-[var(--v2-control-edge)] pt-1" : undefined}>
    <button type="button" role={kind ? `menuitem${kind}` : "menuitem"} aria-checked={kind ? !!checked : undefined}
      aria-disabled={!!disabledReason || busy || undefined} aria-busy={busy || undefined} aria-describedby={disabledReason ? reason : undefined}
      title={title} data-menu-label={label} tabIndex={-1}
      onClick={event => { if (disabledReason || busy) { event.preventDefault(); return; } onSelect?.(); if (closeOnSelect) menu.finish(); }}
      className={`v2-control flex w-full items-center gap-2 rounded-md border-0 px-2 py-1 text-left text-v2-base ${checked ? "bg-[var(--v2-accent-soft)] shadow-[inset_3px_0_var(--v2-accent-text)]" : "bg-transparent hover:bg-[var(--v2-raised)]"} ${destructive ? "text-[var(--v2-danger-text)]" : "text-[var(--v2-text)]"}`}
      style={{ minHeight: "max(28px, var(--v2-control-height))" }}>
      <span aria-hidden className="inline-flex w-4 shrink-0">{checked ? <UIIcon icon={Check} size={16} /> : icon}</span>
      <span className="min-w-0 flex-1">{children}</span>{shortcut && <span className="shrink-0 text-[var(--v2-muted)]">{shortcut}</span>}
    </button>
    {disabledReason && <div id={reason} className="px-2 pb-1 text-v2-body text-[var(--v2-muted)]">{disabledReason}</div>}
  </div>;
}

export function MenuSeparator() { return <div role="separator" className="my-1 border-t border-[var(--v2-control-edge)]" />; }

export function Submenu({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const parent = useContext(MenuContext);
  if (parent.depth > 1) return null;
  return <div>
    <button ref={anchor} type="button" role="menuitem" tabIndex={-1} aria-haspopup="menu" aria-expanded={open} data-menu-label={label}
      className="v2-control flex min-h-8 w-full items-center gap-2 rounded-md border-0 bg-transparent px-2 text-left text-v2-base hover:bg-[var(--v2-raised)]"
      onClick={() => setOpen(value => !value)} onKeyDown={event => { if (event.key === "ArrowRight") { event.preventDefault(); setOpen(true); } }}>
      <span aria-hidden className="w-4" /><span className="flex-1">{label}</span><UIIcon icon={ChevronRight} size={16} aria-hidden />
    </button>
    <Menu open={open} onClose={() => setOpen(false)} label={label} anchorRef={anchor}>{children}</Menu>
  </div>;
}

/** Attach to the same visible target as its More action; keep command registration with the feature. */
export function useContextMenu() {
  const [point, setPoint] = useState<Point | null>(null);
  return {
    point, open: point !== null, onClose: () => setPoint(null),
    triggerProps: {
      onContextMenu: (event: React.MouseEvent<HTMLElement>) => { event.preventDefault(); setPoint({ x: event.clientX, y: event.clientY }); },
      onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
        if (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey) {
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          setPoint({ x: rect.left, y: rect.bottom });
        }
      },
    },
  };
}

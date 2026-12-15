import { Icon as UIIcon } from "../../ui/Icon";
// A small anchored menu whose rows can open a second level: the seat bar and strip "..." menus (#14351),
// and #14842 the same menu opened from a right-click (or the hover stop) on a seat tab.
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

export type ActionItem = {
  id: string; label: string; icon?: ReactNode; danger?: boolean; disabledReason?: string | null;
  onPick?: () => void;
  /** Opens a second level in the same menu, with its own heading. */
  sub?: { heading: string; items: ActionItem[]; empty?: string };
};

type Level = ActionItem["sub"] | null;

/** Closes on a pointer down outside `root` or on Escape while `open`. */
function useDismiss(root: RefObject<HTMLElement | null>, open: boolean, close: () => void) {
  const closeRef = useRef(close);
  useEffect(() => { closeRef.current = close; });
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (e.target instanceof Node && !root.current?.contains(e.target)) closeRef.current(); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") closeRef.current(); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", esc); };
  }, [root, open]);
}

/** S3 menu keys on a hand-rolled panel: arrows move between enabled rows, Home and End jump. */
export function menuKeys(e: ReactKeyboardEvent<HTMLElement>) {
  const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  if (!rows.length) return;
  const at = rows.findIndex(row => row === document.activeElement);
  const next = e.key === "ArrowDown" ? (at + 1) % rows.length : e.key === "ArrowUp" ? (at - 1 + rows.length) % rows.length
    : e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : -1;
  if (next < 0) return;
  e.preventDefault();
  rows[next].focus();
}

/** The S3 menu surface and row, shared by the hand-rolled Workspace menus. */
export const MENU_SURFACE = "v2-pop rounded-lg border border-[var(--v2-control-edge)] bg-[var(--v2-surface-overlay)] p-1 shadow-[var(--v2-shadow-menu)]";
export const MENU_ROW = "v2-control flex min-h-7 w-full items-center gap-2 rounded-md border-0 bg-transparent px-2 py-1 text-left text-v2-body hover:bg-[var(--v2-raised)] disabled:opacity-[.38]";

function MenuPanel({ label, items, level, onLevel, onDone, className, style }: {
  label: string; items: ActionItem[]; level: Level; onLevel: (l: Level) => void; onDone: () => void;
  className: string; style?: CSSProperties;
}) {
  const shown = level ? level.items : items;
  return (
    <div role="menu" aria-label={level ? level.heading : label} style={style} onKeyDown={menuKeys}
      className={`w-56 ${MENU_SURFACE} ${className}`}>
      {level && (
        <button type="button" onClick={() => onLevel(null)}
          className={`${MENU_ROW} text-v2-small font-semibold text-[var(--v2-muted)]`}>
          <UIIcon icon={ChevronLeft} size={12} aria-hidden />Back
        </button>
      )}
      {level && <p className="px-2.5 text-v2-small text-[var(--v2-muted)]">{level.heading}</p>}
      {level && !shown.length && <div className="px-2.5 py-2 text-v2-body text-[var(--v2-muted)]">{level.empty ?? "Nothing here"}</div>}
      {shown.map(i => (
        <div key={i.id}>
          <button type="button" role="menuitem" disabled={!!i.disabledReason} title={i.disabledReason ?? undefined}
            onClick={() => { if (i.sub) onLevel(i.sub); else { onDone(); i.onPick?.(); } }}
            className={`${MENU_ROW} ${i.danger ? "text-[var(--v2-danger-text)]" : "text-[var(--v2-text)]"}`}>
            {i.icon}<span className="min-w-0 flex-1 truncate">{i.label}</span>
            {i.sub && <UIIcon icon={ChevronRight} size={12} className="text-[var(--v2-muted)]" aria-hidden />}
          </button>
          {i.disabledReason && <div className="v2-disabled-reason px-2 pb-1 text-v2-small text-[var(--v2-muted)]">{i.disabledReason}</div>}
        </div>
      ))}
    </div>
  );
}

export function ActionMenu({ trigger, label, items }: {
  trigger: (props: { onClick: () => void; "aria-haspopup": "menu"; "aria-expanded": boolean }) => ReactNode;
  /** Accessible name of the top level. */
  label: string; items: ActionItem[];
}) {
  const [open, setOpen] = useState(false);
  const [level, setLevel] = useState<Level>(null);
  const root = useRef<HTMLSpanElement>(null);
  const close = () => { setOpen(false); setLevel(null); };
  useDismiss(root, open, close);
  return (
    <span ref={root} className="relative inline-flex">
      {trigger({ onClick: () => (open ? close() : setOpen(true)), "aria-haspopup": "menu", "aria-expanded": open })}
      {open && <MenuPanel label={label} items={items} level={level} onLevel={setLevel} onDone={close} className="absolute right-0 top-full z-30 mt-1" />}
    </span>
  );
}

const MENU_WIDTH = 224;

/** #14842: the same menu at a point in the window (a right-click on a seat tab). `startAt` opens a
 *  second level straight away: the hover stop opens on Stop's confirmation. */
export function PointMenu({ at, label, items, startAt, onClose }: {
  at: { x: number; y: number }; label: string; items: ActionItem[]; startAt?: string; onClose: () => void;
}) {
  const [level, setLevel] = useState<Level>(() => items.find(i => i.id === startAt && !i.disabledReason)?.sub ?? null);
  const root = useRef<HTMLDivElement>(null);
  useDismiss(root, true, onClose);
  const left = Math.max(4, Math.min(at.x, window.innerWidth - MENU_WIDTH - 4));
  return (
    <div ref={root} data-point-menu>
      <MenuPanel label={label} items={items} level={level} onLevel={setLevel} onDone={onClose} className="fixed z-[60]" style={{ left, top: at.y }} />
    </div>
  );
}

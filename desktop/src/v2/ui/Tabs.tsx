import { Icon as UIIcon } from "./Icon";
// One tab bar joined to its pane: the active tab wears the pane's background, an accent line
// on top and no bottom border, so it reads as part of the pane below (#14241).
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type MutableRefObject, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { IconButton } from "./IconButton";
import { Select } from "./Select";

export type TabSpec<T extends string = string> = {
  /** Matched against activeId and passed to onSelect and onClose. */
  id: T;
  disabled?: boolean;
  label: string;
  title?: string;
  /** The tab button's DOM id, for a panel that links back via aria-labelledby. */
  buttonId?: string;
  /** The id of the panel this tab controls. */
  controls?: string;
  /** Avatar or icon before the label. */
  leading?: ReactNode;
  /** Small trailing sub label: a status word or a count. */
  sub?: ReactNode;
  /** An independent action beside the tab button. */
  beside?: ReactNode;
  /** Show a close button; the bar's onClose receives the tab's id. */
  close?: boolean;
  closeLabel?: string;
  /** The dirty dot, titled "Unsaved changes". */
  dirty?: boolean;
  /** Stacked variant only: the second line, under the label. */
  line2?: ReactNode;
  /** Stacked variant only: shown in a fixed card below the strip after the tab has been hovered for a short rest. */
  hoverCard?: ReactNode;
  /** #14365: stacked variant only: the tab is just its leading mark (about 40px wide), named for assistive tech by ariaLabel. */
  iconOnly?: boolean;
  /** The tab's top edge colour (a seat's brand colour): full on the active tab, at ~70% on the rest. */
  topColor?: string;
  ariaLabel?: string;
  /** #13917: a short caption that stays visible on the tab, even an icon-only one: where a seat runs.
   *  #14265: two lines ("sub-agent", "1m 12s") stack under an icon-only tab and join with " · " elsewhere. */
  badge?: string | readonly string[];
  /** #14842 stacked variant only: a right-click on the tab (a seat's Stop / Swap menu). */
  onContextMenu?: (e: MouseEvent<HTMLDivElement>) => void;
  /** #14842 stacked variant only: a small control on the tab's top-left corner, shown on hover or keyboard focus. */
  corner?: ReactNode;
  /** #14842 stacked variant only: the tab's menu is open, so its hover card stays closed. */
  menuOpen?: boolean;
};

export type TabsProps<T extends string> = {
  /** Accessible name of the tab list. */
  label: string;
  tabs: readonly TabSpec<T>[];
  activeId: T | null | undefined;
  onSelect: (id: T) => void;
  /** Without it no close button renders, even on tabs marked close. */
  onClose?: (id: T) => void;
  /** The pane background token: the active tab wears it and covers the bar's bottom border. */
  pane: string;
  /** Node before the tabs, e.g. a reveal-sidebar button. */
  lead?: ReactNode;
  /** Actions right beside the tabs, e.g. an offline count or an add button. */
  actions?: ReactNode;
  /** Far-right actions after the flexible gap. */
  end?: ReactNode;
  /** Extra classes for the strip: its height, padding or background. */
  barClassName?: string;
  /** #14351: two-line tabs (label over line2), 120 to 220px wide, hover wash, optional hover card. */
  stacked?: boolean;
  /** Stacked and crowded: inactive tabs shrink to a shared narrow width and hide line 2. */
  crowded?: boolean;
  /** File tabs keep readable widths and expose overflow navigation. */
  documents?: boolean;
  variant?: "lenses" | "objects" | "documents" | "seats";
  activation?: "automatic" | "manual";
};

const REST_MS = 400;
/** #14365: an icon tab holds a full 64px seat astronaut (typing, tapping, waving), not just a head. */
export const ICON_TAB_WIDTH = 76;

/** Calls show after the pointer has rested on the element for REST_MS; hide on leave.
 *  #14842: a press or a right-click hides it and keeps it hidden until the pointer leaves and comes back,
 *  so the card never sits over the menu that press opened. */
function useRest() {
  const [shown, setShown] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => { if (timer.current !== null) { clearTimeout(timer.current); timer.current = null; } };
  const hush = () => { clear(); setShown(false); };
  useEffect(() => clear, []);
  return { shown, hush, props: {
    onPointerEnter: () => { clear(); timer.current = setTimeout(() => setShown(true), REST_MS); },
    onPointerLeave: hush,
    onPointerDown: hush,
  } };
}

function StackedTab<T extends string>({ t, on, i, tabbable, p, buttons, onKeyNav }: {
  t: TabSpec<T>; on: boolean; i: number; tabbable: number; p: TabsProps<T>;
  buttons: MutableRefObject<Array<HTMLButtonElement | null>>; onKeyNav: (e: KeyboardEvent<HTMLButtonElement>, i: number) => void;
}) {
  const rest = useRest();
  const box = useRef<HTMLDivElement | null>(null);
  const small = p.crowded && !on && !t.iconOnly;
  // #14842: while the tab's menu is open the card stays down, and it does not come back when the menu closes
  // until the pointer leaves and re-enters.
  useEffect(() => { if (t.menuOpen) rest.hush(); }, [t.menuOpen]); // eslint-disable-line react-hooks/exhaustive-deps
  const rect = rest.shown && t.hoverCard && !t.menuOpen ? box.current?.getBoundingClientRect() : undefined;
  // #14842: the card opens below the whole strip, never over it, so it can't cover a neighbour tab or a menu.
  const below = rect ? Math.max(rect.bottom, box.current?.closest('[role="tablist"]')?.getBoundingClientRect().bottom ?? 0) : 0;
  const style: CSSProperties = t.iconOnly
    // #14265: a close button floats on the corner, so a helper's icon tab is as wide as a seat's.
    ? { transitionDuration: "var(--v2-dur-1)", width: t.beside ? undefined : ICON_TAB_WIDTH }
    : { transitionDuration: "var(--v2-dur-1)", minWidth: small ? 96 : 120, maxWidth: small ? 120 : 220 };
  if (on) Object.assign(style, { background: p.pane, borderBottom: `1px solid ${p.pane}`, marginBottom: "-1px" });
  // A plain #rrggbb softens to ~70% with an alpha byte; anything else is used as given.
  if (t.topColor) style.borderTopColor = on || !/^#[0-9a-f]{6}$/i.test(t.topColor) ? t.topColor : `${t.topColor}b3`;
  return (
    <div ref={box} {...rest.props} data-active={on || undefined} onContextMenu={e => { rest.hush(); t.onContextMenu?.(e); }}
      className={`group relative flex shrink-0 items-center rounded-t-md border-x border-t-2 transition-colors ${on ? "border-x-[var(--v2-edge)] border-t-[var(--v2-accent)]" : "border-x-transparent border-t-transparent hover:bg-[var(--v2-row-hover)]"}`}
      style={style}>
      {/* #14842: an icon tab with a caption holds its mark at the top, so the caption never covers a working seat's typing hands. */}
      <button type="button" role="tab" disabled={t.disabled} id={t.buttonId} aria-selected={on} aria-controls={t.controls} aria-label={t.ariaLabel} title={t.title}
        tabIndex={i === tabbable ? 0 : -1} ref={el => { buttons.current[i] = el; }}
        onClick={() => { p.onSelect(t.id); }} onKeyDown={e => onKeyNav(e, i)}
        className={`v2-control flex h-full min-w-0 flex-1 border-0 bg-transparent ${t.iconOnly && t.badge ? "items-start pt-0 pb-1" : "items-center py-1"} ${t.iconOnly ? "justify-center px-1" : "gap-2 px-2.5 text-left"}`}>
        {t.leading}
        {!t.iconOnly && <span className="flex min-w-0 flex-1 flex-col">
          <span className={`truncate text-v2-body font-semibold ${on ? "text-[var(--v2-text)]" : "text-[var(--v2-text-2)]"}`}>{t.label}</span>
          {!small && t.line2 && <span className="truncate text-v2-small text-[var(--v2-muted)]">{t.line2}</span>}
        </span>}
        {!t.iconOnly && t.sub}
      </button>
      {t.badge && <span data-tab-badge className="pointer-events-none absolute bottom-0.5 left-1/2 flex max-w-full -translate-x-1/2 flex-col items-center rounded-sm bg-[var(--v2-panel-2)] px-1 text-v2-micro leading-tight text-[var(--v2-muted)]">
        {[t.badge].flat().map(line => <span key={line} className="max-w-full truncate">{line}</span>)}
      </span>}
      {t.beside}
      {t.corner && <span data-tab-corner className="absolute left-0 top-0 opacity-100" style={{ transitionDuration: "var(--v2-dur-1)" }}>{t.corner}</span>}
      {t.close && p.onClose && (
        <IconButton className={t.iconOnly ? "absolute right-0 top-0" : undefined} label={t.closeLabel ?? `Close ${t.label}`} title={t.closeLabel ?? "Close tab"} size={24} tabIndex={-1} onClick={() => p.onClose?.(t.id)}>
          <UIIcon icon={X} size={16} aria-hidden />
        </IconButton>
      )}
      {rect && (
        <div role="tooltip" className="v2-hovercard pointer-events-none fixed z-40" style={{ left: rect.left, top: below + 4 }}>{t.hoverCard}</div>
      )}
    </div>
  );
}

export function Tabs<T extends string>(input: TabsProps<T>) {
  const variant = input.variant ?? (input.stacked ? "seats" : input.documents ? "documents" : "objects");
  const [focused, setFocused] = useState<T | null>(null);
  const pendingFocus = useRef<T | null>(null);
  const focusEmpty = useRef(false);
  const p = { ...input, onSelect: (id: T) => { setFocused(id); input.onSelect(id); }, stacked: variant === "seats", documents: variant === "documents", onClose: input.onClose ? close : undefined };
  function close(id: T) {
    const at = input.tabs.findIndex(tab => tab.id === id);
    const next = input.tabs.slice(at + 1).find(tab => !tab.disabled) ?? input.tabs.slice(0, at).reverse().find(tab => !tab.disabled);
    if (next) {
      pendingFocus.current = next.id;
      setFocused(next.id);
      if (id === input.activeId) input.onSelect(next.id);
    }
    if (!next) focusEmpty.current = true;
    input.onClose?.(id);
  }
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const strip = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const measure = () => {
      setOverflow(el.scrollWidth > el.clientWidth);
      const active = buttons.current[p.tabs.findIndex(t => t.id === p.activeId)];
      active?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [p.documents, p.tabs, p.activeId]);
  useEffect(() => {
    if (focusEmpty.current && !p.tabs.length) { strip.current?.focus(); focusEmpty.current = false; }
    const id = pendingFocus.current;
    if (!id) return;
    const at = p.tabs.findIndex(tab => tab.id === id);
    buttons.current[at]?.focus();
    pendingFocus.current = null;
  }, [p.tabs]);
  const key = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const current = p.tabs[i];
    if (e.key === "Delete" && current.close && p.onClose) { e.preventDefault(); p.onClose(current.id); return; }
    if (p.activation === "manual" && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); p.onSelect(current.id); return; }
    const enabled = p.tabs.map((tab, index) => ({ tab, index })).filter(item => !item.tab.disabled);
    const at = enabled.findIndex(item => item.index === i);
    const to = e.key === "Home" ? 0 : e.key === "End" ? enabled.length - 1
      : e.key === "ArrowRight" ? (at + 1) % enabled.length : e.key === "ArrowLeft" ? (at - 1 + enabled.length) % enabled.length : -1;
    const next = enabled[to];
    if (!next) return;
    e.preventDefault();
    setFocused(next.tab.id);
    if (p.activation !== "manual") p.onSelect(next.tab.id);
    buttons.current[next.index]?.focus();
  };
  const active = p.activation === "manual" && focused ? focused : p.activeId;
  const tabbable = Math.max(p.tabs.findIndex(t => t.id === active && !t.disabled), p.tabs.findIndex(t => !t.disabled));
  return (
    <div data-variant={variant} className={`v2-tabs flex min-w-0 shrink-0 items-stretch gap-1.5 border-b border-[var(--v2-edge)] bg-[var(--v2-chrome)] ${p.barClassName ?? ""}`}>
      {p.lead && <div className={`flex shrink-0 items-center ${p.documents ? "min-w-0 max-w-[32%]" : ""}`}>{p.lead}</div>}
      <div ref={strip} role="tablist" tabIndex={p.tabs.length ? undefined : 0} aria-label={p.label} className={`flex min-w-0 items-stretch overflow-x-auto overflow-y-hidden ${p.documents ? "flex-1" : "gap-0.5 pt-1"}`}>
        {p.tabs.map((t, i) => {
          const on = t.id === p.activeId;
          if (p.stacked) return <StackedTab key={t.id} t={t} on={on} i={i} tabbable={tabbable} p={p} buttons={buttons} onKeyNav={key} />;
          return (
            <div key={t.id} data-active={on || undefined} className={`flex shrink-0 items-center border-x border-t-2 ${p.documents ? "min-w-[92px] max-w-60 border-r-[var(--v2-edge)]" : "rounded-t-md"} ${on ? "border-x-[var(--v2-edge)] border-t-[var(--v2-accent)]" : `${p.documents ? "border-l-transparent" : "border-x-transparent"} border-t-transparent hover:bg-[var(--v2-raised)]`}`}
              style={on ? { background: p.pane, borderBottom: `1px solid ${p.pane}`, marginBottom: "-1px" } : undefined}>
              <button type="button" role="tab" disabled={t.disabled} id={t.buttonId} aria-selected={on} aria-controls={t.controls} aria-label={t.ariaLabel} title={t.title}
                tabIndex={i === tabbable ? 0 : -1} ref={el => { buttons.current[i] = el; }}
                onClick={() => { p.onSelect(t.id); }} onKeyDown={e => key(e, i)}
                className={`v2-control flex h-full min-w-0 flex-1 items-center gap-1.5 border-0 px-3 py-1.5 text-v2-body font-medium ${on ? "text-[var(--v2-text)]" : "bg-transparent text-[var(--v2-muted)] hover:text-[var(--v2-text)]"}`}>
                {t.leading}
                <span className="max-w-[160px] truncate">{t.label}</span>
                {t.sub}
                {t.badge && <span data-tab-badge className="shrink-0 text-v2-small text-[var(--v2-muted)]">{[t.badge].flat().join(" · ")}</span>}
                {t.dirty && <span title="Unsaved changes" aria-label="Unsaved changes" role="img" className="h-[6px] w-[6px] shrink-0 rounded-full bg-[var(--v2-accent)]" />}
              </button>
              {t.close && p.onClose && (
                <IconButton label={t.closeLabel ?? `Close ${t.label}`} title={t.closeLabel ?? "Close tab"} size={24} tabIndex={-1} onClick={() => p.onClose?.(t.id)}>
                  <UIIcon icon={X} size={16} aria-hidden />
                </IconButton>
              )}
            </div>
          );
        })}
      </div>
      {overflow && <div className="flex shrink-0 items-center">
        <IconButton label="Scroll tabs left" title="Scroll tabs left" size={24} onClick={() => strip.current?.scrollBy({ left: -180, behavior: "auto" })}><UIIcon icon={ChevronLeft} size={14} aria-hidden /></IconButton>
        <IconButton label="Scroll tabs right" title="Scroll tabs right" size={24} onClick={() => strip.current?.scrollBy({ left: 180, behavior: "auto" })}><UIIcon icon={ChevronRight} size={14} aria-hidden /></IconButton>
        <Select aria-label={`All ${p.label}`} value={p.activeId ?? ""} onChange={event => {
          const next = p.tabs.find(tab => tab.id === event.target.value);
          if (next) { p.onSelect(next.id); buttons.current[p.tabs.indexOf(next)]?.focus(); }
        }}><option value="" disabled>Select tab</option>{p.tabs.map(tab => <option key={tab.id} value={tab.id} disabled={tab.disabled}>{tab.label}</option>)}</Select>
      </div>}
      {p.actions && <div className="flex shrink-0 items-center gap-1.5 self-center">{p.actions}</div>}
      {!p.documents && <span className="flex-1" />}
      {p.end && <div className="flex shrink-0 items-center gap-2">{p.end}</div>}
    </div>
  );
}

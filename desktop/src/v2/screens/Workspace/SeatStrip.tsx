import { Icon as UIIcon } from "../../ui/Icon";
import { useMachineNames } from "../../../features/machines/MachineName";
// The seat strip: one tab per live seat, +N offline, add seat, the layout switch (#13987).
// #14241: seats read as tabs joined to the workspace pane below, not pills.
// #14365: a crew seat tab is just its compact astronaut; the name and what it is doing live in the aria-label, the hover card and the seat bar.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Clapperboard, Columns2, Ellipsis, Grid2x2, Globe, Plus, Square } from "lucide-react";
import type { Card, Message, Proposal } from "../../../shared/api/client";
import { ago } from "../../../shared/time";
import { activityLine, seatState, type SeatState } from "../../ui/identity";
import { IconButton } from "../../ui/IconButton";
import { SeatAstronaut, seatBrandColor } from "../../ui/SeatAstronaut";
import { StatusGlyph } from "../../ui/StatusGlyph";
import { useMotionFrame } from "../../ui/motionTicker";
import { Tabs, type TabSpec } from "../../ui/Tabs";
import "./workspaceMotion.css";
import type { SeatPreview } from "./previewStore";
import { ActionMenu, PointMenu } from "./ActionMenu";
import { seatMenuItems } from "./SeatBar";
import { SeatPicker } from "../Agents/SeatPicker";
import { PopMenu } from "./PopMenu";
import { SeatHoverCard } from "./SeatHoverCard";
import { agentStatusLine, elapsed, isCollapsedAgent, isIdleOverflow, liveSeats, nextIdleExpiry, offlineNote, offlineSeats, orderSeatTabs, showsPlaces, type Layout, type SeatView } from "./seatModel";
import { SEAT_IDLE_CUTOFF_MS, useSeatIdleCutoff } from "./seatVisibility";
import type { Crew } from "./useCrew";
import { cardOf, type MayDo } from "./useWorkspaceData";

const LAYOUTS: readonly { value: Layout; title: string; icon: ReactNode }[] = [
  { value: "focus", title: "Focus: one seat", icon: <UIIcon icon={Square} size={12} aria-hidden /> },
  { value: "split", title: "Split: two seats side by side", icon: <UIIcon icon={Columns2} size={12} aria-hidden /> },
  { value: "grid", title: "Grid: every seat", icon: <UIIcon icon={Grid2x2} size={12} aria-hidden /> },
];

/** More tabs than this and the inactive labelled tabs (helpers, agents) shrink to a shared width; icon tabs never shrink. */
const CROWDED_TABS = 6;

const TICK_MS = 30_000;
const LIVE_TICK_MS = 1_000;
const TAB_LABEL_CHARS = 28;

/** Live elapsed times tick; an idle cutoff gets one wake at its expiry instead of a permanent clock. */
function useNow(active: boolean, live: boolean, wakeAt: number | undefined): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const iv = setInterval(() => setNow(Date.now()), live ? LIVE_TICK_MS : TICK_MS);
    return () => clearInterval(iv);
  }, [active, live]);
  useEffect(() => {
    if (wakeAt === undefined) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, wakeAt - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [wakeAt, now]);
  return now;
}

const shortLabel = (s: SeatView) => (s.agentInfo && s.label.length > TAB_LABEL_CHARS ? `${s.label.slice(0, TAB_LABEL_CHARS - 1)}…` : s.label);

/** Helpers carry no start time, so a helper's elapsed counts from when this app first saw its pane. */
const helperSeen = new Map<string, number>();
const helperRunning = (s: SeatView) => s.isHelper && s.words !== "finished";

/** #14265: what sits under a helper or sub-agent tab where a seat names its machine: its kind over
 *  "1m 12s" while it runs, "done" or "failed" once it ends. */
function underLine(s: SeatView, now: number): readonly string[] {
  if (s.agentInfo) {
    const a = s.agentInfo;
    const when = a.state === "running" ? (a.startedMs === null ? "running" : elapsed(now - a.startedMs)) : a.state === "failed" ? "failed" : "done";
    return ["sub-agent", when];
  }
  if (!helperRunning(s)) return ["helper", "done"];
  const seen = helperSeen.get(s.key) ?? now;
  helperSeen.set(s.key, seen);
  return ["helper", elapsed(now - seen)];
}

/** #14365: "Preview seat states" walks every tab through the five states, staggered by tab so several
 *  show at once. Pictures only: no agent is touched. Three rounds, then it stops by itself. */
const PREVIEW_ORDER = ["working", "waiting", "needs", "ready", "idle"] as const satisfies readonly SeatState[];
const PREVIEW_STEP_MS = 3500;
const PREVIEW_STEPS = PREVIEW_ORDER.length * 3;
const previewState = (step: number, tabIndex: number): SeatState => PREVIEW_ORDER[(step + tabIndex) % PREVIEW_ORDER.length];

type StatePreview = { step: number | null; start: () => void; stop: () => void };
function usePreview(): StatePreview {
  const [step, setStep] = useState<number | null>(null);
  useEffect(() => {
    if (step === null) return;
    if (step >= PREVIEW_STEPS) { setStep(null); return; }
    const t = setTimeout(() => setStep(n => (n === null ? null : n + 1)), PREVIEW_STEP_MS);
    return () => clearTimeout(t);
  }, [step]);
  return { step, start: () => setStep(0), stop: () => setStep(null) };
}

/** #14516 follow-up: a narrow window showed two seat tabs and scrolled the rest out of sight. Tabs past
 *  the room left beside the strip's actions now fold into a "+N" menu; the selected tab always stays. */
const TAB_GAP = 2;
const MORE_WIDTH = 44;
const UNMEASURED_TAB = 120;

/** Which tab ids fit the bar, in order. Pure: widths are the tabs' measured widths. */
export function fitTabs(ids: readonly string[], widths: (id: string) => number, room: number, active: string | undefined, moreWidth = MORE_WIDTH): string[] {
  const w = (id: string) => widths(id) + TAB_GAP;
  if (ids.reduce((sum, id) => sum + w(id), 0) <= room) return [...ids];
  const budget = room - moreWidth;
  const shown: string[] = [];
  let used = 0;
  for (const id of ids) {
    if (used + w(id) > budget) break;
    shown.push(id);
    used += w(id);
  }
  if (active && ids.includes(active) && !shown.includes(active)) {
    while (shown.length && used + w(active) > budget) used -= w(shown.pop() ?? active);
    shown.push(active);
  }
  if (!shown.length && ids.length) shown.push(ids[0]);
  return ids.filter(id => shown.includes(id));
}

/** The room the tablist may use: the bar's inner width less every sibling except the flexible gap. */
function tabRoom(bar: HTMLElement, list: HTMLElement): number {
  const css = getComputedStyle(bar);
  const gap = parseFloat(css.columnGap) || 0;
  let room = bar.clientWidth - (parseFloat(css.paddingLeft) || 0) - (parseFloat(css.paddingRight) || 0);
  const kids = [...bar.children].filter((k): k is HTMLElement => k instanceof HTMLElement);
  for (const kid of kids) {
    if (kid === list || kid.classList.contains("flex-1")) continue;
    room -= kid.offsetWidth;
  }
  return room - gap * Math.max(0, kids.length - 1);
}

function useFittedTabs(wrap: RefObject<HTMLDivElement | null>, ids: readonly string[], active: string | undefined) {
  const widths = useRef(new Map<string, number>());
  const [room, setRoom] = useState(Number.POSITIVE_INFINITY);
  const [wrapActions, setWrapActions] = useState(false);
  const shown = fitTabs(ids, id => widths.current.get(id) ?? UNMEASURED_TAB, room, active, wrapActions ? 0 : MORE_WIDTH);
  const shownKey = shown.join("\n");
  useLayoutEffect(() => {
    const el = wrap.current;
    const first = el?.firstElementChild;
    const bar = first instanceof HTMLElement ? first : null;
    const list = bar?.querySelector<HTMLElement>('[role="tablist"]');
    if (!el || !bar || !list) return;
    const measure = () => {
      // Not laid out (a hidden pane, or a DOM without layout): nothing to fold against.
      if (bar.clientWidth === 0) { setRoom(Number.POSITIVE_INFINITY); return; }
      [...list.children].forEach((child, i) => {
        const width = child instanceof HTMLElement ? child.offsetWidth : 0;
        if (width > 0 && shown[i]) widths.current.set(shown[i], width);
      });
      // Keep the orchestrator and the selected seat together even at the column minimum.
      setWrapActions(bar.clientWidth < 480);
      if (wrapActions) { setRoom(list.clientWidth); return; }
      const more = el.querySelector<HTMLElement>("[data-tabs-more]");
      setRoom(tabRoom(bar, list) + (more?.offsetWidth ?? 0) + (more ? parseFloat(getComputedStyle(bar).columnGap) || 0 : 0));
    };
    measure();
    window.addEventListener("resize", measure);
    const observer = "ResizeObserver" in window ? new ResizeObserver(measure) : null;
    observer?.observe(bar);
    return () => { window.removeEventListener("resize", measure); observer?.disconnect(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- shownKey stands for shown
  }, [wrap, shownKey, wrapActions]);
  return { fitted: shown, wrapActions };
}

/** #14916: a needs-you ring plays once per new request. The first sighting is kept outside React, so a
 *  remount (layout switch, hide and show) or a poll that repeats the same request never replays it. */
const PULSE_MS = 1100;
const pulseSeen = new Map<string, { request: string; at: number }>();
export function needsPulse(seat: string, request: string | null, now = Date.now()): boolean {
  if (request === null) { pulseSeen.delete(seat); return false; }
  const seen = pulseSeen.get(seat);
  if (!seen || seen.request !== request) { pulseSeen.set(seat, { request, at: now }); return true; }
  return now - seen.at < PULSE_MS;
}

/** The live layers a seat tab carries: the working sweep and sheen, and its status shape. Ready, idle and
 *  offline carry neither; the astronaut and the words say those. */
function WorkingBands() {
  const frame = useMotionFrame<HTMLSpanElement>();
  return <span ref={frame} className="ws-seat-motion" data-working="true" aria-hidden><span className="ws-sweep" /><span className="ws-sheen" /></span>;
}

function SeatMotion({ state, pulse }: { state: SeatState; pulse: boolean }) {
  return <>
    {state === "working" && <WorkingBands />}
    {(state === "working" || state === "needs") && (
      <span className="ws-seat-status" data-pulse={pulse || undefined} aria-hidden><StatusGlyph status={state} size={12} /></span>
    )}
  </>;
}

/** A sub-agent has no presence of its own: running reads as working, finished as ready, failed as idle. */
const agentState = (s: SeatView): SeatState => (s.agentInfo?.state === "running" ? "working" : s.agentInfo?.state === "failed" ? "idle" : "ready");

/** Full height under a one-line caption, shorter under a helper's two lines ("sub-agent", "28m 33s"),
 *  so the words sit below the astronaut in the 88px strip and never on it (#17901). */
export const TAB_ASTRONAUT = { oneLine: 64, twoLines: 50 } as const;

const ORDER_DEBOUNCE_MS = 150;
function useDebouncedSeatOrder(ordered: SeatView[]): SeatView[] {
  const orderKey = ordered.map(seat => seat.key).join("\n");
  const [heldKey, setHeldKey] = useState(orderKey);
  useEffect(() => {
    if (orderKey === heldKey) return;
    const timer = setTimeout(() => setHeldKey(orderKey), ORDER_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [orderKey, heldKey]);
  if (orderKey === heldKey) return ordered;
  const byKey = new Map(ordered.map(seat => [seat.key, seat]));
  const previous = heldKey.split("\n").filter(key => byKey.has(key));
  const retained = ordered.map(seat => seat.key).filter(key => previous.includes(key));
  const reordered = retained.some((key, index) => key !== previous[index]);
  if (!reordered) return ordered;
  return previous.flatMap(key => {
    const seat = byKey.get(key);
    return seat ? [seat] : [];
  });
}

export function BrowserButton({ open, onClick }: { open: boolean; onClick: () => void }) {
  return <button type="button" aria-label="Browser" aria-pressed={open} title="Browser (⌘L)" onClick={onClick}
    className="v2-control inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[var(--v2-control-edge)] bg-[var(--v2-panel-2)] px-2 py-1 text-v2-small text-[var(--v2-text)] hover:bg-[var(--v2-raised)]">
    <UIIcon icon={Globe} size={14} aria-hidden />Browser
  </button>;
}

export function SeatStrip({ project, seats, selectedKey, onSelect, layout, onLayout, crew, cards, mayDo, needs, proposals = [], pendingAsks = [], seenAt, previews = [], compact = false, onBrowser, browserOpen = false, liveButton }: {
  liveButton?: ReactNode;
  onBrowser?: () => void;
  browserOpen?: boolean;
  previews?: SeatPreview[];
  /** #14619: Developer's 36px strip: a small mark and short name per seat, no Focus / Split / Grid. */
  compact?: boolean;
  project: string; seats: SeatView[]; selectedKey: string | undefined; onSelect: (key: string) => void;
  layout: Layout; onLayout: (l: Layout) => void; crew: Crew;
  cards: Card[]; mayDo: MayDo;
  /** What each seat is waiting on you for, by seat key: "approve edit a.ts". */
  needs: Record<string, string>;
  proposals?: Proposal[];
  pendingAsks?: Message[];
  seenAt?: (session: string) => number | null;
}) {
  const offline = offlineSeats(seats);
  const idleCutoff = useSeatIdleCutoff();
  const idleCutoffMs = SEAT_IDLE_CUTOFF_MS[idleCutoff];
  const wakeAt = nextIdleExpiry(liveSeats(seats), { cards, needs, proposals, pendingAsks, seenAt, now: Date.now() }, idleCutoffMs);
  const now = useNow(seats.some(s => s.agentInfo || helperRunning(s)), seats.some(s => s.agentInfo?.state === "running" || helperRunning(s)), wakeAt);
  const folded = liveSeats(seats).filter(s => isCollapsedAgent(s, now, selectedKey));
  const shown = liveSeats(seats).filter(s => !folded.includes(s));
  const preview = usePreview();
  // #14842: the seat menu (Stop seat, Swap agent) opened on the tab itself: a right-click, or the hover stop.
  const [menu, setMenu] = useState<{ key: string; x: number; y: number; startAt?: string } | null>(null);
  const menuSeat = menu ? seats.find(s => s.key === menu.key) : undefined;
  const machineName = useMachineNames();
  const menuItems = menuSeat ? seatMenuItems(menuSeat, crew, machineName) : [];
  const quiet = "v2-control shrink-0 whitespace-nowrap rounded-md border-0 bg-transparent px-2 py-1 text-v2-small text-[var(--v2-text-2)] hover:bg-[var(--v2-raised)] hover:text-[var(--v2-text)]";
  // #14365: every tab is an astronaut now, crew seats, helpers and Claude sub-agents alike (a sub-agent
  // wears Claude's mark). The name rides on the aria-label and the hover card.
  const places = showsPlaces(seats);
  const ordered = useDebouncedSeatOrder(orderSeatTabs(shown, { cards, needs, proposals, pendingAsks, seenAt, now }));
  const idle = new Set(ordered.filter(s => isIdleOverflow(s, { cards, needs, proposals, pendingAsks, seenAt, now }, idleCutoffMs)).map(s => s.key));
  const strip = ordered.filter(s => !idle.has(s.key));
  const wrap = useRef<HTMLDivElement | null>(null);
  const { fitted, wrapActions } = useFittedTabs(wrap, strip.map(s => s.key), selectedKey);
  const hidden = ordered.filter(s => idle.has(s.key) || !fitted.includes(s.key));
  const allTabs: TabSpec[] = strip.map((s, i) => {
    const baseLive: SeatState = s.agentInfo ? agentState(s) : seatState(s);
    const live: SeatState = !s.agentInfo && !s.isHelper && s.presence !== "offline" && needs[s.key] ? "needs" : baseLive;
    const state = preview.step === null ? live : previewState(preview.step, i);
    const pulse = preview.step === null && !s.agentInfo && needsPulse(s.key, live === "needs" ? needs[s.key] ?? "needs you" : null);
    const vendor = s.agentInfo ? "claude" : s.brand;
    const kind = s.agentInfo ? "sub-agent" : s.isHelper ? "helper" : null;
    const line = s.isHelper ? s.words : s.agentInfo ? agentStatusLine(s.agentInfo, now) : activityLine(s, { needs: needs[s.key] });
    const hover = s.agentInfo ? undefined : <SeatHoverCard project={project} seat={s} card={cardOf(cards, s)} mayDo={mayDo} />;
    const place = places && !kind && s.place ? machineName(s.place) : undefined;
    const under = kind ? underLine(s, now) : undefined;
    const server = previews.find(p => p.seat === s.agent && p.running && !p.machine);
    const hasMenu = seatMenuItems(s, crew).length > 0;
    return {
      // #14265: helpers and sub-agents are icon tabs too, as wide as a seat's; the full name rides on the tooltip and aria-label.
      id: s.key, label: shortLabel(s), title: kind ? s.label : s.session, iconOnly: !compact,
      ariaLabel: `${s.label}${kind ? ` (${kind})` : ""}${place ? ` on ${place}` : ""}, ${line}`,
      badge: under ?? (!compact ? s.label : undefined),
      topColor: seatBrandColor(vendor) ?? undefined,
      close: crew.controlsVisible !== false && s.isHelper && !crew.busy,
      closeLabel: s.isHelper ? `${s.words === "finished" ? "Dismiss" : "Stop"} ${s.label}` : undefined,
      leading: compact
        ? <><SeatMotion state={state} pulse={pulse} /><SeatAstronaut vendor={vendor} name={s.label} state={state} size={18} surface={s.key === selectedKey ? "var(--v2-bg)" : "var(--v2-chrome)"} /></>
        : <><SeatMotion state={state} pulse={pulse} /><SeatAstronaut vendor={vendor} name={s.label} state={state} size={under ? TAB_ASTRONAUT.twoLines : TAB_ASTRONAUT.oneLine} variant="full" surface={s.key === selectedKey ? "var(--v2-bg)" : "var(--v2-chrome)"} /></>,
      sub: compact && needs[s.key] ? <span data-needs-you role="img" aria-label="needs you" title={needs[s.key]} className="h-[6px] w-[6px] shrink-0 rounded-full bg-[var(--v2-warn)]" /> : undefined,
      hoverCard: hover,
      menuOpen: menu?.key === s.key,
      beside: server ? <button type="button" aria-label={`Preview ${s.label}`} title={server.url} onClick={() => onSelect(s.key)}
        className="v2-hover inline-flex shrink-0 items-center rounded-md border-0 bg-transparent p-1 text-[var(--v2-ok)]">
        <UIIcon icon={Globe} size={14} aria-hidden />
      </button> : undefined,
      onContextMenu: hasMenu ? e => { e.preventDefault(); setMenu({ key: s.key, x: e.clientX, y: e.clientY }); } : undefined,
      corner: hasMenu && !compact ? (
        <button type="button" aria-label={`Stop ${s.label}`} title={crew.busy ? "Another seat action is running" : `Stop ${s.label}`} disabled={crew.busy}
          onClick={e => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ key: s.key, x: r.left, y: r.bottom + 4, startAt: "stop" }); }}
          className="v2-hover inline-flex size-[18px] items-center justify-center rounded-sm border-0 bg-transparent text-[var(--v2-muted)] hover:text-[var(--v2-bad)] disabled:opacity-45">
          <UIIcon icon={Square} size={12} fill="currentColor" aria-hidden />
        </button>
      ) : undefined,
    };
  });
  const tabs = allTabs.filter(t => fitted.includes(t.id));
  const bar = wrapActions
    ? `flex-wrap px-2 pb-1 [&>[role=tablist]]:basis-full ${compact ? "[&>[role=tablist]]:h-9" : "[&>[role=tablist]]:h-22"}`
    : compact ? "h-9 px-2" : "h-22 px-3";
  return (
    <div ref={wrap} className="contents" data-ws-seats>
    {menu && menuSeat && menuItems.length > 0 && (
      <PointMenu key={`${menu.key}-${menu.startAt ?? "menu"}-${menu.x}-${menu.y}`} at={menu} label={`${menuSeat.label} actions`} items={menuItems} startAt={menu.startAt} onClose={() => setMenu(null)} />
    )}
    <Tabs label="Seats" pane="var(--v2-bg)" tabs={tabs} activeId={selectedKey} onSelect={onSelect}
      barClassName={`relative [&>[role=tablist]>div]:relative ${bar}`}
      stacked={!compact} crowded={allTabs.length > CROWDED_TABS}
      onClose={key => { const helper = seats.find(s => s.key === key && s.isHelper); if (helper) void crew.stopHelper(helper.agent.slice("helper:".length)); }}
      actions={<>
        {hidden.length > 0 && (
          <PopMenu heading="More seats" empty="No more seats"
            items={hidden.map(s => ({ id: s.key, label: s.label, sub: s.agentInfo ? `sub-agent · ${agentStatusLine(s.agentInfo, now)}` : s.isHelper ? `helper · ${s.words}` : activityLine(s, { needs: needs[s.key] }), onPick: () => onSelect(s.key) }))}
            trigger={(p, open) => (
              <button type="button" {...p} data-tabs-more aria-label={`${hidden.length} more seats`} title={hidden.map(s => s.label).join("\n")} className={quiet} data-open={open || undefined}>+{hidden.length}</button>
            )} />
        )}
        {folded.length > 0 && (
          <PopMenu heading="Finished agents" empty="No finished agents"
            items={folded.map(s => ({ id: s.key, label: s.label, sub: s.agentInfo ? `${s.agentInfo.state === "failed" ? "failed" : "finished"} ${ago(s.agentInfo.lastActivityMs)}` : undefined, onPick: () => onSelect(s.key) }))}
            trigger={(p, open) => (
              <button type="button" {...p} title={folded.map(s => s.label).join("\n")} className={quiet} data-open={open || undefined}>+{folded.length} finished</button>
            )} />
        )}
        {crew.controlsVisible !== false && offline.length > 0 && (
          <PopMenu heading="Offline seats" empty="No offline seats"
            items={offline.map(s => ({ id: s.key, label: `Start ${s.label}`, sub: offlineNote(s), disabledReason: crew.busy ? "Another seat action is running" : null, onPick: () => void crew.start(s.agent, s.machine ?? "") }))}
            trigger={(p, open) => (
              <button type="button" {...p} title={offline.map(s => `${s.label}, ${offlineNote(s)}`).join("\n")} className={quiet} data-open={open || undefined}>+{offline.length} offline</button>
            )} />
        )}
        {preview.step !== null && (
          <button type="button" onClick={preview.stop} title="Stop the state preview; the tabs go back to what each seat is really doing"
            className={`${quiet} inline-flex items-center gap-1.5 text-[var(--v2-accent-text)]`}>
            <UIIcon icon={Clapperboard} size={12} aria-hidden />Previewing · Stop
          </button>
        )}
        {crew.controlsVisible !== false && <SeatPicker crew={crew}
          trigger={p => (
            <IconButton {...p} label="Add a seat" title="Add a seat" variant="outline" round size="sm">
              <UIIcon icon={Plus} size={14} aria-hidden />
            </IconButton>
          )} />}

      </>}
      end={<>
        {!compact && <div role="group" aria-label="Layout" className="flex shrink-0 gap-px rounded-md border border-[var(--v2-control-edge)] bg-[var(--v2-panel-2)] p-px">
          {LAYOUTS.map(o => (
            <button key={o.value} type="button" aria-pressed={o.value === layout} aria-label={o.title.split(":")[0]} title={o.title} onClick={() => onLayout(o.value)}
              className={`v2-control inline-flex size-6 items-center justify-center rounded-sm border-0 ${o.value === layout ? "bg-[var(--v2-accent-solid)] text-[var(--v2-on-accent)]" : "bg-transparent text-[var(--v2-text-2)] hover:bg-[var(--v2-raised)] hover:text-[var(--v2-text)]"}`}>{o.icon}</button>
          ))}
        </div>}
        <ActionMenu label="Strip actions"
          items={[
            preview.step === null
              ? { id: "preview", label: "Preview seat states", icon: <UIIcon icon={Clapperboard} size={14} aria-hidden />, onPick: preview.start }
              : { id: "preview", label: "Stop the state preview", icon: <UIIcon icon={Clapperboard} size={14} aria-hidden />, onPick: preview.stop },
            { id: "all", label: "All seats", sub: { heading: "All seats", empty: "No seats yet",
              items: orderSeatTabs(seats, { cards, needs, proposals, pendingAsks, seenAt }).map(s => ({ id: s.key, label: s.label, onPick: () => onSelect(s.key) })) } },
          ]}
          trigger={p => (
            <IconButton {...p} label="More strip actions" title="More" size="sm">
              <UIIcon icon={Ellipsis} size={14} aria-hidden />
            </IconButton>
          )} />
        {liveButton}
        {onBrowser && <BrowserButton open={browserOpen} onClick={onBrowser} />}
      </>} />
    </div>
  );
}

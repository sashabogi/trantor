// The seat strip: one tab per live seat, +N offline, add seat, the layout switch (#13987).
// #14241: seats read as tabs joined to the workspace pane below, not pills.
// #14365: a crew seat tab is just its compact astronaut; the name and what it is doing live in the aria-label, the hover card and the seat bar.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Clapperboard, Columns2, Ellipsis, Grid2x2, Plus, Square } from "lucide-react";
import type { Card } from "../../../shared/api/client";
import { ago } from "../../../shared/time";
import { activityLine, seatState, type SeatState } from "../../ui/identity";
import { SeatAstronaut, seatBrandColor } from "../../ui/SeatAstronaut";
import { Tabs, type TabSpec } from "../../ui/Tabs";
import { PreviewChip } from "./PreviewChip";
import type { SeatPreview } from "./previewStore";
import { ActionMenu } from "./ActionMenu";
import { PopMenu } from "./PopMenu";
import { SeatHoverCard } from "./SeatHoverCard";
import { agentStatusLine, isCollapsedAgent, liveSeats, offlineNote, offlineSeats, showsPlaces, type Layout, type SeatView } from "./seatModel";
import type { Crew } from "./useCrew";
import { cardOf, type MayDo } from "./useWorkspaceData";

const LAYOUTS: readonly { value: Layout; title: string; icon: ReactNode }[] = [
  { value: "focus", title: "Focus: one seat", icon: <Square size={12} aria-hidden /> },
  { value: "split", title: "Split: two seats side by side", icon: <Columns2 size={12} aria-hidden /> },
  { value: "grid", title: "Grid: every seat", icon: <Grid2x2 size={12} aria-hidden /> },
];

/** More tabs than this and the inactive labelled tabs (helpers, agents) shrink to a shared width; icon tabs never shrink. */
const CROWDED_TABS = 6;

const TICK_MS = 30_000;
const TAB_LABEL_CHARS = 28;

/** #14265: a clock for sub-agent elapsed times and the 10 minute fold of finished ones; it ticks only while there are sub-agents. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const iv = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(iv);
  }, [active]);
  return now;
}

const shortLabel = (s: SeatView) => (s.agentInfo && s.label.length > TAB_LABEL_CHARS ? `${s.label.slice(0, TAB_LABEL_CHARS - 1)}…` : s.label);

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

function useFittedTabs(wrap: RefObject<HTMLDivElement | null>, ids: readonly string[], active: string | undefined): string[] {
  const widths = useRef(new Map<string, number>());
  const [room, setRoom] = useState(Number.POSITIVE_INFINITY);
  const shown = fitTabs(ids, id => widths.current.get(id) ?? UNMEASURED_TAB, room, active);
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
      const more = el.querySelector<HTMLElement>("[data-tabs-more]");
      setRoom(tabRoom(bar, list) + (more?.offsetWidth ?? 0) + (more ? parseFloat(getComputedStyle(bar).columnGap) || 0 : 0));
    };
    measure();
    window.addEventListener("resize", measure);
    const observer = "ResizeObserver" in window ? new ResizeObserver(measure) : null;
    observer?.observe(bar);
    return () => { window.removeEventListener("resize", measure); observer?.disconnect(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- shownKey stands for shown
  }, [wrap, shownKey]);
  return shown;
}

/** A sub-agent has no presence of its own: running reads as working, finished as ready, failed as idle. */
const agentState = (s: SeatView): SeatState => (s.agentInfo?.state === "running" ? "working" : s.agentInfo?.state === "failed" ? "idle" : "ready");

export function SeatStrip({ project, seats, selectedKey, onSelect, layout, onLayout, crew, cards, mayDo, needs, previews = [], compact = false }: {
  previews?: SeatPreview[];
  /** #14619: Developer's 36px strip: a small mark and short name per seat, no Focus / Split / Grid. */
  compact?: boolean;
  project: string; seats: SeatView[]; selectedKey: string | undefined; onSelect: (key: string) => void;
  layout: Layout; onLayout: (l: Layout) => void; crew: Crew;
  cards: Card[]; mayDo: MayDo;
  /** What each seat is waiting on you for, by seat key: "approve edit a.ts". */
  needs: Record<string, string>;
}) {
  const offline = offlineSeats(seats);
  const now = useNow(seats.some(s => s.agentInfo));
  const folded = liveSeats(seats).filter(s => isCollapsedAgent(s, now, selectedKey));
  const shown = liveSeats(seats).filter(s => !folded.includes(s));
  const preview = usePreview();
  const quiet = "shrink-0 whitespace-nowrap rounded-md border-0 bg-transparent px-2 py-1 text-v2-small text-[var(--v2-muted)] hover:bg-[var(--v2-row-hover)] hover:text-[var(--v2-text)]";
  // #14365: every tab is an astronaut now, crew seats, helpers and Claude sub-agents alike (a sub-agent
  // wears Claude's mark). The name rides on the aria-label and the hover card.
  const places = showsPlaces(seats);
  const ordered = [...shown.filter(s => !s.isHelper && !s.agentInfo), ...shown.filter(s => s.isHelper), ...shown.filter(s => s.agentInfo)];
  const wrap = useRef<HTMLDivElement | null>(null);
  const fitted = useFittedTabs(wrap, ordered.map(s => s.key), selectedKey);
  const hidden = ordered.filter(s => !fitted.includes(s.key));
  const allTabs: TabSpec[] = ordered.map((s, i) => {
    const live: SeatState = s.agentInfo ? agentState(s) : seatState(s);
    const state = preview.step === null ? live : previewState(preview.step, i);
    const vendor = s.agentInfo ? "claude" : s.brand;
    const kind = s.agentInfo ? "sub-agent" : s.isHelper ? "helper" : null;
    const line = s.isHelper ? s.words : s.agentInfo ? agentStatusLine(s.agentInfo, now) : activityLine(s, { needs: needs[s.key] });
    const hover = s.agentInfo ? undefined : <SeatHoverCard project={project} seat={s} card={cardOf(cards, s)} mayDo={mayDo} />;
    const place = places && !kind ? s.place : undefined;
    const offers = previews.filter(p => p.seat === s.agent && p.running && p.offered);
    return {
      id: s.key, label: shortLabel(s), title: s.agentInfo ? s.label : s.session, iconOnly: !compact && !s.isHelper && !s.agentInfo,
      ariaLabel: `${s.label}${kind ? ` (${kind})` : ""}${place ? ` on ${place}` : ""}, ${line}`,
      badge: place,
      topColor: seatBrandColor(vendor) ?? undefined,
      close: s.isHelper && !crew.busy,
      closeLabel: s.isHelper ? `${s.words === "finished" ? "Dismiss" : "Stop"} ${s.label}` : undefined,
      line2: s.isHelper ? `helper · ${s.words}` : s.agentInfo ? `sub-agent · ${line}` : undefined,
      leading: compact
        ? <SeatAstronaut vendor={vendor} name={s.label} state={state} size={18} surface={s.key === selectedKey ? "var(--v2-bg)" : "var(--v2-chrome)"} />
        : <SeatAstronaut vendor={vendor} name={s.label} state={state} size={64} variant="full" surface={s.key === selectedKey ? "var(--v2-bg)" : "var(--v2-chrome)"} />,
      sub: compact && needs[s.key] ? <span data-needs-you role="img" aria-label="needs you" title={needs[s.key]} className="h-[6px] w-[6px] shrink-0 rounded-full bg-[var(--v2-warn)]" /> : undefined,
      hoverCard: hover,
      beside: offers.length ? offers.map(p => <PreviewChip key={p.url} project={project} preview={p} />) : undefined,
    };
  });
  const tabs = allTabs.filter(t => fitted.includes(t.id));
  return (
    <div ref={wrap} className="contents">
    <Tabs label="Seats" pane="var(--v2-bg)" barClassName={compact ? "h-9 px-2" : "h-22 px-3"} tabs={tabs} activeId={selectedKey} onSelect={onSelect}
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
        {offline.length > 0 && (
          <PopMenu heading="Offline seats" empty="No offline seats"
            items={offline.map(s => ({ id: s.key, label: `Start ${s.label}`, sub: offlineNote(s), disabledReason: crew.busy ? "Another seat action is running" : null, onPick: () => void crew.start(s.agent) }))}
            trigger={(p, open) => (
              <button type="button" {...p} title={offline.map(s => `${s.label}, ${offlineNote(s)}`).join("\n")} className={quiet} data-open={open || undefined}>+{offline.length} offline</button>
            )} />
        )}
        {preview.step !== null && (
          <button type="button" onClick={preview.stop} title="Stop the state preview; the tabs go back to what each seat is really doing"
            className={`${quiet} inline-flex items-center gap-1.5 text-[var(--v2-accent)]`}>
            <Clapperboard size={12} aria-hidden />Previewing · Stop
          </button>
        )}
        <PopMenu heading="Add a seat" empty={crew.unavailableReason?.() ?? "Reading installed agents"}
          items={crew.available.map(a => ({ id: a.id, label: a.label, sub: `starts ${a.launch}`, disabledReason: crew.busy ? "Another seat action is running" : null, onPick: () => void crew.start(a.id) }))}
          trigger={p => (
            <button type="button" {...p} aria-label="Add a seat" title="Add a seat"
              className="v2-hover inline-flex size-[26px] shrink-0 items-center justify-center rounded-full border border-[var(--v2-edge-2)] bg-transparent text-[var(--v2-muted)]">
              <Plus size={13} strokeWidth={2.2} aria-hidden />
            </button>
          )} />
      </>}
      end={<>
        {!compact && <div role="group" aria-label="Layout" className="flex shrink-0 gap-px rounded-md border border-[var(--v2-edge)] bg-[var(--v2-panel-2)] p-px">
          {LAYOUTS.map(o => (
            <button key={o.value} type="button" aria-pressed={o.value === layout} aria-label={o.title.split(":")[0]} title={o.title} onClick={() => onLayout(o.value)}
              className={`inline-flex size-6 items-center justify-center rounded-sm border-0 transition-colors ${o.value === layout ? "bg-[var(--v2-hover)] text-[var(--v2-text)]" : "bg-transparent text-[var(--v2-muted)] hover:text-[var(--v2-text)]"}`}
              style={{ transitionDuration: "var(--v2-dur-2)" }}>{o.icon}</button>
          ))}
        </div>}
        <ActionMenu label="Strip actions"
          items={[
            preview.step === null
              ? { id: "preview", label: "Preview seat states", icon: <Clapperboard size={13} aria-hidden />, onPick: preview.start }
              : { id: "preview", label: "Stop the state preview", icon: <Clapperboard size={13} aria-hidden />, onPick: preview.stop },
            { id: "all", label: "All seats", sub: { heading: "All seats", empty: "No seats yet",
              items: seats.map(s => ({ id: s.key, label: s.label, onPick: () => onSelect(s.key) })) } },
          ]}
          trigger={p => (
            <button type="button" {...p} aria-label="More strip actions" title="More"
              className="v2-hover inline-flex size-6 shrink-0 items-center justify-center rounded-md border-0 bg-transparent text-[var(--v2-muted)]">
              <Ellipsis size={14} aria-hidden />
            </button>
          )} />
      </>} />
    </div>
  );
}

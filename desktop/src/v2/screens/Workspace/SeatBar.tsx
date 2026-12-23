import { Icon as UIIcon } from "../../ui/Icon";
import { useMachineNames } from "../../../features/machines/MachineName";
// Views and quiet work context below the pinned agent tab.
import { useEffect, useRef, useState } from "react";
import { GitCompare, TerminalSquare, Code2, Ellipsis, GitBranch, MessageCircle, RefreshCw, Shuffle, Square, SquareKanban, X } from "lucide-react";
import type { Card } from "../../../shared/api/client";
import { Button } from "../../ui/Button";
import { IconButton } from "../../ui/IconButton";
import { Seg, type SegOption } from "../../ui/Seg";
import { seatAgent, seatState } from "../../ui/identity";
import type { Navigate } from "../../routes";
import { openCardSheet } from "../../shell/cardIntent";
import { setOpenIntent } from "../../shell/openIntent";
import { redrawTerminals } from "../../../features/workspace/terminalRedraw";
import { ActionMenu, type ActionItem } from "./ActionMenu";
import { useBranch, worktreeAgent } from "./seatFacts";
import { takesSeatMessage, type SeatView } from "./seatModel";
import { cardLine } from "./sessionTitle";
import type { Crew } from "./useCrew";

export type WorkTab = "terminal" | "changes" | "browser";

function viewTabs(seat: SeatView): { id: WorkTab; label: string }[] {
  const tabs: { id: WorkTab; label: string }[] = [{ id: "terminal", label: seat.isOrchestrator ? "Session" : "Terminal" }];
  if (!seat.isHelper && !seat.isOrchestrator) tabs.push({ id: "changes", label: "Changes" });
  return tabs;
}

/** The items of the seat's "..." menu: Swap agent and Stop seat. The orchestrator has none (it is managed from its own window) and a helper is stopped from its tab.
 *  #14842: the seat tab's right-click menu and hover stop open these same items. */
export function seatMenuItems(seat: SeatView, crew: Crew, machineName: (label: string) => string = label => label): ActionItem[] {
  if (crew.controlsVisible === false || seat.isOrchestrator || seat.isHelper || seat.agentInfo) return [];
  const name = seat.label;
  const busy = crew.busy ? "Another seat action is running" : null;
  return [
    { id: "swap", label: "Swap agent", icon: <UIIcon icon={Shuffle} size={14} aria-hidden />, sub: {
      heading: `Swap ${name} · stays on ${machineName(seat.place || seat.machine || "this machine")}`, empty: "No other agent is installed, enabled and within quota",
      items: (crew.choices ?? crew.available.map(a => ({ ...a, disabledReason: null }))).filter(a => a.id !== seatAgent(seat.session)).map(a => ({ id: a.id, label: a.label,
        disabledReason: busy || a.disabledReason,
        sub: { heading: `Swap ${name} to ${a.label}?`, items: [{ id: "confirm-swap", label: `Swap to ${a.label}`, disabledReason: busy, onPick: () => void crew.swap(seat.agent, a.id) }] },
      })),
    } },
    { id: "stop", label: "Stop seat", danger: true, icon: <UIIcon icon={Square} size={12} fill="currentColor" aria-hidden />, disabledReason: busy, sub: {
      heading: `Stop ${name}?`, items: [{ id: "stop-now", label: `Stop ${name}`, danger: true, onPick: () => void crew.stop(seat.agent) }],
    } },
  ];
}

function SeatContext({ card, project, compact, branch, openInCode }: {
  card: Card | undefined; project: string; compact: boolean;
  branch: ReturnType<typeof useBranch>; openInCode: () => void;
}) {
  // #16829: a card made from an operator message carries screenshot markers and paste tags.
  const line = cardLine(card) ?? "untitled";
  return (
    <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
      {card && (
        <button type="button" title={`Open the card: ${line}`} aria-label={`Card #${card.id}`} onClick={() => openCardSheet(project, card.id)}
          className="v2-control inline-flex min-w-0 items-center gap-1.5 rounded-md border-0 bg-[var(--v2-raised)] px-2 py-[3px] text-v2-small text-[var(--v2-text-2)] hover:bg-[var(--v2-raised)] hover:text-[var(--v2-text)]">
          {!compact && <UIIcon icon={SquareKanban} size={12} aria-hidden className="shrink-0" />}
          <span className="v2-mono shrink-0">#{card.id}</span>
          {!compact && <span title={line} className="min-w-0 max-w-[260px] truncate">{line}</span>}
        </button>
      )}
      {branch && !compact && (
        <button type="button" title={`Review this seat's worktree: ${branch.name}`} onClick={openInCode}
          data-checkout-chip className="v2-mono v2-control inline-flex min-w-0 shrink items-center gap-1.5 rounded-md border-0 bg-[var(--v2-raised)] px-1.5 py-px text-v2-small text-[var(--v2-text-2)] hover:bg-[var(--v2-raised)] hover:text-[var(--v2-text)]">
          <UIIcon icon={GitBranch} size={12} aria-hidden className="shrink-0" />
          <span title={`worktree · ${branch.name}`} className="min-w-0 max-w-[220px] truncate">worktree · {branch.name}</span>{" "}
          {branch.ahead ? <span data-branch-ahead className="shrink-0 tabular-nums">{`↑${branch.ahead}`}</span> : null}
        </button>
      )}
    </div>
  );
}

export function SeatBar({ project, seat, card, crew, tab, onTab, changed, onNavigate, onMessage }: {
  project: string; seat: SeatView; card: Card | undefined; crew: Crew; tab: WorkTab; onTab: (t: WorkTab) => void;
  changed: number; onNavigate: Navigate; onMessage: () => void;
}) {
  const machineName = useMachineNames();
  const row = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const observer = new ResizeObserver(entries => setCompact(entries[0].contentRect.width < 560));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const state = seatState(seat);
  const options: SegOption<WorkTab>[] = viewTabs(seat).map(t => ({
    value: t.id, label: t.label,
    icon: t.id === "terminal" ? <UIIcon icon={TerminalSquare} size={14} aria-hidden /> : <UIIcon icon={GitCompare} size={14} aria-hidden />,
    count: t.id === "changes" ? changed : undefined,
    signal: t.id === "terminal" && (state === "working" || state === "needs") ? state : undefined,
  }));
  const branch = useBranch(project, seat);
  const name = seat.label;
  // Remote seats keep their machine so the review document reads their real worktree over SSH.
  const openInCode = () => { setOpenIntent(project, { kind: "source-control", seat: seat.machine ? seat.agent : worktreeAgent(seat) ?? undefined, machine: seat.machine }); onNavigate("workspace"); };
  const items: ActionItem[] = [
    ...(takesSeatMessage(seat) ? [{ id: "message", label: `Message ${name}`, icon: <UIIcon icon={MessageCircle} size={12} aria-hidden />, onPick: onMessage }] : []),
    ...(!seat.isHelper ? [{ id: "code", label: `Review ${name}'s worktree`, icon: <UIIcon icon={Code2} size={14} aria-hidden />, onPick: openInCode }] : []),
    ...(tab === "terminal" && !seat.agentInfo ? [{ id: "redraw", label: "Redraw terminal", icon: <UIIcon icon={RefreshCw} size={14} aria-hidden />, onPick: redrawTerminals }] : []),
    ...seatMenuItems(seat, crew, machineName),
  ];
  return (
    <div ref={row} data-seat-view-bar className="min-w-0 shrink-0 bg-[var(--v2-sunken)]">
      <div className="flex min-h-10 flex-nowrap items-center gap-3 px-3">
        <Seg label="Seat views" options={options} value={tab} onChange={value => { if (value) onTab(value); }} compact={compact} />
        <SeatContext card={card} project={project} compact={compact} branch={branch} openInCode={openInCode} />
        <div className="flex shrink-0 items-center gap-1">
          {items.length > 0 && (
            <ActionMenu key={seat.key} label={`${name} actions`} items={items}
              trigger={p => <IconButton {...p} label={`More actions for ${name}`} title="More" size={24}><UIIcon icon={Ellipsis} size={14} aria-hidden /></IconButton>} />
          )}
        </div>
      </div>
    </div>
  );
}

/** #14843: the seat-action notice sits under the strip, not inside one seat's bar: a stopped seat
 *  leaves the strip (and its bar) with its notice, and developer mode shows no bar at all. */
export function CrewNotice({ crew }: { crew: Crew }) {
  if (!crew.notice) return null;
  return (
    <div role={crew.notice.failed ? "alert" : "status"} className={`flex items-center gap-3 border-t px-3 py-3 text-v2-body ${crew.notice.failed ? "border-[var(--v2-bad)] bg-[var(--v2-bg)] text-[var(--v2-text)]" : "border-[var(--v2-edge)] text-[var(--v2-muted)]"}`}>
      <div className="min-w-0 flex-1 break-words">
        {crew.notice.failed && <strong className="block">Seat action failed</strong>}
        <span>{crew.notice.text}</span>
      </div>
      {crew.notice.failed && crew.notice.retry && <Button size="sm" disabledReason={crew.busy ? "Another seat action is running" : null} onClick={() => void crew.notice?.retry?.()}>Retry</Button>}
      <IconButton label="Dismiss the seat notice" title="Dismiss" size={20} onClick={crew.dismiss}><UIIcon icon={X} size={12} aria-hidden /></IconButton>
    </div>
  );
}

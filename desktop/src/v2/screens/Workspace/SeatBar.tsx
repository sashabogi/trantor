// Seat identity, views and quiet work context in one 44px row.
// It replaces the old Inspector row and the Terminal and Changes bar.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { GitCompare, TerminalSquare, Code2, Ellipsis, GitBranch, Globe, MessageCircle, Shuffle, Square, SquareKanban, X } from "lucide-react";
import type { Card } from "../../../shared/api/client";
import { IconButton } from "../../ui/IconButton";
import { Avatar } from "../../ui/Avatar";
import { Seg, type SegOption } from "../../ui/Seg";
import { seatAgent, seatState } from "../../ui/identity";
import type { Navigate } from "../../routes";
import { openCardSheet } from "../../shell/cardIntent";
import { setOpenIntent } from "../../shell/openIntent";
import { ActionMenu, type ActionItem } from "./ActionMenu";
import { useBranch, worktreeAgent } from "./seatFacts";
import { takesSeatMessage, type SeatView } from "./seatModel";
import type { Crew } from "./useCrew";

export type WorkTab = "terminal" | "changes" | "browser";

// #14505: the browser is the project's, not one seat's, so every seat row — helpers included — gets it.
const viewTabs = (seat: SeatView): { id: WorkTab; label: string }[] =>
  seat.isHelper
    ? [{ id: "terminal", label: "Terminal" }, { id: "browser", label: "Browser" }]
    : [{ id: "terminal", label: "Terminal" }, { id: "changes", label: "Changes" }, { id: "browser", label: "Browser" }];

/** The items of the seat's "..." menu: Swap agent and Stop seat. The orchestrator has none (it is managed from its own window) and a helper is stopped from its tab. */
function seatMenuItems(seat: SeatView, crew: Crew): ActionItem[] {
  if (seat.isOrchestrator || seat.isHelper || seat.agentInfo) return [];
  const name = seat.label;
  const busy = crew.busy ? "Another seat action is running" : null;
  return [
    { id: "swap", label: "Swap agent", icon: <Shuffle size={13} aria-hidden />, sub: {
      heading: `Swap ${name} to`, empty: "No other agent is installed, enabled and within quota",
      items: crew.available.filter(a => a.id !== seatAgent(seat.session)).map(a => ({ id: a.id, label: a.label, disabledReason: busy, onPick: () => void crew.swap(seat.agent, a.id) })),
    } },
    { id: "stop", label: "Stop seat", danger: true, icon: <Square size={12} fill="currentColor" aria-hidden />, disabledReason: busy, sub: {
      heading: `Stop ${name}?`, items: [{ id: "stop-now", label: `Stop ${name}`, danger: true, onPick: () => void crew.stop(seat.agent) }],
    } },
  ];
}

function SeatContext({ card, project, compact, branch, openInCode }: {
  card: Card | undefined; project: string; compact: boolean;
  branch: ReturnType<typeof useBranch>; openInCode: () => void;
}) {
  // #14635: this cluster carries a high shrink priority, so the card tab collapses (title, then branch)
  // before the document tabs in the same row start squeezing their labels.
  return (
    <div className="flex min-w-0 shrink-[6] items-center justify-end gap-2">
      {card && (
        <button type="button" title={`Open the card: ${card.title}`} aria-label={`Card #${card.id}`} onClick={() => openCardSheet(project, card.id)}
          className="inline-flex min-w-0 items-center gap-1.5 rounded-md border border-[var(--v2-edge-2)] bg-transparent px-2 py-[3px] text-v2-small text-[var(--v2-muted)] hover:text-[var(--v2-text)] hover:border-[var(--v2-faint)]">
          {!compact && <SquareKanban size={12} aria-hidden className="shrink-0" />}
          <span className="v2-mono shrink-0">#{card.id}</span>
          {!compact && <span className="max-w-[260px] truncate">{card.title}</span>}
        </button>
      )}
      {branch && !compact && (
        <button type="button" title="Review this seat's worktree" onClick={openInCode}
          className="v2-hover inline-flex min-w-0 shrink items-center gap-1.5 rounded-md border border-[var(--v2-edge)] bg-transparent px-1.5 py-px text-v2-small text-[var(--v2-text-2)]">
          <GitBranch size={11} aria-hidden className="shrink-0" /><span className="truncate">{branch.name}{branch.ahead ? ` ↑${branch.ahead}` : ""}</span>
        </button>
      )}
    </div>
  );
}

export function SeatBar({ project, seat, card, crew, tab, onTab, changed, onNavigate, onMessage, browserLoading = false, documents, active = true }: {
  project: string; seat: SeatView; card: Card | undefined; crew: Crew; tab: WorkTab; onTab: (t: WorkTab) => void;
  browserLoading?: boolean; documents?: ReactNode; active?: boolean;
  changed: number; onNavigate: Navigate; onMessage: () => void;
}) {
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
    icon: t.id === "terminal" ? <TerminalSquare size={14} aria-hidden /> : t.id === "changes" ? <GitCompare size={14} aria-hidden /> : <Globe size={14} aria-hidden />,
    count: t.id === "changes" ? changed : undefined,
    signal: t.id === "terminal" && (state === "working" || state === "needs") ? state : t.id === "browser" && browserLoading ? "loading" : undefined,
  }));
  const branch = useBranch(project, seat);
  const name = seat.label;
  const harness = crew.available.find(a => a.id === seatAgent(seat.session))?.cli;
  // Remote seats keep their machine so the review document reads their real worktree over SSH.
  const openInCode = () => { setOpenIntent(project, { kind: "source-control", seat: seat.machine ? seat.agent : worktreeAgent(seat) ?? undefined, machine: seat.machine }); onNavigate("workspace"); };
  const items: ActionItem[] = [
    ...(takesSeatMessage(seat) ? [{ id: "message", label: `Message ${name}`, icon: <MessageCircle size={12} aria-hidden />, onPick: onMessage }] : []),
    ...(!seat.isHelper ? [{ id: "code", label: `Review ${name}'s worktree`, icon: <Code2 size={14} aria-hidden />, onPick: openInCode }] : []),
    ...seatMenuItems(seat, crew),
  ];
  return (
    <div ref={row} data-center-tabs className="min-w-0 shrink-0 border-t border-[var(--v2-edge)] bg-[var(--v2-bg)]">
      <div className="flex min-h-11 flex-nowrap items-center gap-3 overflow-x-auto px-3.5">
        <div className="flex min-w-0 shrink items-center gap-2 whitespace-nowrap text-v2-body font-semibold text-[var(--v2-text)]">
          {!compact && <Avatar name={seat.session} llm={seat.brand} size={18} />}
          <span className="truncate">{name}</span>
          {!compact && harness && <span className="font-normal text-[var(--v2-muted)]">· {harness}</span>}
        </div>
        {!compact && <span aria-hidden className="h-[18px] w-px shrink-0 bg-[var(--v2-hover)]" />}
        <Seg label="Seat views" options={options} value={active ? tab : ""} onChange={value => { if (value) onTab(value); }} compact={compact} />
        <SeatContext card={card} project={project} compact={compact} branch={branch} openInCode={openInCode} />
        {documents && <><span aria-hidden data-document-divider className="h-5 w-px shrink-0 bg-[var(--v2-edge)]" />{documents}</>}
        <div className="flex shrink-0 items-center gap-1">
          {items.length > 0 && (
            <ActionMenu key={seat.key} label={`${name} actions`} items={items}
              trigger={p => <IconButton {...p} label={`More actions for ${name}`} title="More" size={24}><Ellipsis size={14} aria-hidden /></IconButton>} />
          )}
        </div>
      </div>
      {crew.notice && (
        <div role="status" className={`flex items-center gap-2 px-3 pb-1.5 text-v2-small ${crew.notice.failed ? "text-[var(--v2-bad)]" : "text-[var(--v2-muted)]"}`}>
          <span className="min-w-0 flex-1">{crew.notice.text}</span>
          <IconButton label="Dismiss the seat notice" title="Dismiss" size={20} onClick={crew.dismiss}><X size={11} aria-hidden /></IconButton>
        </div>
      )}
    </div>
  );
}

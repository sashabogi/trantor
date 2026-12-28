import { Icon as UIIcon } from "../../ui/Icon";
// "Needs you": the ranked queue across projects, each row with its own actions (#13986).
import { useId, useState } from "react";
import { ChevronDown, AlertTriangle, FileWarning, GitPullRequest, MessageCircleQuestion, ShieldQuestion, type LucideIcon } from "lucide-react";
import { openInboxItem, setInboxProject } from "../../shell/inboxIntent";
import type { Navigate } from "../../routes";
import { DecisionActions } from "../../ui/DecisionActions";
import { EmptyState } from "../../ui/EmptyState";
import { ErrorState } from "../../ui/ErrorState";
import { Button } from "../../ui/Button";
import { ProjectTile } from "../../ui/ProjectTile";
import type { Decisions } from "./useDecisions";
import { seatLabel } from "../../ui/identity";
import { span, type QueueItem, type QueueKind } from "./model";

const KIND_ICON = { hold: FileWarning, proposal: ShieldQuestion, message: MessageCircleQuestion, testing: GitPullRequest } as const satisfies Record<QueueKind, LucideIcon>;
const KIND_LABEL = { hold: "Collision gate", proposal: "Proposal", message: "Question", testing: "Drill" } as const satisfies Record<QueueKind, string>;

function ItemMeta({ item }: { item: QueueItem }) {
  return (
    <div className="mt-0.5 flex items-center gap-1.5 text-v2-body text-[var(--v2-muted)]">
      <ProjectTile name={item.project || "?"} size={16} />
      <span className="truncate">
        {item.project || "no project"}
        {item.card ? ` · #${item.card.id}` : ""}{item.seat ? ` · ${seatLabel(item.seat)}` : ""} · {span(item.ts)}
      </span>
    </div>
  );
}

export function QueueActions({ item, d, onNavigate }: { item: QueueItem; d: Decisions; onNavigate: Navigate }) {
  const open = () => { setInboxProject(item.project); onNavigate("inbox", item.project || undefined); };
  if (item.hold) {
    const hold = item.hold;
    return <DecisionActions kind="hold" onOpen={open} busy={!!d.busy}
      onDecline={() => d.decideHold(hold, "nogo")} onAffirm={() => d.decideHold(hold, "go")} />;
  }
  if (item.proposal) {
    const proposal = item.proposal;
    return <DecisionActions kind="proposal" onOpen={open} busy={!!d.busy}
      onDecline={() => d.decideProposal(proposal, "denied")} onAffirm={() => d.decideProposal(proposal, "approved")} />;
  }
  if (item.inboxKey) return <Button onClick={() => { openInboxItem(item.inboxKey!); onNavigate("inbox", item.project); }}>Open</Button>;
  const target = item.kind === "message" ? "inbox" : "board";
  return <Button onClick={() => onNavigate(target, item.project || undefined)}>{item.kind === "message" ? "Open" : "Review"}</Button>;
}

function QueueRow({ item, d, onNavigate }: { item: QueueItem; d: Decisions; onNavigate: Navigate }) {
  const Icon = KIND_ICON[item.kind];
  return (
    <div data-kind={item.kind} className="flex flex-wrap items-center gap-3 border-b border-[var(--v2-edge)] px-[14px] py-2.5 last:border-b-0">
      <span title={KIND_LABEL[item.kind]} className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-[var(--v2-warn-soft)] text-[var(--v2-warn)]">
        <UIIcon icon={Icon} size={14} aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-v2-base text-[var(--v2-text)]">{item.title}</div>
        <ItemMeta item={item} />
      </div>
      <div className="max-w-full sm:max-w-[440px]"><QueueActions item={item} d={d} onNavigate={onNavigate} /></div>
    </div>
  );
}

const VISIBLE_ROWS = 12;

export function NeedsYou({ items, d, onNavigate }: { items: QueueItem[]; d: Decisions; onNavigate: Navigate }) {
  const [all, setAll] = useState(false);
  const heading = useId();
  const actionable = items.filter(i => i.kind !== "testing");
  const drills = items.filter(i => i.kind === "testing");
  const drillCount = drills.reduce((n, i) => n + (i.testingCount ?? 1), 0);
  const shownActionable = all ? actionable : actionable.slice(0, VISIBLE_ROWS);
  const shownDrills = all ? drills : drills.slice(0, VISIBLE_ROWS);
  const hidden = items.length - shownActionable.length - shownDrills.length;
  return (
    <section aria-labelledby={heading} className="rounded-xl border border-[var(--v2-warn-edge)] bg-[var(--v2-panel)]">
      <div className="flex items-center gap-2 border-b border-[var(--v2-edge)] px-[14px] py-[10px]">
        <UIIcon icon={AlertTriangle} size={16} aria-hidden className="text-[var(--v2-warn)]" />
        <h2 id={heading} className="m-0 text-v2-base font-semibold">Needs you <span className="tabular-nums text-[var(--v2-warn)]">{actionable.length}</span></h2>
      </div>
      {d.error && <ErrorState title="Decision could not be saved" detail={d.error} />}
      {actionable.length === 0 && <EmptyState inline title="Nothing needs an answer." />}
      {shownActionable.map(item => <QueueRow key={item.key} item={item} d={d} onNavigate={onNavigate} />)}
      {drills.length > 0 && (
        <div className="border-y border-[var(--v2-edge)] px-[14px] pb-1 pt-2">
          <h3 title="Cards in testing that wait for a verification run on the built thing" className="v2-section-label m-0">Waiting for a drill <span className="tabular-nums">{drillCount}</span></h3>
        </div>
      )}
      {shownDrills.map(item => <QueueRow key={item.key} item={item} d={d} onNavigate={onNavigate} />)}
      {hidden > 0 && (
        <div className="px-[14px] py-2.5"><Button variant="quiet" className="w-full" icon={<UIIcon icon={ChevronDown} size={14} aria-hidden />} onClick={() => setAll(true)}>Show {hidden} more</Button></div>
      )}
    </section>
  );
}

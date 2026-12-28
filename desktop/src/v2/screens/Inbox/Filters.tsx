import { NavRow } from "../../ui/NavRow";
import { Icon as UIIcon } from "../../ui/Icon";
import type { ReactNode } from "react";
import { Check, CirclePlay, CircleHelp, MessagesSquare, Shield, Smartphone, Trash2, TriangleAlert } from "lucide-react";
import { ProjectTile } from "../../index";
import { PageHeader } from "../../ui/PageHeader";
import { itemMatches, needsYouItems, type InboxFilter, type InboxItem } from "./model";

const FILTERS: { id: InboxFilter; label: string; icon: ReactNode }[] = [
  { id: "needs", label: "Needs you", icon: <UIIcon icon={TriangleAlert} size={14} aria-hidden /> },
  { id: "questions", label: "Questions", icon: <UIIcon icon={CircleHelp} size={14} aria-hidden /> },
  { id: "proposals", label: "Proposals", icon: <UIIcon icon={Shield} size={14} aria-hidden /> },
  { id: "collisions", label: "Collisions", icon: <UIIcon icon={TriangleAlert} size={14} aria-hidden /> },
  { id: "stale", label: "Stale, safe to clear", icon: <UIIcon icon={Trash2} size={14} aria-hidden /> },
  { id: "answered", label: "Answered", icon: <UIIcon icon={Check} size={14} aria-hidden /> },
];

function FilterButton({ id, label, icon, count, active, onClick }: {
  id: InboxFilter; label: string; icon: ReactNode; count: number; active: boolean; onClick: (id: InboxFilter) => void;
}) {
  return (
    <NavRow selected={active} aria-pressed={active} onClick={() => onClick(id)}
      className="flex w-full items-center gap-2 rounded-md border-0 px-2.5 py-1.5 text-left text-v2-base">
      <span className={id === "needs" ? "text-[var(--v2-warn)]" : "text-[var(--v2-muted)]"}>{icon}</span>
      <span className="flex-1">{label}</span><span className="text-v2-small text-[var(--v2-muted)]">{count}</span>
    </NavRow>
  );
}

export function InboxFilters({ items, settled, filter, project, onFilter, onProject, onMessages, toTry }: {
  toTry?: number;
  items: InboxItem[];
  settled: ReadonlySet<string>;
  filter: InboxFilter;
  project: string;
  onFilter: (filter: InboxFilter) => void;
  onProject: (project: string) => void;
  onMessages: () => void;
}) {
  const waiting = needsYouItems(items, settled);
  const projects = [...new Set(waiting.map(item => item.project).filter(Boolean))].sort();
  const needs = waiting.length;
  return (
    <aside aria-label="Inbox filters" className="flex w-[232px] shrink-0 flex-col gap-0.5 border-r border-[var(--v2-edge)] bg-[var(--v2-bg)] p-2 pt-3.5">
      <PageHeader className="px-1.5 pb-2.5" title="Inbox" subtitle={`${needs} ${needs === 1 ? "needs" : "need"} you`} />
      {FILTERS.slice(0, 4).map(row => (
        <FilterButton key={row.id} {...row} active={filter === row.id && !project} onClick={onFilter}
          count={items.filter(item => itemMatches(item, row.id, settled)).length} />
      ))}
      <div aria-hidden className="mx-1.5 my-2 h-px bg-[var(--v2-edge)]" />
      {toTry !== undefined && <>
        <FilterButton id="try" label="To try" icon={<UIIcon icon={CirclePlay} size={14} aria-hidden />} count={toTry} active={filter === "try"} onClick={onFilter} />
        <div aria-hidden className="mx-1.5 my-2 h-px bg-[var(--v2-edge)]" />
      </>}
      {FILTERS.slice(4).map(row => (
        <FilterButton key={row.id} {...row} active={filter === row.id && !project} onClick={onFilter}
          count={items.filter(item => itemMatches(item, row.id, settled)).length} />
      ))}
      {toTry !== undefined && items.some(item => item.kind === "capture" && item.pending.length > 0) &&
        <FilterButton id="tickets" label="Tickets to file" icon={<UIIcon icon={Shield} size={14} aria-hidden />} active={filter === "tickets"} onClick={onFilter}
          count={items.filter(item => itemMatches(item, "tickets", settled)).length} />}
      <button type="button" onClick={onMessages} className="v2-hover flex items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-v2-base text-[var(--v2-text-2)]">
        <UIIcon icon={MessagesSquare} size={14} aria-hidden /><span className="flex-1">All bus conversations</span>
      </button>
      <div className="px-2.5 pt-3.5 pb-1.5 text-v2-small font-semibold tracking-[0.08em] text-[var(--v2-muted)]">PROJECTS</div>
      {projects.map(name => (
        <NavRow key={name} selected={project === name} aria-pressed={project === name} onClick={() => onProject(project === name ? "" : name)}
          className="flex items-center gap-2 rounded-md border-0 px-2.5 py-1.5 text-left text-v2-base">
          <ProjectTile name={name} size={16} /><span className="min-w-0 flex-1 truncate text-[var(--v2-text-2)]">{name}</span>
          <span className="text-v2-small text-[var(--v2-muted)]">{waiting.filter(item => item.project === name).length}</span>
        </NavRow>
      ))}
      <div className="flex-1" />
      <div className="mx-1.5 flex gap-1.5 rounded-lg border border-[var(--v2-edge)] p-2.5 text-v2-small leading-[1.45] text-[var(--v2-muted)]">
        <UIIcon icon={Smartphone} className="shrink-0" size={12} aria-hidden />Same list on your phone. Answer either place; the other updates.
      </div>
    </aside>
  );
}

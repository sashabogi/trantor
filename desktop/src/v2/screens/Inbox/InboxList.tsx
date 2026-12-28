import type { ReactNode } from "react";
import { NavRow } from "../../ui/NavRow";
import { Icon as UIIcon } from "../../ui/Icon";
import { EmptyState } from "../../ui/EmptyState";
import { CircleHelp, ListOrdered, Search, Shield, TriangleAlert } from "lucide-react";
import type { Card, Peer } from "../../../shared/api/client";
import { seatSeenAt } from "../../../shared/attention";
import { arrowNav } from "../../ui/arrowNav";
import { Avatar, Button, ProjectTile, seatLabel } from "../../index";
import { hasSeen } from "../../../shared/seen";
import { ago } from "../../../shared/time";
import { rankInboxItems, splitStaleItems, type InboxFilter, type InboxItem, type InboxSort, type MessageItem } from "./model";

const KIND = {
  chat: { label: "Question", color: "var(--v2-accent)", icon: CircleHelp },
  capture: { label: "Ticket", color: "var(--v2-warn)", icon: Shield },
  question: { label: "Question", color: "var(--v2-accent)", icon: CircleHelp },
  collision: { label: "Collision", color: "var(--v2-bad)", icon: TriangleAlert },
  proposal: { label: "Proposal", color: "var(--v2-proposal)", icon: Shield },
} as const;

function KindLabel({ item }: { item: InboxItem }) {
  const meta = KIND[item.kind];
  const label = item.kind === "chat" && item.chat.kind === "terminal" ? "Terminal prompt" : meta.label;
  const Icon = meta.icon;
  return <span className="inline-flex shrink-0 items-center gap-1" style={{ color: meta.color }}><UIIcon icon={Icon} size={12} aria-hidden />{label}</span>;
}

function InboxRow({ item, selected, onSelect }: { item: InboxItem; selected: boolean; onSelect: (key: string) => void }) {
  const unread = item.kind === "question" && !hasSeen(item.message.id);
  return (
    <NavRow selected={selected} data-nav="" data-inbox-key={item.key} aria-pressed={selected} onClick={() => onSelect(item.key)}
      className="flex w-full gap-2.5 border-0 border-b border-[var(--v2-edge)] px-3.5 py-[11px] text-left">
      <span className="relative shrink-0">
        <Avatar name={item.from} size={30} />
        {item.project && <span className="absolute -right-1 -bottom-1"><ProjectTile name={item.project} size={15} /></span>}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
        <span className="flex min-w-0 items-center gap-1.5 text-v2-body text-[var(--v2-muted)]">
          <span title={item.project || "No project"} className="min-w-0 max-w-[45%] truncate font-semibold text-[var(--v2-text)]">{item.project || "No project"}</span>
          <span aria-hidden>·</span>
          <KindLabel item={item} /><span aria-hidden>·</span>
          <span title={seatLabel(item.from)} className="min-w-0 max-w-[45%] flex-1 truncate">{seatLabel(item.from)}</span>
          <span className="ml-auto shrink-0">{ago(item.ts).replace(" ago", "")}</span>
          {unread && <span aria-label="Unread" className="h-[7px] w-[7px] shrink-0 rounded-full bg-[var(--v2-accent)]" />}
        </span>
        <span className={`line-clamp-2 text-v2-base leading-[1.35] ${unread ? "font-semibold" : "font-normal"}`}>{item.title}</span>
        <span className="truncate text-v2-body text-[var(--v2-warn)]">{item.unblockLabel}</span>
      </span>
    </NavRow>
  );
}

function StaleRow({ item, selected, onSelect }: { item: MessageItem; selected: boolean; onSelect: (key: string) => void }) {
  return (
    <NavRow selected={selected} data-nav="" data-inbox-key={item.key} aria-pressed={selected} onClick={() => onSelect(item.key)}
      className="flex w-full items-center gap-2.5 border-0 border-b border-[var(--v2-edge)] px-3.5 py-2 text-left">
      <Avatar name={item.from} size={22} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-v2-body">{item.title}</span>
        <span className="text-v2-small text-[var(--v2-muted)]">{item.stale.stale ? item.stale.reason : ""}</span>
      </span>
      {item.project && <ProjectTile name={item.project} size={14} />}
    </NavRow>
  );
}

export function InboxList({ items, filter, selected, search, sort, peers, cards = [], onSearch, onSort, onSelect, onClearStale, filtered = false, onClearFilters, children }: {
  children?: ReactNode;
  filtered?: boolean;
  onClearFilters?: () => void;
  items: InboxItem[];
  filter: InboxFilter;
  selected: string | null;
  search: string;
  sort: InboxSort;
  /** Presence for the shared attention order (`needs-you` > `done` > `working` > `idle`). */
  peers: Peer[];
  cards?: Card[];
  onSearch: (search: string) => void;
  onSort: () => void;
  onSelect: (key: string) => void;
  onClearStale: (items: MessageItem[]) => void;
}) {
  const groups = splitStaleItems(items);
  const live = rankInboxItems(filter === "answered" ? items : groups.live, sort, peers, cards, { seenAt: seatSeenAt });
  const stale = rankInboxItems(filter === "answered" ? [] : groups.stale, sort, peers, cards, { seenAt: seatSeenAt });
  const sortLabel = sort === "ranked" ? "Ranked" : sort === "newest" ? "Newest" : "By project";
  return (
    <section aria-label="Needs you" className="flex w-[470px] shrink-0 flex-col border-r border-[var(--v2-edge)]">
      <div className="flex items-center gap-2 border-b border-[var(--v2-edge)] px-3.5 py-3">
        <label htmlFor="v2-inbox-search" className="sr-only">Search the inbox</label>
        <div className="flex flex-1 items-center gap-1.5 rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel-2)] px-2.5 text-[var(--v2-muted)]">
          <UIIcon icon={Search} size={12} aria-hidden />
          <input id="v2-inbox-search" value={search} onChange={event => onSearch(event.target.value)}
            onKeyDown={event => { if (event.key === "Escape" && search) { event.stopPropagation(); onSearch(""); } }}
            placeholder="Search: text, @seat, #card, project:" className="min-w-0 flex-1 border-0 bg-transparent py-1.5 text-v2-body text-[var(--v2-text)] outline-none" />
        </div>
        <Button icon={<UIIcon icon={ListOrdered} size={12} aria-hidden />} title="Needs you, then done, then working, then idle; or Newest, or By project" onClick={onSort}>{sortLabel}</Button>
      </div>
      <div onKeyDown={arrowNav} className="min-h-0 flex-1 overflow-y-auto">
        {sort === "ranked" && live.length > 0 && <div className="px-3.5 pt-2 pb-1.5 text-v2-small text-[var(--v2-muted)]">Sorted: needs you, done, working, idle</div>}
        {live.map(item => <InboxRow key={item.key} item={item} selected={selected === item.key} onSelect={onSelect} />)}
        {stale.length > 0 && (
          <>
            <div className="flex items-center gap-2 px-3.5 pt-3 pb-1.5">
              <span className="flex-1 text-v2-small font-semibold tracking-[0.08em] text-[var(--v2-muted)]">STALE · SAFE TO CLEAR</span>
              <Button title="Each one says why it is stale; nothing is deleted, they move to Answered" onClick={() => onClearStale(stale)}>Clear {stale.length}</Button>
            </div>
            {stale.map(item => <StaleRow key={item.key} item={item} selected={selected === item.key} onSelect={onSelect} />)}
          </>
        )}
        {!items.length && filter !== "try" && (
          <EmptyState title={search || filtered ? "No matching items" : "Nothing waiting on you."}
            action={search || filtered ? { label: "Clear filters", onClick: onClearFilters ?? (() => onSearch("")) } : undefined} />
        )}
        {items.length > 0 && <p data-inbox-end className="m-0 px-3.5 py-3 text-center text-v2-small text-[var(--v2-muted)]">
          {filter === "needs" && !search && !filtered ? "Nothing else needs you" : "No more matching items"}
        </p>}
        {children}
      </div>
    </section>
  );
}

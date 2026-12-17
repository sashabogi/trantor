import { ErrorState } from "../../ui/ErrorState";
import { useEffect, useMemo, useState } from "react";
import type { ScreenProps } from "../../index";
import { openMessagesWith } from "../../shell/messagesFocus";
import { takeInboxProject, takeInboxItem, watchInboxItem } from "../../shell/inboxIntent";
import { useTasks } from "../../../shared/tasks";
import { hasSeen, markSeen, onSeenChange } from "../../../shared/seen";
import { useInboxData } from "./useInboxData";
import { itemMatches, makeInboxItems, rankInboxItems, searchInboxItems, splitStaleItems, type InboxFilter, type InboxItem, type InboxSort, type MessageItem } from "./model";
import { seatSeenAt } from "../../../shared/attention";
import { CaptureDetail } from "./CaptureDetail";
import { InboxFilters } from "./Filters";
import { InboxList } from "./InboxList";
import { EmptyInboxDetail, InboxDetail } from "./Detail";
import { Skeleton } from "../../ui/Skeleton";
import { LoadingState } from "../../ui/Spinner";

const NEXT_SORT = { ranked: "newest", newest: "project", project: "ranked" } satisfies Record<InboxSort, InboxSort>;

export function InboxScreen({ client, onNavigate }: ScreenProps) {
  const data = useInboxData(client);
  const [filingWarning, setFilingWarning] = useState("");
  const cards = useTasks(client);
  const [settled, setSettled] = useState<ReadonlySet<string>>(new Set());
  const [filter, setFilter] = useState<InboxFilter>("needs");
  const [project, setProject] = useState(() => takeInboxProject() ?? "");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<InboxSort>("ranked");
  const [selectedKey, setSelectedKey] = useState<string | null>(() => takeInboxItem());
  const [, setSeenVersion] = useState(0);

  useEffect(() => watchInboxItem(() => {
    const key = takeInboxItem();
    if (!key) return;
    takeInboxProject();
    setProject("");
    setFilter("needs");
    setSearch("");
    setSelectedKey(key);
  }), []);

  useEffect(() => onSeenChange(() => setSeenVersion(version => version + 1)), []);
  const items = useMemo(() => makeInboxItems({
    intake: data.intake, filings: data.filings, messages: data.messages, proposals: data.proposals, holds: data.holds, peers: data.peers, cards,
  }), [data.intake, data.filings, data.messages, data.proposals, data.holds, data.peers, cards]);
  const visible = useMemo(() => searchInboxItems(
    items.filter(item => itemMatches(item, filter, settled)), search, project,
  ), [items, filter, settled, search, project]);
  const firstRankedKey = useMemo(() => {
    const groups = splitStaleItems(visible);
    const live = rankInboxItems(filter === "answered" ? visible : groups.live, sort, data.peers, cards, { seenAt: seatSeenAt });
    const stale = rankInboxItems(filter === "answered" ? [] : groups.stale, sort, data.peers, cards, { seenAt: seatSeenAt });
    return live[0]?.key ?? stale[0]?.key ?? null;
  }, [visible, filter, sort, data.peers, cards]);
  const selected = visible.find(item => item.key === selectedKey) ?? null;

  useEffect(() => {
    if (!data.loaded) return;
    if (selected || (selectedKey && visible.some(item => item.key === selectedKey))) return;
    setSelectedKey(firstRankedKey);
  }, [data.loaded, selected, selectedKey, visible, firstRankedKey]);
  useEffect(() => {
    if (selected?.kind !== "question" || hasSeen(selected.message.id)) return;
    markSeen(selected.message.id);
    void client.delivered(selected.message.id);
  }, [client, selected]);

  const settle = (item: InboxItem) => setSettled(current => new Set(current).add(item.key));
  const clearStale = (stale: MessageItem[]) => {
    for (const item of stale) {
      markSeen(item.message.id);
      void client.delivered(item.message.id);
    }
    setSettled(current => {
      const next = new Set(current);
      for (const item of stale) next.add(item.key);
      return next;
    });
  };

  return (
    <div className="flex h-full min-h-[620px] flex-col">
      {filingWarning && <p role="alert" className="px-4 text-v2-body text-[var(--v2-warn)]">{filingWarning}</p>}
      {data.error && <ErrorState title="Inbox unavailable" detail={data.error} stale={data.loaded} onRetry={() => void data.reload()} />}
      {data.loaded && (!data.error || items.length > 0) && <div className="flex min-h-0 flex-1">
        <InboxFilters items={items} settled={settled} filter={filter} project={project}
          onFilter={next => { setFilter(next); setProject(""); }} onProject={setProject}
          onMessages={() => onNavigate("messages")} />
        <InboxList items={visible} filter={filter} selected={selectedKey} search={search} sort={sort} peers={data.peers} cards={cards}
          onSearch={setSearch} onSort={() => setSort(NEXT_SORT[sort])} onSelect={setSelectedKey} onClearStale={clearStale} filtered={!!project || filter !== "needs"} onClearFilters={() => { setProject(""); setFilter("needs"); setSearch(""); }} />
        {selected?.kind === "capture" ? (
          <CaptureDetail key={selected.key} item={selected} client={client} cards={cards}
            onLeave={() => settle(selected)} onOpen={() => onNavigate("workspace", selected.project)}
            onFiled={errors => { setFilingWarning(errors.join(" ")); return data.reload(); }} />
        ) : selected ? (
          <InboxDetail key={selected.key} client={client} item={selected} cards={cards} peers={data.peers}
            onSettled={settle} onOpenConversation={session => { openMessagesWith(session); onNavigate("messages"); }}
            onOpenCard={() => onNavigate("board", selected.project || undefined)} />
        ) : <EmptyInboxDetail title={search || project || filter !== "needs" ? "No matching items" : undefined} />}
      </div>}
      {!data.loaded && !data.error && <div data-inbox-loading className="p-5">
        <LoadingState loading={data.loading} label="Reading your inbox…" skeleton={<Skeleton lines={6} />} completionLabel="Inbox loaded" />
      </div>}
      {data.loading && data.loaded && <span role="status" className="absolute top-2 right-2 text-v2-small text-[var(--v2-muted)]">Reading your inbox…</span>}
    </div>
  );
}

import { sessionAge, type HistoryHit, type SessionRow } from "./sessionsApi";

export function SessionSearchResults({ hits, sessions, visible, onOpen }: {
  hits: HistoryHit[];
  sessions: SessionRow[];
  visible: SessionRow[];
  onOpen: (session: SessionRow, hit: HistoryHit) => void;
}) {
  const shown = new Set(visible.map(row => `${row.harness}:${row.id}`));
  const available = new Map(sessions.map(row => [`${row.harness}:${row.id}`, row]));
  const groups = new Map<string, HistoryHit[]>();
  for (const hit of hits) {
    if (shown.has(hit.chat)) continue;
    const group = groups.get(hit.chat) ?? [];
    if (!group.some(other => other.turn === hit.turn)) group.push(hit);
    groups.set(hit.chat, group);
  }
  if (!groups.size) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="px-2 pt-3 pb-1 text-[12px] font-medium">Said in the conversation</div>
      {[...groups].map(([chat, group]) => {
        const hit = group[0];
        const session = available.get(chat);
        return (
          <button key={chat} type="button" disabled={!session}
            onClick={() => { if (session) onOpen(session, hit); }}
            className="w-full rounded-[10px] border border-tr-edge bg-white/[0.025] px-3 py-2.5 text-left hover:bg-white/[0.05]">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{session?.title ?? hit.title}</span>
              <span className="tr-mono shrink-0 text-[10px] text-tr-muted">{sessionAge(Date.parse(hit.at))}</span>
            </div>
            <div className="mt-1 truncate text-[10.5px] text-tr-muted/75">{hit.text}</div>
            {group.length > 1 && <div className="mt-1 text-[10.5px] text-tr-muted">and {group.length - 1} more {group.length === 2 ? "place" : "places"}</div>}
            {!session && <div className="mt-1 text-[10.5px] text-tr-muted">This chat is not in the available session stores, so it cannot be opened here.</div>}
          </button>
        );
      })}
    </div>
  );
}

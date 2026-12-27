import { useEffect, useState } from "react";
import { sessionMatches, sessionsList, storeLabel, type HistoryHit, type SessionRow,
  type SessionScope, type StoreWarning } from "./sessionsApi";
import { useHistorySearch } from "./useHistorySearch";
import { ReadOnlyTranscript } from "./SessionTranscript";
import { SessionCard } from "./SessionCard";
import { SessionSearchControls } from "./SessionSearchControls";
import { SessionSearchResults } from "./SessionSearchResults";

function useSessions(project: string, scope: SessionScope) {
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<StoreWarning[]>([]);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setSessions([]);
    setError(null);
    setWarnings([]);
    sessionsList(project, scope)
      .then(listing => { if (alive) { setSessions(listing.sessions); setWarnings(listing.warnings); } })
      .catch(reason => { if (alive) setError(String(reason)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [project, scope]);
  return { sessions, loading, error, warnings };
}

export function SessionsMode({ project, onOpenClaude }: {
  project: string;
  onOpenClaude: (session: SessionRow) => void;
}) {
  const [scope, setScope] = useState<SessionScope>("project");
  const [query, setQuery] = useState("");
  const { sessions, loading, error, warnings } = useSessions(project, scope);
  const [selected, setSelected] = useState<{ project: string; session: SessionRow; hit?: HistoryHit } | null>(null);
  const search = useHistorySearch(project, scope, query);
  const visible = sessions.filter(session => sessionMatches(session, query));
  const hits = search?.result?.hits ?? [];
  const open = (session: SessionRow, hit?: HistoryHit) => {
    if (session.harness === "claude") onOpenClaude(session);
    else setSelected({ project, session, hit });
  };
  if (selected?.project === project) {
    return <ReadOnlyTranscript {...selected} onBack={() => setSelected(null)} />;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SessionSearchControls project={project} count={sessions.length} scope={scope} setScope={setScope} query={query} setQuery={setQuery} />
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {loading && <div className="px-2 py-3 text-[12px] text-tr-muted">Reading harness stores…</div>}
        {error && <div className="tr-mono px-2 py-3 text-[11px] text-tr-fail">{error}</div>}
        {warnings.map(w => (
          <div key={w.store} data-store-warning={w.store} title={w.message} className="truncate px-2 pb-1.5 text-[10.5px] text-tr-muted">
            {storeLabel(w.store)} sessions could not be read, so they are not listed.
          </div>
        ))}
        {search?.pending && <div className="px-2 py-2 text-[10.5px] text-tr-muted">Searching conversations…</div>}
        {search?.failed && <div className="px-2 py-2 text-[10.5px] text-tr-muted">The conversations could not be searched.</div>}
        {search?.result?.indexing && <div className="px-2 py-2 text-[10.5px] text-tr-muted">History index is being built ({search.result.done} of {search.result.of}). Search again shortly for the newest messages.</div>}
        {!loading && !error && !search?.pending && !search?.result?.indexing && !visible.length && !hits.length && (
          <div className="px-2 py-3 text-[12px] text-tr-muted">No sessions match this scope and search.</div>
        )}
        <div className="flex flex-col gap-1.5">
          {visible.map(session => <SessionCard key={`${session.harness}:${session.id}`} session={session} onOpen={() => open(session)} />)}
        </div>
        <SessionSearchResults hits={hits} sessions={sessions} visible={visible} onOpen={open} />
      </div>
      <div className="shrink-0 border-t border-tr-edge px-3 py-2 text-[10.5px] leading-relaxed text-tr-muted">
        Read from every harness&apos;s own transcript store on disk. Click a session to open its conversation.
      </div>
    </div>
  );
}

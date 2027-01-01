import { useEffect, useRef, useState } from "react";
import { Archive, ChevronLeft, RotateCcw, Search, Sparkles, X } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import { ProjectTile } from "../../v2/ui/ProjectTile";
import type { LiveApi } from "./api";
import { countOf, previewOf, type LibraryItem, type TidyItem, type TidyPreview } from "./library";
import { LiveThumb, NearView } from "./LiveThumb";
import { dayTime, putAwayReasonText, tidyReasonText, type LiveItem } from "./model";

export function DoneShelf({ api, project, decided = [], onBack, onOpen, onOpenDecided, onChanged }: {
  api: LiveApi;
  project: string;
  /** Approved things of this project that were never put away: decided, so they stand in Done. */
  decided?: LibraryItem[];
  onBack: () => void;
  onOpen: (item: LiveItem) => void;
  onOpenDecided: (item: LibraryItem) => void;
  onChanged: () => void;
}) {
  const body = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState("");
  const [items, setItems] = useState<LiveItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    const load = () => {
      void api.done(q).then(res => {
        if (!alive) return;
        if (res) { setItems(res.items); setTotal(res.total); }
        setLoaded(true); setError("");
      }).catch(() => { if (alive) { setError("Could not load Done items. Try again."); setLoaded(true); } });
    };
    if (!q) { load(); return () => { alive = false; }; }
    const timer = setTimeout(load, 180);
    return () => { alive = false; clearTimeout(timer); };
  }, [api, q]);

  const bringBack = async (item: LiveItem) => {
    setBusyId(item.id); setError("");
    try {
      await api.bringBack(item.project, item.id);
      setItems(prev => prev.filter(i => !(i.project === item.project && i.id === item.id)));
      setTotal(prev => Math.max(0, prev - 1));
      onChanged();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not bring this back."); }
    finally { setBusyId(""); }
  };

  return <div className="live-library live-shelf">
    <header className="live-shelf-head">
      <button className="live-back" onClick={onBack}><Icon icon={ChevronLeft} size={14} />Live</button>
      <div className="live-shelf-title"><h2>Done <span>{total + decided.length}</span></h2><small>Nothing is deleted.</small></div>
      <div className="live-find" role="search">
        <Icon icon={Search} size={16} />
        <input aria-label="Search done things" placeholder="Search done things" value={q} onChange={e => setQ(e.target.value)}
          onKeyDown={e => { if (e.key === "Escape" && q) { e.preventDefault(); e.stopPropagation(); setQ(""); } }} />
        {q && <button className="live-quiet" aria-label="Clear search" onClick={() => setQ("")}><Icon icon={X} size={14} /></button>}
      </div>
    </header>
    {error && <p role="alert" className="live-error">{error}</p>}
    <div ref={body} className="live-library-body"><NearView root={body}>
      {!loaded && <p className="live-none" role="status">Loading…</p>}
      {loaded && !items.length && !decided.length && <p className="live-none" role="status">{q ? `Nothing found for “${q}”.` : "Nothing in Done yet."}</p>}
      {decided.length > 0 && !q && <ul className="live-rows live-done-list" aria-label="You said yes">
        {decided.map(item => <li key={item.id} className="live-done-row" data-decided>
          <button className="live-row" onClick={() => onOpenDecided(item)}>
            <LiveThumb api={api} project={project} id={item.id} entry={item.current} poster={item.poster} kind={item.kind} files={item.files} />
            <span className="live-row-text">
              <strong title={item.title}>{item.title}</strong>
              <small>You said yes, {dayTime(item.markAt ?? item.updatedAt)}</small>
            </span>
          </button>
        </li>)}
      </ul>}
      <ul className="live-rows live-done-list">
        {items.map(item => {
          const { entry, poster } = previewOf({ current: null, poster: null }, item);
          const reason = item.putAway ? putAwayReasonText(item.putAway.reason, item.putAway.reason === "approved" ? item.markAt ?? item.putAway.at : item.putAway.reason === "chat" ? item.chatAnswer?.at ?? item.putAway.at : item.putAway.at) : "Done";
          const newCount = item.newSinceApproval ?? 0;
          const putAwayNew = item.newSincePutAway ?? 0;
          return <li key={`${item.project}:${item.id}`} className="live-done-row">
            <button className="live-row" onClick={() => onOpen(item)}>
              <LiveThumb api={api} project={item.project} id={item.id} entry={entry} poster={poster} kind={item.kind} files={item.entries.length} />
              <span className="live-row-text">
                <strong title={item.title}>{item.title}</strong>
                <small>{reason}</small>
                {newCount > 0 && <small className="live-since-yes">{countOf(newCount, "new picture")} since your yes</small>}
                {!newCount && putAwayNew > 0 && <small className="live-since-yes">{countOf(putAwayNew, "new version")} since you put it away</small>}
                <small className="live-project-tag" title={item.project}><ProjectTile name={item.project} size={18} /><span>{item.project}</span></small>
              </span>
            </button>
            <button className="live-bring-back" aria-label={`Bring back ${item.title}`} disabled={busyId === item.id} onClick={() => void bringBack(item)}>
              <Icon icon={RotateCcw} size={14} /> Bring back
            </button>
          </li>;
        })}
      </ul>
    </NearView></div>
  </div>;
}

export function TidyUpView({ api, preview, onBack, onApplied }: {
  api: LiveApi;
  preview: TidyPreview;
  onBack: () => void;
  onApplied: (batch: { batchId: string; count: number }) => void;
}) {
  const body = useRef<HTMLDivElement>(null);
  const [kept, setKept] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const keyOf = (item: Pick<TidyItem, "project" | "id">) => `${item.project}\0${item.id}`;
  const toggleKeep = (item: TidyItem) => {
    const k = keyOf(item);
    setKept(prev => { const next = new Set(prev); if (next.has(k)) next.delete(k); else next.add(k); return next; });
  };
  const grouped = new Map<string, TidyItem[]>();
  for (const item of preview.items) {
    const list = grouped.get(item.project) ?? [];
    list.push(item);
    grouped.set(item.project, list);
  }
  const moving = preview.items.filter(item => !kept.has(keyOf(item)));
  const apply = async () => {
    setBusy(true); setError("");
    try {
      const keepList = preview.items.filter(item => kept.has(keyOf(item))).map(({ project, id }) => ({ project, id }));
      const result = await api.tidyApply(keepList);
      if (result) onApplied(result); else onBack();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not tidy up Live."); }
    finally { setBusy(false); }
  };

  return <div className="live-library live-tidy-view">
    <header className="live-shelf-head">
      <button className="live-back" onClick={onBack}><Icon icon={ChevronLeft} size={14} />Live</button>
      <div className="live-shelf-title">
        <h2>Tidy up all projects</h2>
        <p className="live-tidy-sub">{countOf(preview.total, "thing")} across {countOf(preview.projects, "project")} can move to Done. Nothing is deleted.</p>
      </div>
    </header>
    {error && <p role="alert" className="live-error">{error}</p>}
    <div ref={body} className="live-library-body"><NearView root={body}>
      {[...grouped.entries()].map(([proj, list]) => <section key={proj} className="live-tidy-group" aria-label={proj}>
        <header><h3><ProjectTile name={proj} size={18} /> {proj} <span>{list.length}</span></h3></header>
        <ul className="live-rows">
          {list.map(item => {
            const isKept = kept.has(keyOf(item));
            return <li key={item.id} className="live-tidy-row" data-kept={isKept || undefined}>
              <LiveThumb api={api} project={item.project} id={item.id} entry={item.current} poster={item.poster} kind={item.kind} files={item.files} />
              <span className="live-row-text">
                <strong>{item.title}</strong>
                <small>{tidyReasonText(item.reason, item.reasonAt)}</small>
              </span>
              <button className="live-keep-btn" aria-label={`Keep ${item.title}`} aria-pressed={isKept} disabled={busy} onClick={() => toggleKeep(item)}>
                {isKept ? "Keeping" : "Keep"}
              </button>
            </li>;
          })}
        </ul>
      </section>)}
    </NearView></div>
    <footer className="live-tidy-foot">
      <button className="live-primary" disabled={busy || moving.length === 0} onClick={() => void apply()}>
        <Icon icon={Sparkles} size={14} /> {moving.length === 1 ? "Move 1 thing to Done" : `Move all ${moving.length} to Done`}
      </button>
      <button disabled={busy} onClick={onBack}>Not now</button>
    </footer>
  </div>;
}

export function DoneFooter({ count, hasNew = false, undo, onOpenDone, onUndo }: {
  count: number;
  hasNew?: boolean;
  undo: { batchId: string; count: number } | null;
  onOpenDone: () => void;
  onUndo: () => void;
}) {
  return <div className="live-done-footer">
    {undo && <div className="live-undo-bar" role="status">
      <span>Moved {countOf(undo.count, "thing")} to Done</span>
      <button className="live-undo-btn" onClick={onUndo}><Icon icon={RotateCcw} size={14} /> Undo</button>
    </div>}
    <button className="live-done-line" onClick={onOpenDone}>
      <span className="live-done-line-left">
        <Icon icon={Archive} size={16} /> Done, {count}
        {hasNew && <span className="live-done-dot" aria-label="New versions in Done" />}
      </span>
      <span className="live-done-line-right">Search &amp; bring back</span>
    </button>
  </div>;
}

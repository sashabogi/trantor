// The search palette (#5625): one component, two scopes. Project scope is the
// always-visible trigger above every lens; global scope is ⌘K anywhere, searching
// projects by name plus cards across every known board. Results use the board's own
// vocabulary (match.ts): text, #id, @assignee, then message/event/file rows.
import { useEffect, useMemo, useRef, useState } from "react";
import { FileText, MessageSquare, Search } from "lucide-react";
import { HubClient, hubForProject, type Card, type HubEvent } from "../../shared/api/client";
import { loadTasks } from "../../shared/tasks";
import { searchFiles } from "../code/fileApi";
import { paletteHits, type PaletteHit } from "./match";
import { jumpHits, type JumpHit, type JumpSeat } from "./jump";
import { usePeers } from "../../shared/presence";
import { paneTargets } from "../workspace/paneTargets";
import { seatPeers, seatViews } from "../../v2/screens/Workspace/seatModel";
import { useOwnMachineId } from "../../v2/ui/useMachineId";
import { useDecisionsFor } from "../../v2/shell/decisionsAdapter";
import { Chip } from "../../v2/ui/Chip";

export type PaletteScope = { kind: "global" } | { kind: "project"; project: string };
type LoadedProject = { project: string; cards: Card[]; events: HubEvent[] };
type FileSearchProject = { project: string; paths: string[] };

type Row = JumpHit | PaletteHit;

/** The palette's data seams; tests pass doubles for the ones they care about. */
export type PaletteDeps = {
  loadProject: (project: string) => Promise<{ cards: Card[]; events: HubEvent[] }>;
  searchFiles: (project: string, query: string) => Promise<string[]>;
  usePeers: typeof usePeers;
  useOwnMachineId: typeof useOwnMachineId;
  useDecisionsFor: typeof useDecisionsFor;
};

async function loadProject(project: string) {
  const client = new HubClient(await hubForProject(project));
  const [cards, events] = await Promise.all([
    loadTasks(client, project),
    client.events({ project, limit: 500 }).then(r => r.events ?? []),
  ]);
  return { cards, events };
}

const DEFAULT_DEPS: PaletteDeps = { loadProject, searchFiles, usePeers, useOwnMachineId, useDecisionsFor };

const SEAT_TONE = { working: "var(--v2-accent)", "needs-you": "var(--v2-warn)", ready: "var(--v2-ok)", offline: "var(--v2-faint)" } as const;

export function Palette({ scope, projects, searchProjects, client, openProjects, live, onClose, onJumpProject, onJumpSeat, onOpenCard, deps }: {
  scope: PaletteScope;
  /** every known project (global result rows) */
  projects: string[];
  /** the projects this palette may search when scoped; global mode uses every known project */
  searchProjects: string[];
  /** the shell's hub client: seats and decisions are read through it */
  client: HubClient;
  /** projects already open in the shell; the other known projects read "not open" */
  openProjects: string[];
  /** projects with a live orchestrator (live_orchestrators) */
  live: string[];
  onClose: () => void;
  onJumpProject: (p: string) => void;
  /** a seat result: the project's Workspace (there is no seat-selection API yet) */
  onJumpSeat: (project: string, seat: string) => void;
  onOpenCard: (project: string, id: number) => void;
  deps?: Partial<PaletteDeps>;
}) {
  const d: PaletteDeps = { ...DEFAULT_DEPS, ...deps };
  const [query, setQuery] = useState("");
  const [cards, setCards] = useState<Record<string, Card[]>>({});
  const [messages, setMessages] = useState<Record<string, HubEvent[]>>({});
  const [events, setEvents] = useState<Record<string, HubEvent[]>>({});
  const [files, setFiles] = useState<Record<string, string[]>>({});
  const [loading, setLoading] = useState(false);
  const [sel, setSel] = useState(0);
  const [needsYou, setNeedsYou] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const targetProjectKey = (scope.kind === "global" ? projects : searchProjects).join("\u0000");
  const targetProjects = useMemo(
    () => scope.kind === "global" ? projects : searchProjects,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scope.kind, targetProjectKey],
  );

  // Cards and recent bus rows load ONCE per open, per project — the palette filters in memory from
  // there. File search is query-bound because the existing file API is already bounded by query.
  useEffect(() => {
    let alive = true;
    inputRef.current?.focus();
    setLoading(true);
    void (async () => {
      const loaded = await Promise.all(targetProjects.map(async p => {
        try {
          return { project: p, ...await d.loadProject(p) };
        } catch {
          const empty: LoadedProject = { project: p, cards: [], events: [] };
          return empty;
        }
      }));
      if (!alive) return;
      setCards(Object.fromEntries(loaded.map(row => [row.project, row.cards])));
      setEvents(Object.fromEntries(loaded.map(row => [row.project, row.events])));
      setMessages(Object.fromEntries(loaded.map(row => [row.project, row.events.filter(e => e.type === "message")])));
      setLoading(false);
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetProjects.join("\u0000")]);

  useEffect(() => {
    let alive = true;
    const q = query.trim();
    if (!q || q.startsWith("#") || q.startsWith("@")) {
      setFiles({});
      return () => { alive = false; };
    }
    void (async () => {
      const loaded = await Promise.all(targetProjects.map(async p => {
        try { return { project: p, paths: await d.searchFiles(p, q) }; }
        catch {
          const empty: FileSearchProject = { project: p, paths: [] };
          return empty;
        }
      }));
      if (alive) setFiles(Object.fromEntries(loaded.map(row => [row.project, row.paths])));
    })();
    return () => { alive = false; };
  }, [query, targetProjectKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const decisionsFor = d.useDecisionsFor(client);
  const { peers } = d.usePeers(client);
  const machineId = d.useOwnMachineId();
  const seats = useMemo<JumpSeat[]>(() => projects.flatMap(p =>
    seatViews(paneTargets(seatPeers(peers ?? [], p, machineId), null, undefined, p), [])
      .map(v => ({ project: p, name: v.label, presence: v.presence, words: v.words }))), [projects, peers, machineId]);
  const jumps = useMemo(
    () => jumpHits({ query, projects, open: openProjects, live, seats, decisionsFor, needsYou }),
    [query, projects, openProjects, live, seats, decisionsFor, needsYou],
  );
  const found = useMemo<PaletteHit[]>(
    () => needsYou ? [] : paletteHits(query, projects, cards, { includeProjects: false }, { messagesByProject: messages, eventsByProject: events, filesByProject: files }),
    [query, projects, cards, messages, events, files, needsYou],
  );
  const hits = useMemo<Row[]>(() => [...jumps, ...found], [jumps, found]);
  useEffect(() => { setSel(0); }, [query, needsYou]);

  const pick = (h: Row) => {
    if (h.kind === "jump-project") onJumpProject(h.project);
    else if (h.kind === "jump-seat") onJumpSeat(h.project, h.seat);
    else if (h.kind === "project") onJumpProject(h.project);
    else if (h.kind === "card") onOpenCard(h.project, h.card.id);
    else if (h.kind === "message" || h.kind === "event") {
      if (h.cardId !== null) onOpenCard(h.project, h.cardId);
      else onJumpProject(h.project);
    }
    else onJumpProject(h.project);
    onClose();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); onClose(); }
    else if (e.key === "Tab") { e.preventDefault(); setNeedsYou(v => !v); }
    else if (e.key === "ArrowDown") { e.preventDefault(); setSel(s => Math.min(s + 1, hits.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel(s => Math.max(s - 1, 0)); }
    else if (e.key === "Enter" && hits[sel]) { e.preventDefault(); pick(hits[sel]); }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-[12vh]"
         onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="tr-card w-[560px] max-w-[calc(100vw-48px)] overflow-hidden p-0 shadow-2xl">
        <div className="flex items-center gap-2.5 border-b border-[var(--color-tr-edge)] px-4 py-3">
          <Search size={14} strokeWidth={1.75} className="shrink-0 text-[var(--color-tr-muted)]" />
          <input
            ref={inputRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={onKey}
            placeholder={scope.kind === "global"
              ? "Search everywhere — projects, cards, messages, events, files"
              : `Search ${scope.project} — text, #id, @assignee`}
            className="w-full bg-transparent text-[13.5px] outline-none placeholder:text-[var(--color-tr-muted)]/60"
          />
          <button type="button" aria-pressed={needsYou} tabIndex={-1} title="Only what needs you (Tab)" onClick={() => { setNeedsYou(v => !v); inputRef.current?.focus(); }}
            className="shrink-0 rounded-md border-0 bg-transparent p-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--v2-accent)]">
            <Chip tone={needsYou ? "warn" : "neutral"}>Needs you</Chip>
          </button>
          <kbd className="tr-mono shrink-0 rounded border border-[var(--color-tr-edge)] px-1.5 py-0.5 text-[10px] text-[var(--color-tr-muted)]">esc</kbd>
        </div>
        <div role="listbox" aria-label="Results" className="max-h-[46vh] overflow-y-auto py-1.5">
          {hits.length === 0 && !loading && (
            <div className="px-4 py-3 text-[12.5px] text-[var(--color-tr-muted)]">
              {needsYou ? "Nothing needs you." : query.trim() ? "Nothing matches." : "Type to search."}
            </div>
          )}
          {loading && hits.length === 0 && (
            <div className="px-4 py-3 text-[12.5px] text-[var(--color-tr-muted)]">Loading search index…</div>
          )}
          {hits.map((h, i) => (
            <button
              key={hitKey(h)}
              role="option"
              aria-selected={i === sel}
              onClick={() => pick(h)}
              onMouseEnter={() => setSel(i)}
              className={`flex w-full items-center gap-2.5 px-4 py-2 text-left text-[12.5px] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--v2-accent)] ${i === sel ? "bg-white/[0.06]" : ""}`}>
              {renderHit(h, scope)}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function hitKey(h: Row): string {
  if (h.kind === "jump-project") return `jp:${h.project}`;
  if (h.kind === "jump-seat") return `js:${h.project}:${h.seat}`;
  if (h.kind === "project") return `p:${h.project}`;
  if (h.kind === "card") return `c:${h.project}:${h.card.id}`;
  if (h.kind === "message") return `m:${h.project}:${h.event.id ?? h.event.ts}`;
  if (h.kind === "event") return `e:${h.project}:${h.event.id ?? h.event.ts}:${h.event.type}`;
  return `f:${h.project}:${h.path}`;
}

function Dot({ color }: { color: string }) {
  return <span aria-hidden className="inline-block size-2 shrink-0 rounded-full" style={{ background: color }} />;
}

function renderHit(h: Row, scope: PaletteScope) {
  if (h.kind === "jump-project") return (
    <>
      <Dot color={h.live ? "var(--v2-ok)" : "var(--v2-faint)"} />
      <span className="min-w-0 truncate">{h.project}</span>
      <span className="min-w-0 flex-1 truncate text-[var(--v2-muted)]">{h.open ? (h.live ? "orchestrator live" : "open") : "not open, opens it"}</span>
      {h.decisions > 0 && <Chip tone="warn">{h.decisions} {h.decisions === 1 ? "decision" : "decisions"}</Chip>}
    </>
  );
  if (h.kind === "jump-seat") return (
    <>
      <Dot color={SEAT_TONE[h.presence]} />
      <span className="min-w-0 truncate">{h.seat} in {h.project}</span>
      <span className="min-w-0 flex-1 truncate text-[var(--v2-muted)]">seat</span>
      <span className="shrink-0 text-[var(--v2-muted)]">{h.words}</span>
    </>
  );
  if (h.kind === "project") return (
    <>
      <span className="tr-chip shrink-0">project</span>
      <span className="min-w-0 truncate">{h.project}</span>
    </>
  );
  if (h.kind === "card") return (
    <>
      <span className="tr-mono shrink-0 text-[11px] text-[var(--color-tr-muted)]">#{h.card.id}</span>
      <span className="min-w-0 flex-1 truncate">{h.card.title}</span>
      <span className="tr-chip shrink-0">{h.card.status}</span>
      {scope.kind === "global" && <span className="tr-mono shrink-0 text-[10.5px] text-[var(--color-tr-muted)]">{h.project}</span>}
    </>
  );
  if (h.kind === "message") return (
    <>
      <MessageSquare size={13} strokeWidth={1.75} className="shrink-0 text-[var(--color-tr-muted)]" />
      <span className="tr-chip shrink-0">message</span>
      <span className="min-w-0 flex-1 truncate">{h.event.text}</span>
      <span className="tr-mono shrink-0 text-[10.5px] text-[var(--color-tr-muted)]">{h.project}</span>
    </>
  );
  if (h.kind === "event") return (
    <>
      <span className="tr-chip shrink-0">{h.event.type}</span>
      <span className="min-w-0 flex-1 truncate">{h.label}</span>
      <span className="tr-mono shrink-0 text-[10.5px] text-[var(--color-tr-muted)]">{h.project}</span>
    </>
  );
  return (
    <>
      <FileText size={13} strokeWidth={1.75} className="shrink-0 text-[var(--color-tr-muted)]" />
      <span className="tr-chip shrink-0">file</span>
      <span className="min-w-0 flex-1 truncate">{h.path}</span>
      <span className="tr-mono shrink-0 text-[10.5px] text-[var(--color-tr-muted)]">{h.project}</span>
    </>
  );
}

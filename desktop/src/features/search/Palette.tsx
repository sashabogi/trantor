import { Icon as UIIcon } from "../../v2/ui/Icon";
import { useEffect, useId, useMemo, useRef, useState } from "react";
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
import { Dialog } from "../../v2/ui/Dialog";
import { Button } from "../../v2/ui/Button";
import { InteractiveChip } from "../../v2/ui/InteractiveChip";
import { LoadingState } from "../../v2/ui/Spinner";
import { Kbd } from "../../v2/ui/Kbd";
import { formatShortcut } from "../../v2/shell/shortcuts";
import { filterCommands, useCommands, type Command } from "../../v2/shell/commands";
import { ROW, rowTone } from "../../v2/ui/QuickOpen/Picker";
import { Chip } from "../../v2/ui/Chip";

export type PaletteScope = { kind: "global" } | { kind: "project"; project: string };
type LoadedProject = { project: string; cards: Card[]; events: HubEvent[] };
type FileSearchProject = { project: string; paths: string[] };

type Row = JumpHit | PaletteHit | { kind: "command"; command: Command };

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

export function Palette({ scope: initialScope, activeProject, onOpenFile, projects, searchProjects, client, openProjects, live, onClose, onJumpProject, onJumpSeat, onOpenCard, deps }: {
  scope: PaletteScope;
  activeProject?: string;
  onOpenFile?: (project: string, path: string) => void;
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
  const [scope, setScope] = useState(initialScope);
  const projectScope = activeProject || (initialScope.kind === "project" ? initialScope.project : "");
  const commands = useCommands();
  const [retry, setRetry] = useState(0);
  const [failures, setFailures] = useState<string[]>([]);
  const [fileFailures, setFileFailures] = useState<string[]>([]);
  const listId = useId();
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
  const targetProjectKey = (scope.kind === "global" ? projects : scope.project === projectScope ? [scope.project] : searchProjects).join("\u0000");
  const targetProjects = useMemo(
    () => scope.kind === "global" ? projects : scope.project === projectScope ? [scope.project] : searchProjects,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scope.kind, targetProjectKey],
  );

  // Cards and recent bus rows load ONCE per open, per project — the palette filters in memory from
  // there. File search is query-bound because the existing file API is already bounded by query.
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setCards({}); setMessages({}); setEvents({}); setFailures([]);
    void (async () => {
      const failed: string[] = [];
      const loaded = await Promise.all(targetProjects.map(async p => {
        try {
          return { project: p, ...await d.loadProject(p) };
        } catch {
          failed.push(p);
          const empty: LoadedProject = { project: p, cards: [], events: [] };
          return empty;
        }
      }));
      if (!alive) return;
      setCards(Object.fromEntries(loaded.map(row => [row.project, row.cards])));
      setEvents(Object.fromEntries(loaded.map(row => [row.project, row.events])));
      setMessages(Object.fromEntries(loaded.map(row => [row.project, row.events.filter(e => e.type === "message")])));
      setFailures(failed);
      setLoading(false);
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetProjectKey, retry]);

  useEffect(() => {
    let alive = true;
    const q = query.trim();
    setFiles({}); setFileFailures([]);
    if (!q || q.startsWith("#") || q.startsWith("@") || q.startsWith(">")) {
      setFiles({});
      return () => { alive = false; };
    }
    void (async () => {
      const failed: string[] = [];
      const loaded = await Promise.all(targetProjects.map(async p => {
        try { return { project: p, paths: await d.searchFiles(p, q) }; }
        catch {
          failed.push(p);
          const empty: FileSearchProject = { project: p, paths: [] };
          return empty;
        }
      }));
      if (alive) { setFiles(Object.fromEntries(loaded.map(row => [row.project, row.paths]))); setFileFailures(failed); }
    })();
    return () => { alive = false; };
  }, [query, targetProjectKey, retry]); // eslint-disable-line react-hooks/exhaustive-deps

  const decisionsFor = d.useDecisionsFor(client);
  const { peers } = d.usePeers(client);
  const machineId = d.useOwnMachineId();
  const seats = useMemo<JumpSeat[]>(() => projects.flatMap(p =>
    seatViews(paneTargets(seatPeers(peers ?? [], p, machineId), null, undefined, p), [])
      .map(v => ({ project: p, name: v.label, presence: v.presence, words: v.words }))), [projects, peers, machineId]);
  const jumps = useMemo(
    () => query.trim().startsWith(">") ? [] : jumpHits({ query, projects: targetProjects, open: openProjects, live, seats, decisionsFor, needsYou }),
    [query, targetProjects, openProjects, live, seats, decisionsFor, needsYou],
  );
  const found = useMemo<PaletteHit[]>(
    () => needsYou || query.trim().startsWith(">") ? [] : paletteHits(query, targetProjects, cards, { includeProjects: false }, { messagesByProject: messages, eventsByProject: events, filesByProject: files }),
    [query, targetProjects, cards, messages, events, files, needsYou],
  );
  const commandRows = useMemo<Row[]>(() => {
    if (needsYou || /^[#@]/.test(query.trim())) return [];
    return filterCommands(commands.filter(c => (!c.when || c.when() || c.unavailableReason) && !["search.everywhere", "commands.palette"].includes(c.id)), query.replace(/^\s*>\s*/, ""))
      .map(command => ({ kind: "command", command }));
  }, [commands, query, needsYou]);
  const hits = useMemo<Row[]>(() => [...jumps, ...found, ...commandRows], [jumps, found, commandRows]);
  const selected = Math.min(sel, Math.max(0, hits.length - 1));
  useEffect(() => { setSel(0); }, [query, needsYou, targetProjectKey]);
  useEffect(() => { document.getElementById(`${listId}-${selected}`)?.scrollIntoView?.({ block: "nearest" }); }, [listId, selected]);

  const pick = (h: Row) => {
    if (h.kind === "command") {
      if (h.command.when && !h.command.when()) return;
      onClose(); h.command.run(); return;
    }
    if (h.kind === "file" && onOpenFile) { onClose(); onOpenFile(h.project, h.path); return; }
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
    if (e.key === "ArrowDown") { e.preventDefault(); setSel(s => Math.max(0, Math.min(s + 1, hits.length - 1))); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel(s => Math.max(s - 1, 0)); }
    else if (e.key === "Enter" && hits[selected]) { e.preventDefault(); pick(hits[selected]); }
  };

  return (
    <Dialog title="Search and commands" onClose={onClose} initialFocusRef={inputRef}>
      <div className="flex flex-wrap items-center gap-2 pb-3">
        <label className="flex items-center gap-2 text-v2-base">Scope
          <select aria-label="Search scope" value={scope.kind} onChange={e => setScope(e.target.value === "project" && projectScope ? { kind: "project", project: projectScope } : { kind: "global" })}
            className="v2-control rounded-md border border-[var(--v2-control-edge)] bg-[var(--v2-panel)] px-2 py-1 text-v2-base">
            <option value="global">All projects</option>
            {projectScope && <option value="project">{projectScope}</option>}
          </select>
        </label>
        <InteractiveChip selected={needsYou} onClick={() => setNeedsYou(v => !v)}>Needs you</InteractiveChip>
        <span className="text-v2-small text-[var(--v2-muted)]">Use &gt; for commands, #card or @assignee</span>
      </div>
      <label className="flex items-center gap-2 rounded-md border border-[var(--v2-control-edge)] bg-[var(--v2-panel)] px-3 py-2">
        <UIIcon icon={Search} size={16} aria-hidden />
        <span className="sr-only">Search</span>
        <input ref={inputRef} value={query} onChange={e => setQuery(e.target.value)} onKeyDown={onKey}
          role="combobox" aria-expanded="true" aria-controls={listId} aria-activedescendant={hits.length ? `${listId}-${selected}` : undefined}
          autoComplete="off" spellCheck={false} placeholder={scope.kind === "global" ? "Search all projects" : `Search ${scope.project}`}
          className="min-w-0 flex-1 border-0 bg-[var(--v2-panel)] text-v2-base text-[var(--v2-text)] outline-none" />
        <Kbd>esc</Kbd>
      </label>
      <LoadingState loading={loading} label="Loading search index…" step="Reading cards and recent messages" onCancel={onClose} />
      {(failures.length > 0 || fileFailures.length > 0) && <div role="alert" className="flex items-center gap-2 py-2 text-v2-base text-[var(--v2-bad)]">
        <span>Search unavailable for {[...new Set([...failures, ...fileFailures])].join(", ")}. Other results remain available.</span>
        <Button size="sm" onClick={() => setRetry(n => n + 1)}>Retry</Button>
      </div>}
      <div id={listId} role="listbox" aria-label="Results" className="max-h-[46vh] overflow-y-auto py-1.5">
        {hits.map((h, i) => <button key={hitKey(h)} id={`${listId}-${i}`} type="button" role="option" tabIndex={-1}
          aria-selected={i === selected} aria-disabled={h.kind === "command" && h.command.when && !h.command.when() ? true : undefined}
          onClick={() => pick(h)} onMouseEnter={() => setSel(i)} className={`${ROW} ${rowTone(i === selected)}`}>
          {renderHit(h, scope)}
        </button>)}
      </div>
      {hits.length === 0 && !loading && <div className="flex items-center gap-2 py-3 text-v2-base text-[var(--v2-muted)]">
        <span>{needsYou ? "Nothing needs you." : "Nothing matches."}</span>
        <Button size="sm" onClick={() => { setQuery(""); setNeedsYou(false); inputRef.current?.focus(); }}>Clear search</Button>
      </div>}
    </Dialog>
  );
}

function hitKey(h: Row): string {
  if (h.kind === "command") return `command:${h.command.id}`;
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
  if (h.kind === "command") return <>
    <span className="min-w-0 flex-1"><span className="block">{h.command.title}</span>
      {h.command.when && !h.command.when() && <span className="block text-v2-small text-[var(--v2-muted)]">{h.command.unavailableReason}</span>}
    </span>
    <span className="text-v2-small text-[var(--v2-muted)]">{h.command.group}</span>
    {h.command.shortcut && <Kbd>{formatShortcut(h.command.shortcut)}</Kbd>}
  </>;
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
      <span className="shrink-0 rounded-md bg-[var(--v2-panel-2)] px-1 text-v2-small">project</span>
      <span className="min-w-0 truncate">{h.project}</span>
    </>
  );
  if (h.kind === "card") return (
    <>
      <span className="v2-mono shrink-0 text-v2-small text-[var(--v2-muted)]">#{h.card.id}</span>
      <span className="min-w-0 flex-1 truncate">{h.card.title}</span>
      <span className="shrink-0 rounded-md bg-[var(--v2-panel-2)] px-1 text-v2-small">{h.card.status}</span>
      {scope.kind === "global" && <span className="v2-mono shrink-0 text-v2-micro text-[var(--v2-muted)]">{h.project}</span>}
    </>
  );
  if (h.kind === "message") return (
    <>
      <UIIcon icon={MessageSquare} size={14}  className="shrink-0 text-[var(--v2-muted)]" />
      <span className="shrink-0 rounded-md bg-[var(--v2-panel-2)] px-1 text-v2-small">message</span>
      <span className="min-w-0 flex-1 truncate">{h.event.text}</span>
      <span className="v2-mono shrink-0 text-v2-micro text-[var(--v2-muted)]">{h.project}</span>
    </>
  );
  if (h.kind === "event") return (
    <>
      <span className="shrink-0 rounded-md bg-[var(--v2-panel-2)] px-1 text-v2-small">{h.event.type}</span>
      <span className="min-w-0 flex-1 truncate">{h.label}</span>
      <span className="v2-mono shrink-0 text-v2-micro text-[var(--v2-muted)]">{h.project}</span>
    </>
  );
  return (
    <>
      <UIIcon icon={FileText} size={14}  className="shrink-0 text-[var(--v2-muted)]" />
      <span className="shrink-0 rounded-md bg-[var(--v2-panel-2)] px-1 text-v2-small">file</span>
      <span className="min-w-0 flex-1 truncate">{h.path}</span>
      <span className="v2-mono shrink-0 text-v2-micro text-[var(--v2-muted)]">{h.project}</span>
    </>
  );
}

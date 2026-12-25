import { Icon as UIIcon } from "../Icon";
// The source control sidebar (#14044): the one column the Workspace's left side and Code's sidebar share.
// #14344: one header row, a Changes / Files switch, one scroller, what needs the operator first, history folded.
// Every git mutation reuses the Code screen's scoped bridge.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { LockKeyhole, RefreshCw } from "lucide-react";
import { Avatar } from "../Avatar";
import { Button } from "../Button";
import type { ReviewMessage } from "./reviewScope";
import { ago } from "../../../shared/time";
import { ExplorerTree } from "../ExplorerTree";
import { IconButton } from "../IconButton";
import { ErrorState } from "../ErrorState";
import { LoadingState } from "../Spinner";
import { NoteCard } from "../NoteCard";
import { Seg } from "../Seg";
import { isUnmerged } from "../../../features/code/gitApi";
import type { SeatInfo } from "../../screens/Code/model";
import { useScopeGit, type ScopeSnapshot, type ScopeState } from "../../screens/Code/useScopeGit";
import { isWorktreeScope, scopeFetch } from "../../screens/Code/scopeGitApi";
import { scopeWorktreeLabel, useAgentWorktrees, worktreeLabel, worktreeLive, worktreeScope, type AgentWorktree } from "../../screens/Code/useAgentWorktrees";
import { AgentsSection } from "./AgentsSection";
import { BranchesSection } from "./BranchesSection";
import { ChangesSection, groupChanges } from "./ChangesSection";
import { CommitBox } from "./CommitBox";
import { CollapsibleSection } from "./CollapsibleSection";
import { CommitsSection } from "./CommitsSection";
import { LandedSection, SeatIdle, seatIsIdle } from "./LandedSection";
import { PrSection } from "./PrSection";
import { StashesSection } from "./StashesSection";
import { GitBar } from "./GitBar";
import { HealthLine } from "./HealthLine";
import type { Navigate } from "../../routes";
import { readLandedSeen, readScmSectionOpen, readScmView, revealBranches, writeLandedSeen, writeScmView, type ScmView } from "./sectionState";
import { SearchPane } from "../../screens/Code/SearchPane";
import { useShellMode } from "../../shell/shellMode";
import { seatLabel } from "../identity";
import { ListRow } from "../ListRow";
import { effectivePolicy, useGitPolicy } from "../../gitPolicy";
import { landOffered, pendingFirst, sidebarLayout, type SidebarLayout } from "./sidebarMode";
import { usePendingHunks, type ReviewReader } from "./usePendingHunks";
import type { LandClient } from "./landSeat";
import type { GitAiClient } from "./GitAiAction";
import type { DirectAgent } from "./useDirectAgents";

export type ScmSidebarProps = {
  onReviewMessage?: (message: ReviewMessage) => void;
  canAskOrchestrator?: boolean;
  project: string;
  /** the seat whose worktree this reads, or null for the project checkout */
  scope: string | null;
  scopeName: string;
  state: ScopeState;
  /** the project's seats, as screens/Code/useSeats reads them */
  seats: SeatInfo[];
  /** #18107: agents the orchestrator runs outside Trantor, shown under Branches and seats */
  directAgents?: DirectAgent[];
  /** a Branches and seats row click: null is the main checkout */
  onPickScope: (seat: string | null) => void;
  /** #13938: a remote seat's changed-file row opens its diff vs base, read over ssh */
  onOpenRemoteFile?: (seat: string, machine: string, path: string) => void;
  onMutated: () => void;
  /** a tree row, or a search match at its line and column */
  onOpenFile: (path: string, line?: number, column?: number) => void;
  onOpenChange: (path: string) => void;
  /** #14697: a commit opens in History, a landed file's diff names the file to focus */
  onOpenCommit: (sha: string, path?: string) => void;
  onOpenConflict?: (path: string) => void;
  /** the change whose diff the host is showing, if any */
  selectedPath?: string | null;
  /** true when the host follows onPickScope to a worktree scope itself (Code); else the sidebar reads it alone */
  hostPicksWorktree?: boolean;
  /** #14265: told the scope the sidebar is showing, including an agent worktree it reads alone, so opens can name it */
  onShownScope?: (scope: string | null) => void;
  /** lets the checkout health line offer missing-checkout recovery */
  onNavigate?: Navigate;
  /** header-row extras: the column's collapse button, the open-full-tab button */
  actions?: ReactNode;
  /** #14619: the host drives Changes / Files / Search (a folder reveal, Focus search); else the column keeps its own */
  view?: ScmView;
  onView?: (view: ScmView) => void;
  /** bumped by the host after a folder reveal, so the tree reads the folders now left open */
  explorerKey?: number;
  /** #14730: Mixed mode reads each seat's pending hunk count from the hub's reviews */
  reviewReader?: ReviewReader;
  /** #14730 Step 4: Developer mode's Land asks the hub's git policy through this */
  landClient?: LandClient;
  aiClient?: GitAiClient;
};

/** What a git-dependent section shows while the panel has no snapshot. */
function Pending({ state }: { state: ScopeState }) {
  if (state.kind === "error") return <ErrorState title="Git status unavailable" detail={state.reason} />;
  return <LoadingState loading={state.kind === "loading"} label="Reading git…" announce={false} />;
}

const fetchTimes = new Map<string, number>();

function useFetch(project: string, scope: string | null, onMutated: () => void) {
  const key = `${project}:${scope ?? "project"}`;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ key: string; reason: string } | null>(null);
  const [, setFetchedAt] = useState<number>();
  const run = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await scopeFetch(project, scope);
      const at = Date.now();
      fetchTimes.set(key, at);
      setFetchedAt(at);
      onMutated();
    } catch (e) {
      setFailure({ key, reason: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return { busy, run, error: failure?.key === key ? failure.reason : null, fetchedAt: fetchTimes.get(key) };
}

type ViewProps = ScmSidebarProps & { worktrees: AgentWorktree[] };

/** #14300: an agent worktree picked where the host does not scope by it (the Workspace) is read by the sidebar alone. */
function WorktreeScoped(p: ViewProps & { own: string | null }) {
  const { state, refresh } = useScopeGit(p.project, p.own ?? p.scope, "changes");
  const scopeName = p.own ? isWorktreeScope(p.own) ? scopeWorktreeLabel(p.own, p.worktrees) : p.own : p.scopeName;
  return <ScmSidebarView {...p} scope={p.own ?? p.scope} state={p.own ? state : p.state}
    onMutated={() => { if (p.own) refresh(); p.onMutated(); }} scopeName={scopeName} />;
}

export function ScmSidebar(p: ScmSidebarProps) {
  const worktrees = useAgentWorktrees(p.project);
  const [own, setOwn] = useState<string | null>(null);
  // The host's own scope changing (a seat picked in its strip) hands the sidebar back to it.
  useEffect(() => { setOwn(null); }, [p.scope, p.project]);
  const pick = p.onPickScope;
  const hostPicks = p.hostPicksWorktree;
  const onPickScope = useCallback((scope: string | null) => {
    setOwn(scope !== null && (isWorktreeScope(scope) || p.seats.some(s => s.seat === scope && !s.hasWorktree)) && !hostPicks ? scope : null);
    pick(scope);
  }, [pick, hostPicks, p.seats]);
  const shown = own ?? p.scope;
  const report = p.onShownScope;
  useEffect(() => { report?.(shown); }, [report, shown]);
  const view = { ...p, worktrees, onPickScope };
  const remoteScope = p.scope && p.seats.some(s => s.seat === p.scope && !s.hasWorktree) ? p.scope : null;
  const scopeName = p.scope && isWorktreeScope(p.scope) ? scopeWorktreeLabel(p.scope, worktrees) : p.scopeName;
  // Keep one component tree while changing scope so the already-read remote files stay mounted.
  return <WorktreeScoped {...view} own={own ?? remoteScope} scopeName={scopeName} />;
}

const VIEWS = [{ value: "changes", label: "Changes", ariaLabel: "Working tree changes" }, { value: "files", label: "Files" }, { value: "search", label: "Search" }] as const satisfies readonly { value: ScmView; label: string; ariaLabel?: string }[];

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What needs the operator: files in conflict, and agents whose finished work waits in a worktree. */
function NeedsYou({ snap, worktrees, scope, onOpenConflict, onPickScope }: {
  snap: ScopeSnapshot | null; worktrees: AgentWorktree[]; scope: string | null;
  onOpenConflict?: (path: string) => void; onPickScope: (scope: string) => void;
}) {
  const conflicts = snap ? snap.status.filter(isUnmerged) : [];
  const ready = worktrees.filter(w => !worktreeLive(w) && w.changed > 0 && worktreeScope(w) !== scope).slice(0, 2);
  if (conflicts.length === 0 && ready.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 px-3 pb-1 pt-1">
      {conflicts.length > 0 && (
        <NoteCard note="conflicts" action={onOpenConflict ? { label: "Resolve", title: "Open the merge view", onClick: () => onOpenConflict(conflicts[0].path) } : undefined}>
          {plural(conflicts.length, "file is", "files are")} in conflict
        </NoteCard>
      )}
      {ready.map(w => (
        <NoteCard key={w.path} note="ready" action={{ label: "Review", title: "Read this worktree", onClick: () => onPickScope(worktreeScope(w)) }}>
          {worktreeLabel(w)} has {plural(w.changed, "file", "files")} ready in its worktree
        </NoteCard>
      ))}
    </div>
  );
}

const arrows = (snap: ScopeSnapshot) => [snap.ahead ? `↑${snap.ahead}` : "", snap.behind ? `↓${snap.behind}` : ""].filter(Boolean).join(" ");

function ScmSidebarView(p: ViewProps) {
  const snap = p.state.kind === "ok" ? p.state.snap : null;
  const layout = sidebarLayout(useShellMode(), p.scope);
  const { state: checkout } = useScopeGit(p.project, null, "changes");
  const branch = checkout.kind === "ok" ? checkout.snap.branch || "detached" : null;
  const reviewing = p.scope !== null;
  const remoteSeat = p.seats.find(s => s.seat === p.scope && !s.hasWorktree);
  const pick = p.onPickScope;
  const back = useCallback(() => pick(null), [pick]);
  const worktree = p.worktrees.find(w => worktreeScope(w) === p.scope);
  const folder = worktree?.path ?? p.scope ?? "";
  const files = snap?.status.length ?? worktree?.changed;
  const fetch = useFetch(p.project, p.scope, p.onMutated);
  const [ownView, setViewState] = useState<ScmView>(readScmView);
  const view = p.view ?? ownView;
  useEffect(() => {
    // Only a displayed main read establishes the initial window; background reads stay read-only.
    if (view === "changes" && snap?.scope === null && snap.log[0] && !readLandedSeen(p.project, null)) {
      writeLandedSeen(p.project, null, snap.log[0].sha);
    }
  }, [p.project, snap, view]);
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);
  const setView = (next: ScmView) => { setViewState(next); writeScmView(next); p.onView?.(next); };
  // #14619: Search keeps its query, options and results while another view shows.
  const [searched, setSearched] = useState(view === "search");
  if (view === "search" && !searched) setSearched(true);
  const upstreamTitle = snap?.upstream ? `upstream ${snap.upstream}` : "no upstream: ahead counts unlanded work against main";
  const aheadTitle = `${upstreamTitle}${fetch.fetchedAt ? ` · fetched ${ago(fetch.fetchedAt)}` : ""}`;
  const away = snap ? arrows(snap) : "";
  const tone = !snap ? "faint" : snap.behind ? "warn" : snap.ahead ? "accent" : "ok";
  const dotColor = { faint: "var(--v2-faint)", warn: "var(--v2-warn)", accent: "var(--v2-accent)", ok: "var(--v2-ok)" }[tone];
  const dotTitle = away ? aheadTitle : snap?.upstream ? `in sync with ${snap.upstream}` : "all landed";
  return (
    <div data-testid="scm-sidebar" tabIndex={-1} onKeyDown={e => {
      if (reviewing && e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); e.stopPropagation(); back(); }
    }} className="@container flex min-h-0 flex-1 flex-col">
      {reviewing && <div data-review-band title={folder.split("/").pop()} className="flex shrink-0 flex-col gap-2 border-b border-[var(--v2-accent-edge)] bg-[var(--v2-info-soft)] px-3 py-2.5">
        <div className="flex items-center gap-2">
          <Avatar name={p.scopeName} size={22} />
          <div className="min-w-0 flex-1">
            <div className="text-v2-body font-semibold">Reviewing {p.scopeName}'s work</div>
            <div className="v2-mono text-v2-small text-[var(--v2-accent-hi)]">{remoteSeat ? `${remoteSeat.machine ?? "Remote"} · remote worktree` : `its own worktree · ${files === undefined ? "reading files" : plural(files, "file", "files")}`}{(remoteSeat || !layout.staging) && " · read only"}</div>
          </div>
          <UIIcon icon={LockKeyhole} size={14} aria-hidden className="shrink-0 text-[var(--v2-accent-hi)]" />
        </div>
        <Button onClick={back} className="w-full justify-center whitespace-normal">Back to my checkout{branch ? ` (${branch})` : ""}<kbd className="v2-mono text-v2-small text-[var(--v2-muted)]">Esc</kbd></Button>
      </div>}

      <header className="flex shrink-0 flex-col px-3 pt-1">
        <div className="flex h-8 items-center gap-2">
          <span data-state-dot data-tone={tone} role="img" aria-label={dotTitle} title={dotTitle} className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ background: dotColor }} />
          <span hidden={reviewing} className="v2-mono min-w-0 truncate text-v2-body text-[var(--v2-text)]" title={snap?.branch ?? "reading…"}>{snap?.branch ?? "reading…"}</span>
          {away && <span data-ahead className="v2-mono shrink-0 text-v2-body text-[var(--v2-accent)]" title={aheadTitle}>{away}</span>}
          <span className="flex-1" />
          <IconButton label="Fetch from origin" title="Fetch origin with prune" size={24} disabled={fetch.busy || !!remoteSeat} onClick={() => { void fetch.run(); }}>
            <UIIcon icon={RefreshCw} size={14} aria-hidden className={fetch.busy ? "animate-spin" : undefined} />
          </IconButton>
          {p.actions && <span className="flex shrink-0 items-center gap-1">{p.actions}</span>}
        </div>
        <HealthLine project={p.project} onNavigate={p.onNavigate} />
      </header>
      {fetch.error && <ErrorState title="Fetch failed" detail={fetch.error} onRetry={() => { void fetch.run(); }} />}
      {p.state.kind === "error" && <ErrorState title="Source control unavailable" detail={p.state.reason} />}
      <div className="shrink-0 px-3 pb-2 @max-[14rem]:px-1 @max-[14rem]:[&_button]:px-0">
        <Seg fill label="Source control view" options={VIEWS} value={view} onChange={setView} />
      </div>
      {view === "files" && <div ref={setToolbarSlot} data-files-toolbar className="shrink-0" />}
      {/* #14344: one scroller for the whole column; groups open and close in it, none scrolls inside itself. */}
      {view === "changes" && <div data-scm-scroller className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <ChangesView {...p} snap={snap} layout={layout} />
      </div>}
      {/* #14058: a big tree scrolls on its own, so the history headers stay at the foot of the column;
          an open one shares the space and scrolls inside itself. */}
      {view === "files" && <>
        <div data-scm-scroller className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {toolbarSlot && <ExplorerTree key={p.explorerKey ?? 0} project={p.project} seat={p.scope} onOpen={p.onOpenFile} openPath={p.selectedPath ?? null} toolbarSlot={toolbarSlot} />}
        </div>
        {(snap || remoteSeat) && <div data-scm-history className="flex shrink-0 flex-col border-t border-[var(--v2-edge-soft)]">
          <HistorySections {...p} snap={snap} contained />
        </div>}
      </>}
      {searched && <div data-scm-search className={view === "search" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
        <SearchPane project={p.project} scope={p.scope} onOpen={p.onOpenFile} onMutated={p.onMutated} />
      </div>}
    </div>
  );
}

/** #14730: Mixed mode's first group, the seats whose hunks wait on the operator, most first. */
function ReviewFirst({ rows, scope, onPickScope }: { rows: { seat: string; pending: number }[]; scope: string | null; onPickScope: (seat: string) => void }) {
  return (
    <CollapsibleSection section="review" title="Waiting for your review" count={rows.length}>
      {rows.map(row => (
        <ListRow key={row.seat} selected={scope === row.seat} name={seatLabel(row.seat)}
          leading={<Avatar name={row.seat} size={16} />}
          trailing={<span data-pending={row.seat} className="v2-mono shrink-0 text-v2-small text-[var(--v2-warn)]">{plural(row.pending, "hunk", "hunks")}</span>}
          main={{ "data-review-row": row.seat, onClick: () => onPickScope(row.seat), title: `Review ${seatLabel(row.seat)}'s pending hunks` }} />
      ))}
    </CollapsibleSection>
  );
}

function ChangesView(p: ViewProps & { snap: ScopeSnapshot | null; layout: SidebarLayout }) {
  const { snap, layout } = p;
  const remoteSeat = p.seats.find(s => s.seat === p.scope && !s.hasWorktree);
  const groups = !remoteSeat && snap ? groupChanges(snap.status) : null;
  const writable = layout.staging && snap?.scope === p.scope;
  const scopeKey = JSON.stringify([p.project, p.scope]);
  const seatNames = p.seats.filter(s => s.hasWorktree).map(s => s.seat);
  const pending = usePendingHunks(p.reviewReader, p.project, seatNames, layout.reviewFirst);
  const waiting = layout.reviewFirst ? pendingFirst(seatNames, pending) : [];
  const files = snap?.status.length ?? p.worktrees.find(w => worktreeScope(w) === p.scope)?.changed;
  // Acknowledge the newest displayed landing, never an unrelated HEAD beyond it.
  const markSeen = () => {
    if (snap?.landed?.[0]) writeLandedSeen(p.project, snap.scope, snap.landed[0].sha);
    p.onMutated();
  };
  return (
    <>
      {writable && snap && groups && <CommitBox key={scopeKey} project={p.project} snap={snap} staged={groups.staged.length}
        onDone={p.onMutated} aiClient={p.aiClient} />}
      {waiting.length > 0 && <ReviewFirst rows={waiting} scope={p.scope} onPickScope={p.onPickScope} />}
      {!remoteSeat && <PrSection project={p.project} scope={p.scope} snap={snap} onMutated={p.onMutated} />}
      {snap && (snap.landed?.length ?? 0) > 0 && (
        <LandedSection commits={snap.landed ?? []} truncated={snap.landedMore ?? false} log={snap.log}
          onOpenCommit={p.onOpenCommit} onSeen={markSeen} />
      )}
      {!remoteSeat && snap && seatIsIdle(p.scope !== null && !isWorktreeScope(p.scope), snap) && <SeatIdle name={p.scopeName} />}
      {remoteSeat && snap && !snap.landed?.length && <div className="px-3 py-2 text-v2-body text-[var(--v2-muted)]">{p.scopeName} has nothing landed since you last looked.</div>}
      <NeedsYou snap={remoteSeat ? null : snap} worktrees={p.worktrees} scope={p.scope} onOpenConflict={p.onOpenConflict} onPickScope={p.onPickScope} />
      {layout.manualGit && p.scope === null && snap && <GitBar project={p.project} scope={null} snap={snap} onMutated={p.onMutated} />}
      {!remoteSeat && (snap && groups
        ? <ChangesSection key={`changes:${scopeKey}:${layout.manualGit}`} project={p.project} snap={snap} groups={groups} selected={p.selectedPath ?? null} onOpen={p.onOpenChange}
          onMutated={p.onMutated} onOpenConflict={p.onOpenConflict} readOnly={!writable} />
        : <Pending state={p.state} />)}
      {p.scope !== null && <div className="flex flex-wrap gap-1.5 px-3 py-2">
        <Button disabledReason="Merging a worktree into main is not available in this sidebar">Merge into main</Button>
        <Button disabledReason={!p.onReviewMessage ? "Open the Workspace to message this agent" : isWorktreeScope(p.scope) && !p.canAskOrchestrator ? "Sub-agents don't take messages; start the orchestrator to ask about this work." : files === undefined ? "Reading the worktree files" : null}
          onClick={() => { if (p.scope && files !== undefined) p.onReviewMessage?.({ scope: p.scope, name: p.scopeName, files }); }}>
          {isWorktreeScope(p.scope) ? "Ask the orchestrator" : `Message ${p.scopeName}`}
        </Button>
      </div>}
      {p.worktrees.length > 0 && (
        <CollapsibleSection section="agents" title="Agents working" count={p.worktrees.length}>
          <AgentsSection project={p.project} worktrees={p.worktrees} scope={p.scope} onPickScope={p.onPickScope} />
        </CollapsibleSection>
      )}
      {(snap || remoteSeat) && <HistorySections {...p} snap={snap} />}
    </>
  );
}

/** Recent commits, Stashes, and Branches and seats: under the changes, or pinned under the Files tree (contained). */
function HistorySections(p: ViewProps & { snap: ScopeSnapshot | null; contained?: boolean }) {
  const { snap, contained } = p;
  const remoteSeat = p.seats.some(s => s.seat === p.scope && !s.hasWorktree);
  const mode = useShellMode();
  const layout: SidebarLayout = sidebarLayout(mode);
  const policy = useGitPolicy(p.project);
  const canLand = landOffered(layout, { source: policy.source, effective: effectivePolicy(policy, mode) });
  // #18107: a direct agent is easy to miss inside a closed group, so the section opens when one
  // appears — unless the operator closed it himself, which the stored choice records.
  const directCount = p.directAgents?.length ?? 0;
  const sawAgents = useRef(false);
  useEffect(() => {
    const appeared = directCount > 0 && !sawAgents.current;
    sawAgents.current = directCount > 0;
    if (appeared && readScmSectionOpen("branches", true)) revealBranches();
  }, [directCount]);
  return (
    <>
      {!remoteSeat && snap && <CollapsibleSection section="commits" title="Recent commits" count={snap.log.length} defaultOpen={false} contained={contained}>
        <CommitsSection key={p.scope ?? "project"} log={snap.log} onOpen={p.onOpenCommit} />
      </CollapsibleSection>}
      {!remoteSeat && layout.manualGit && <CollapsibleSection section="stashes" title="Stashes" defaultOpen={false} contained={contained}>
        <StashesSection project={p.project} scope={p.scope} onMutated={p.onMutated} />
      </CollapsibleSection>}
      <CollapsibleSection section="branches" title="Branches and seats" count={1 + p.seats.length + directCount} defaultOpen={false} contained={contained}>
        <BranchesSection project={p.project} scope={p.scope} seats={p.seats} onPickScope={p.onPickScope} onOpenRemoteFile={p.onOpenRemoteFile}
          directAgents={p.directAgents}
          land={canLand && p.landClient ? { client: p.landClient, onLanded: p.onMutated } : undefined} />
      </CollapsibleSection>
    </>
  );
}

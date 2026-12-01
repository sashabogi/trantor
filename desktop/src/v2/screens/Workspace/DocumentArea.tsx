// The Workspace's document centre (#14619): the tab row, a 32px context row and the active
// document's body, the editor, previews, diffs, conflicts, history, a remote review or the browser.
// It is the Code screen's editor column without the Code screen around it.
import { Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { HubClient } from "../../../shared/api/client";
import { useTasks } from "../../../shared/tasks";
import { conflictPaths } from "../../../features/code/gitApi";
import { BackToGraph } from "../../../features/code/graph/BackToGraph";
import { isGraphBackKey, type GraphOrigin } from "../../../features/code/graph/graphOrigin";
import type { Navigate } from "../../routes";
import { clearGraphBack, currentGraphBack, watchGraphBack } from "../../shell/graphBack";
import { useShellMode } from "../../shell/shellMode";
import type { AskSeat } from "../Code/AskControls";
import type { PickerActions } from "../Code/BranchPicker";
import { ConflictView } from "../Code/ConflictView";
import type { SeatInfo } from "../Code/model";
import { NotWiredBlock } from "../Code/parts";
import { RemoteSeatCode } from "../Code/RemoteSeatCode";
import { branchMutationRefusal } from "../Code/scopeGitApi";
import { DiffDocument, HistoryDocument, type ChatActs } from "../Code/SourceDocuments";
import { TabBar, type CodeTab } from "../Code/TabBar";
import { useScopeGit, type ScopeGit, type ScopeSnapshot } from "../Code/useScopeGit";
import { BrowserTab } from "./BrowserTab";
import type { BrowserPreview } from "./browserModel";
import { usePanes } from "./panes";
import { diffId, type Workbench } from "./workbench";

const copy = (text: string) => { void navigator.clipboard?.writeText(text).catch(() => undefined); };
const scopeName = (scope: string | null) => (scope ? `${scope}'s worktree` : "project checkout");

export type DocumentAreaProps = {
  bench: Workbench; client: HubClient; project: string; onNavigate: Navigate;
  /** the project's seats, for the branch picker and the editor's ask menu */
  seats: SeatInfo[]; askSeats: AskSeat[];
  onAddToChat: (text: string) => void;
  onSendToSeat: (seat: string, text: string) => void;
  onMessageSeat: (seat: string) => void;
  /** the left column's Search; the + on the tab row opens it */
  onSearch: () => void;
  /** false while the slot is hidden: the native browser page must not stay over another view */
  visible: boolean;
  previews?: BrowserPreview[];
  /** Orchestrator's "Back to seat", at the start of the context row */
  lead?: ReactNode;
};

/** The active document's git snapshot; every reader of one scope shares a subscription. */
function WithSnap({ project, scope, children }: { project: string; scope: string | null; children: (git: ScopeGit, snap: ScopeSnapshot) => ReactNode }) {
  const git = useScopeGit(project, scope);
  if (git.state.kind === "error") return <div className="p-4"><NotWiredBlock title="Git could not be read for this view" line={git.state.reason} /></div>;
  if (git.state.kind === "loading") return <div className="px-4 py-6 text-v2-base text-[var(--v2-muted)]">Reading git</div>;
  return <>{children(git, git.state.snap)}</>;
}

function FileBody({ tab, bench, p }: { tab: CodeTab; bench: Workbench; p: DocumentAreaProps }) {
  const git = useScopeGit(p.project, tab.scope);
  const snap = git.state.kind === "ok" ? git.state.snap : null;
  const reveal = bench.reveal && bench.reveal.tab === tab.id ? bench.reveal : undefined;
  const { markDirty } = bench.docs;
  const { FileEditor } = usePanes();
  const onDirty = useCallback((d: boolean) => markDirty(tab.id, d), [markDirty, tab.id]);
  return (
    <Suspense fallback={<div className="px-4 py-6 text-v2-base text-[var(--v2-muted)]">Opening the editor</div>}>
      {/* #14072: keyed by tab so a switch remounts cleanly and the draft resumes from the tab's cache. */}
      <FileEditor key={tab.id} project={p.project} scope={tab.scope} path={tab.path ?? ""} onOpenFile={path => bench.openFile(path, tab.scope)}
        reveal={reveal} headRev={snap?.log[0]?.sha ?? null} onDirty={onDirty} onSaved={git.refresh}
        seats={p.askSeats} onAsk={p.onAddToChat} onSendToSeat={p.onSendToSeat} />
    </Suspense>
  );
}

/** #14084 drill: a file with no uncommitted change has no diff to land on, so its editor opens instead. */
function DiffBody({ project, tab, snap, git, bench, acts }: { project: string; tab: CodeTab; snap: ScopeSnapshot; git: ScopeGit; bench: Workbench; acts: ChatActs }) {
  const path = tab.path ?? "";
  const changed = snap.status.some(s => s.path === path);
  const { close } = bench.docs;
  const { openFile } = bench;
  // Only the first snapshot decides: a diff that empties later (a discard, a commit) stays put.
  const [decided, setDecided] = useState(false);
  useEffect(() => {
    if (decided) return;
    setDecided(true);
    if (changed) return;
    close(diffId(tab.scope, path));
    openFile(path, tab.scope);
  }, [decided, changed, close, openFile, tab.scope, path]);
  return <DiffDocument project={project} snap={snap} path={path} acts={acts}
    onOpenFile={file => bench.openFile(file, tab.scope)} onMutated={git.refresh} />;
}

function Body({ tab, p, acts, picker, onError }: { tab: CodeTab; p: DocumentAreaProps; acts: ChatActs; picker: PickerActions; onError: (m: string) => void }) {
  const { bench } = p;
  const cards = useTasks(p.client, p.project);
  if (tab.kind === "file") return <FileBody tab={tab} bench={bench} p={p} />;
  if (tab.kind === "remote") {
    return <RemoteSeatCode key={tab.id} project={p.project} seat={tab.scope ?? ""} machine={tab.machine ?? ""}
      onCheckout={() => { bench.docs.close(tab.id); bench.openHistory(null); }} onAddToChat={p.onAddToChat} />;
  }
  if (tab.kind === "browser") {
    // The native page sits over this region only while it shows; unmounting hides it (#14505).
    return p.visible ? <BrowserTab project={p.project} previews={p.previews} onMaximize={() => {}} /> : null;
  }
  return (
    <WithSnap project={p.project} scope={tab.scope}>
      {(git, snap) => {
        if (tab.kind === "diff") return <DiffBody project={p.project} tab={tab} snap={snap} git={git} bench={bench} acts={acts} />;
        if (tab.kind === "conflict") {
          return <ConflictView project={p.project} snap={snap} path={tab.path ?? conflictPaths(snap.status)[0] ?? null}
            onPick={path => bench.openConflict(path, tab.scope)} onResolved={git.refresh} />;
        }
        return <HistoryDocument project={p.project} snap={snap} seats={p.seats} cards={cards} acts={acts} picker={picker}
          selectedKey={tab.sha ?? null} onSelectKey={sha => bench.openHistory(tab.scope, sha)} onNavigate={p.onNavigate}
          onMutated={git.refresh} onError={onError} onOpenFile={path => bench.openFile(path, tab.scope)}
          onOpenConflict={path => bench.openConflict(path, tab.scope)} />;
      }}
    </WithSnap>
  );
}

function useGraphOrigin(project: string, activePath: string | null, onNavigate: Navigate, visible: boolean) {
  const [origin, setOrigin] = useState<GraphOrigin | null>(currentGraphBack);
  useEffect(() => watchGraphBack(() => setOrigin(currentGraphBack())), []);
  const back = useCallback(() => { clearGraphBack(); onNavigate("graph"); }, [onNavigate]);
  // Cmd+[ (browser-style back) returns to the graph; a field being typed in keeps the key.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!visible || !origin || origin.project !== project) return;
      if (!isGraphBackKey(e) || e.defaultPrevented) return;
      if (e.target instanceof Element && e.target.closest("textarea, input, .monaco-editor")) return;
      e.preventDefault();
      back();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [origin, project, back, visible]);
  return { origin: origin?.project === project && origin.path === activePath ? origin : null, back };
}

export function DocumentArea(p: DocumentAreaProps) {
  const { bench } = p;
  const { docs } = bench;
  const active = docs.active;
  const [notice, setNotice] = useState<string | null>(null);
  const mode = useShellMode();
  const scope = active?.scope ?? null;
  const working = p.seats.find(seat => seat.seat === scope)?.presence === "working";
  const branchRefusal = branchMutationRefusal(scope, mode) ?? (working ? `${scope} is working; change its worktree after the turn ends` : null);
  const acts = useMemo<ChatActs>(() => ({ addToChat: p.onAddToChat, copy, branchRefusal }), [p.onAddToChat, branchRefusal]);
  const picker: PickerActions = {
    onCheckout: () => bench.openHistory(null),
    onSeat: seat => bench.openHistory(seat),
    onCompare: seat => bench.openHistory(seat, "unlanded"),
    onMessage: p.onMessageSeat,
    onCopy: copy,
  };
  const activePath = active?.kind === "file" ? active.path ?? null : null;
  const graph = useGraphOrigin(p.project, activePath, p.onNavigate, p.visible);
  return (
    <section aria-label="Documents" data-region="documents" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <TabBar tabs={docs.tabs} activeId={docs.activeId} dirty={docs.dirty} confirmId={docs.confirmId}
        onActivate={docs.activate} onRequestClose={docs.requestClose} onConfirmClose={docs.confirmClose} onCancelClose={docs.cancelClose}
        onNew={p.onSearch} />
      {(active || p.lead) && (
        <div data-context-row className="flex h-8 shrink-0 items-center gap-2 border-b border-[var(--v2-edge)] bg-[var(--v2-panel-2)] px-3 text-v2-body text-[var(--v2-muted)]">
          {p.lead}
          {active && <span className="v2-mono min-w-0 flex-1 truncate text-[var(--v2-text-2)]" title={active.path ?? active.label}>{active.path ?? active.label}</span>}
          {active && active.kind !== "browser" && <span className="shrink-0 truncate" data-doc-scope>{active.kind === "remote" ? `${active.scope} on ${active.machine}, read only` : scopeName(active.scope)}</span>}
          {graph.origin && <BackToGraph origin={graph.origin} project={p.project} activePath={activePath} onBack={graph.back} />}
        </div>
      )}
      {notice && <button type="button" role="alert" onClick={() => setNotice(null)} title="Dismiss" className="border-0 border-b border-[var(--v2-edge)] bg-[var(--v2-bad-soft)] px-4 py-1.5 text-left text-v2-body text-[var(--v2-bad)]">{notice}</button>}
      <div data-testid="document-body" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
        {active
          ? <Body key={active.id} tab={active} p={p} acts={acts} picker={picker} onError={setNotice} />
          : <div className="m-5 rounded-xl border border-dashed border-[var(--v2-edge-2)] p-6 text-center text-v2-base leading-relaxed text-[var(--v2-muted)]">
            Open a file from Files, a change from Changes or a match from Search. It opens here as a tab.
          </div>}
      </div>
    </section>
  );
}

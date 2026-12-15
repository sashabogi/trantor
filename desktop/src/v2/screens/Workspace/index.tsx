import { watchSelectionDraft } from "./selectionDraft";
import { Omnibox } from "./Omnibox";
import { peekReviewMessage, takeReviewMessage, type ReviewMessage } from "../../ui/ScmSidebar/reviewScope";
import { isWorktreeScope } from "../Code/scopeGitApi";
import type { ReviewDraft } from "./reviewDraft";
import { useActivePane } from "../../ui/useActivePane";
// One host per seat survives layout changes and document switches within a project.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { BROWSER_REVEAL_EVENT, type BrowserState } from "./browserModel";
import type { ScreenProps } from "../../routes";
import { usePreviews } from "./usePreviews";
import { previewStore } from "./previewStore";
import { BrowserTab } from "./BrowserTab";
import { ChatLinks } from "../../chat/LinkContext";
import { ChangesOverview, SessionColumn } from "./ChatColumn";
import { ReviewTabs } from "./ReviewTabs";
import { useChatColumn, useFilesColumn, useReviewTabs, useReviewTabsEnabled, useSessionFace, type ReviewTarget } from "./chatColumnState";
import { FilesColumn } from "./FilesColumn";
import { useWorkspaceColumns } from "./layoutState";
import { usePanelSlot } from "../../shell/panelSlots";
import { layoutOf, useShellMode } from "../../shell/shellMode";
import { BottomPanel } from "../../ui/BottomPanel";
import { Output } from "../../ui/BottomPanel/Output";
import { Problems } from "../../ui/BottomPanel/Problems";
import { Terminals } from "../../ui/BottomPanel/Terminals";
import { readScmView, revealBranches, requestNewFile, writeScmView, type ScmView } from "../../ui/ScmSidebar/sectionState";
import { revealFolder } from "../Code/revealFolder";
import { useCodeCommands } from "../Code/useCodeCommands";
import { usePanes } from "./panes";
import { useSeats } from "../Code/useSeats";
import { CenterTabs } from "./CenterTabs";
import { CrewNotice } from "./SeatBar";
import { DocumentArea } from "./DocumentArea";
import { SeatPaneHosts } from "./SeatPane";
import { SeatActivity } from "./SeatActivity";
import { SeatGrid } from "./SeatGrid";
import { SeatStrip } from "./SeatStrip";
import { liveSeats, matchSeatKey, tileSeats, visibleSeats, type Layout, type SeatView } from "./seatModel";
import { markSeatSeen, onAttentionSeenChange, seatSeenAt } from "../../../shared/attention";
import { peekWorkspaceSeat, takeWorkspaceSeat, watchWorkspaceSeat, workspaceSeatFace } from "../../shell/seatIntent";
import { useCrew } from "./useCrew";
import { useSeatDiff } from "./useSeatDiff";
import { browserHasPage, readStoredTab, restoredTab, storeTab } from "./tabState";
import { cardOf, useMayDo, useWorkspaceData } from "./useWorkspaceData";
import { OfflineSessions, ReviewContent } from "./RightPanel";
import { StartOrchestrator } from "./StartOrchestrator";
import type { WorkTab } from "./WorkArea";
import { MixedReview } from "./MixedReview";
import { useMixedReviews } from "./reviewState";
import { useWorkbench } from "./workbench";

const LAYOUT_KEY = "trantor.v2.workspace.layout";

function readLayout(): Layout {
  try {
    const v = localStorage.getItem(LAYOUT_KEY);
    return v === "split" || v === "grid" ? v : "focus";
  } catch { return "focus"; }
}

/** The chosen seat, else the first live crew seat, else whatever leads the strip. */
// #13987 drill: opening a project lands on its orchestrator, not the first crew seat.
export function pickSeat(seats: SeatView[], key: string | null): SeatView | undefined {
  return seats.find(s => s.key === key)
    ?? liveSeats(seats).find(s => s.isOrchestrator) ?? liveSeats(seats)[0] ?? seats[0];
}

const seatKey = (project: string) => `trantor.v2.workspace.seat.${project}`;
function readSeat(project: string): string | null {
  try { return localStorage.getItem(seatKey(project)); } catch { return null; }
}

function EmptyCrew() {
  return (
    <div className="m-5 rounded-xl border border-dashed border-[var(--v2-edge-2)] p-6 text-center text-v2-base leading-relaxed text-[var(--v2-muted)]">
      No crew on this project yet. Add a seat above and its live terminal renders here.
    </div>
  );
}

/** #14619: after a mode switch the regions fade for --v2-dur-2, then Monaco and xterm re-measure. */
function useLayoutSettle(dev: boolean): boolean {
  const [settling, setSettling] = useState(false);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    setSettling(true);
    const t = setTimeout(() => { setSettling(false); window.dispatchEvent(new Event("resize")); }, 180);
    return () => clearTimeout(t);
  }, [dev]);
  return settling;
}

/** A callback whose identity never changes but always calls the latest function. */
function useLatest<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}

function useWorkspaceSeats({ client, project, onNavigate, wake, orchestratorLive }: ScreenProps) {
  const shellMode = useShellMode();
  const dev = layoutOf(shellMode) === "developer";
  const mixed = shellMode === "mixed";
  const settling = useLayoutSettle(dev);
  const data = useWorkspaceData(client, project);
  const tabsEnabled = useReviewTabsEnabled();
  const reviews = useReviewTabs(project);
  const reviewTarget = tabsEnabled ? reviews.target : null;
  const { face, setFace } = useSessionFace(project);
  const [selKey, setSelKeyState] = useState<string | null>(() => readSeat(project));
  // Bringing a hunk to the orchestrator keeps the reviewed worktree in the center.
  const [reviewKey, setReviewKey] = useState<string | null>(null);
  const lastProject = useRef(project);
  useEffect(() => {
    if (lastProject.current === project) return;
    lastProject.current = project;
    setSelKeyState(readSeat(project));
    setReviewKey(null);
  }, [project]);
  const setSelKey = useCallback((key: string, retainReview: string | null = null, preserveTarget = false) => {
    setReviewKey(retainReview);
    if (!retainReview && !preserveTarget) reviews.closeAll();
    setSelKeyState(key);
    try { localStorage.setItem(seatKey(project), key); } catch { /* storage blocked: the choice lasts the session */ }
  }, [project, reviews.closeAll]);
  const [seenTick, setSeenTick] = useState(0);
  useEffect(() => onAttentionSeenChange(() => setSeenTick(n => n + 1)), []);
  const seenAt = useCallback((session: string) => seatSeenAt(session), [seenTick]);
  const [layout, setLayout] = useState<Layout>(readLayout);
  const [storedTab, setTab] = useState<WorkTab>("terminal");
  // #14513: the picked tab is where this project's Workspace reopens.
  const pickTab = useCallback((t: WorkTab) => {
    setTab(t);
    storeTab(project, t);
  }, [project]);
  // #14505: a maximized browser fills the Workspace; Esc or Restore puts the columns back.
  const [browserMax, setBrowserMax] = useState(false);
  const messageRef = useRef<HTMLInputElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  // #14618: one allocator sizes both columns per project and layout; narrow windows turn them into drawers.
  const { files: filesCol, chat: chatCol } = useWorkspaceColumns(project, workspaceRef, useFilesColumn(), useChatColumn());
  // #14512: the top-bar cluster drives these columns; the old chevron and X controls are gone.
  usePanelSlot("left", { open: filesCol.shown, toggle: () => filesCol.show(!filesCol.shown) });
  usePanelSlot("right", { open: chatCol.shown, toggle: () => chatCol.show(!chatCol.shown) });
  const showFiles = useLatest(filesCol.show);
  const mayDo = useMayDo(project);
  const crew = useCrew(project, data.refresh);

  const previews = usePreviews(project);
  const seats = useMemo(() => data.seats ?? [], [data.seats]);
  useEffect(() => {
    if (data.seats === null) return;
    for (const p of previewStore.read(project)) {
      if (!seats.some(s => s.agent === p.seat && s.presence !== "offline")) previewStore.end(project, p.seat);
    }
  }, [project, seats, data.seats]);
  const selected = pickSeat(seats, selKey);
  const tab = selected?.isOrchestrator && storedTab === "changes" ? "terminal" : storedTab;
  const orchestrator = seats.find(seat => seat.isOrchestrator);
  const reviewSeat = reviewTarget
    ? reviewTarget.scope === null ? orchestrator : seats.find(seat => seat.agent === reviewTarget.scope)
    : seats.find(seat => seat.key === reviewKey) ?? selected;
  const diff = useSeatDiff(project, reviewSeat, !reviewTarget && !mixed);
  const pickLayout = useCallback((l: Layout) => {
    setLayout(l);
    try { localStorage.setItem(LAYOUT_KEY, l); } catch { /* storage blocked: the layout lasts the session */ }
  }, []);

  return { client, project, onNavigate, wake, orchestratorLive, dev, mixed, settling, data, setSelKey, seenAt, layout, tab, setTab,
    pickTab, browserMax, setBrowserMax, messageRef, workspaceRef, filesCol, chatCol, showFiles, face, setFace, orchestrator, mayDo,
    crew, previews, seats, selected, reviewSeat, reviewTarget, reviews, tabsEnabled, diff, pickLayout };
}

function useWorkspaceDocuments(s: ReturnType<typeof useWorkspaceSeats>) {
  const { client, project, dev, mixed, selected, seats, setSelKey, pickLayout, pickTab, showFiles, layout, browserMax, tab } = s;
  // The active center view is independent of the documents kept open in the workbench.
  const [front, setFront] = useState<"document" | "review" | "overview">("review");
  const [browserLoading, setBrowserLoading] = useState(false);
  const showSession = useLatest(() => {
    s.setBrowserMax(false);
    if (!dev) { pickLayout("focus"); pickTab("terminal"); }
    s.chatCol.show(true);
  });
  const selectView = (view: WorkTab) => {
    setFront("overview");
    if (view === "terminal") showSession();
    else { pickLayout("focus"); pickTab(view); }
  };
  const [scmView, setScmViewState] = useState<ScmView>(readScmView);
  const setScmView = useCallback((v: ScmView) => { setScmViewState(v); writeScmView(v); }, []);
  const [explorerKey, setExplorerKey] = useState(0);
  // Crew seats keep their scope across machines; remote Landed reads the local checkout’s stamped history.
  // Developer keeps the checkout scope until an explicit scope pick.
  const [shownScope, setShownScope] = useState<string | null>(null);
  const [devScope, setDevScope] = useState<string | null>(null);
  const seatScope = selected && !selected.isOrchestrator && !selected.isHelper && !selected.agentInfo ? selected.agent : null;
  const scope = dev ? devScope : seatScope;
  // #14047 drill: the seat rows under Branches and seats, branch and ahead count included.
  const { seats: seatInfos } = useSeats(client, project);
  // A row click in the sidebar's Branches and seats section: that seat in the strip, the main checkout row the orchestrator.
  const pickScope = useCallback((seat: string | null) => {
    if (dev) { setDevScope(seat); return; }
    const view = seat === null ? seats.find(s => s.isOrchestrator) : seats.find(s => s.agent === seat);
    if (view) setSelKey(view.key);
  }, [dev, seats, setSelKey]);
  const revealCenter = useLatest((view: "document" | "review") => {
    setFront(view);
    s.setBrowserMax(false);
    if (s.filesCol.frame.placement === "drawer") s.filesCol.show(false);
    if (s.chatCol.frame.placement === "drawer") s.chatCol.show(false);
  });
  const onOpened = useCallback(() => revealCenter("document"), [revealCenter]);
  const onRevealFolder = useCallback((path: string, seat: string | null) => {
    revealFolder(project, seat, path);
    setExplorerKey(n => n + 1);
    setScmView("files");
    showFiles(true);
  }, [project, setScmView, showFiles]);
  const onSourceControl = useLatest((seat: string | null) => {
    pickScope(seat);
    setScmView("changes");
    showFiles(true);
  });
  useEffect(() => { setFront("review"); setDevScope(null); }, [project]);
  // #14630: the chat header's branch chip selects that chat's session row and opens the column on it.
  const pickBranch = useLatest((seat: string | null) => {
    pickScope(seat);
    setScmView("changes");
    revealBranches();
    showFiles(true);
  });
  const bench = useWorkbench(project, { onOpened, onRevealFolder, onSourceControl });
  const showSearch = useCallback(() => { setScmView("search"); showFiles(true); }, [setScmView, showFiles]);
  // #14633: ⌘N and the palette's New file… open the Files column on the tree's inline create input.
  const newFile = useLatest(() => { setScmView("files"); showFiles(true); requestNewFile(); });
  useCodeCommands({ project, scope, refresh: () => {}, onError: () => {}, showSearch, newFile });

  // #14265: the opens carry the scope the sidebar shows, which is a wt: scope while an agent worktree is picked.
  const leftScope = shownScope ?? scope;
  const openFile = (path: string, line?: number, column?: number) => bench.openFile(path, leftScope, line, column);
  const showReview = (target: ReviewTarget) => {
    if (!s.tabsEnabled) return false;
    revealCenter("review");
    s.reviews.open(target);
    return true;
  };
  const openChangeAt = (path: string, scope: string | null) => {
    if (!showReview({ kind: "diff", scope, path })) bench.openDiff(path, scope);
  };
  const openChange = (path: string) => openChangeAt(path, leftScope);
  const openConflict = (path: string) => bench.openConflict(path, leftScope);
  const openCommitAt = (scope: string | null, sha: string, file?: string) => {
    if (!showReview({ kind: "commit", scope, sha, path: file })) bench.openHistory(scope, sha, file);
  };
  const openCommit = (sha: string, file?: string) => openCommitAt(leftScope, sha, file);
  const openRemoteFile = (seat: string, machine: string, path: string) => {
    if (!showReview({ kind: "diff", scope: seat, machine, path })) bench.openRemote(seat, machine, path);
  };

  const [chatFocusTick, setChatFocusTick] = useState(0);
  useEffect(() => {
    if (!chatFocusTick) return;
    const focusBox = () => {
      const box = s.workspaceRef.current?.querySelector<HTMLTextAreaElement>("[data-v2-chat] textarea");
      if (!box) return false;
      box.focus();
      return true;
    };
    focusBox();
    const raf = requestAnimationFrame(() => { focusBox(); });
    return () => cancelAnimationFrame(raf);
  }, [chatFocusTick, s.workspaceRef]);
  const focusOrchestratorChat = useLatest((retainReview: boolean = false) => {
    showSession();
    s.setFace("chat");
    if (s.orchestrator) {
      setSelKey(s.orchestrator.key, retainReview ? s.reviewSeat?.key ?? null : null, retainReview);
      markSeatSeen(s.orchestrator.session);
    }
    setChatFocusTick(n => n + 1);
  });
  const focusSeat = (key: string) => {
    setSelKey(key);
    const target = seats.find(seat => seat.key === key);
    if (target) markSeatSeen(target.session);
    markSeatSeen(key);
    // #14621: picking a seat in Mixed brings its review back to the front.
    if (mixed) setFront("overview");
    showSession();
  };
  const applySeatIntent = useLatest(() => {
    if (!s.data.seats) return;
    const pending = peekWorkspaceSeat(project);
    if (!pending) return;
    const requestedFace = workspaceSeatFace(project);
    const isOrchTarget = pending === "__orchestrator__" || pending === "orchestrator";
    const matched = matchSeatKey(seats, pending);
    if (matched) {
      takeWorkspaceSeat(project);
      if (isOrchTarget || seats.find(seat => seat.key === matched)?.isOrchestrator) {
        markSeatSeen(matched);
        focusOrchestratorChat();
        if (requestedFace === "terminal") s.setFace("terminal");
      } else focusSeat(matched);
      return;
    }
    if (isOrchTarget) {
      if (requestedFace === "terminal") return;
      takeWorkspaceSeat(project);
      markSeatSeen("__orchestrator__");
      focusOrchestratorChat();
    }
  });
  useEffect(() => {
    applySeatIntent();
    return watchWorkspaceSeat(project, applySeatIntent);
  }, [project, seats, s.data.seats, applySeatIntent]);
  // #14505: maximized, the browser is the Workspace: the side columns and the seat strip fold away.
  const hasDocs = bench.docs.tabs.length > 0;
  const reviewShown = !!s.reviewTarget && (front === "review" || (front === "document" && !hasDocs));
  const docsShown = hasDocs && !reviewShown && (front !== "overview" || (dev && !mixed));
  const active = reviewShown ? s.reviewTarget : docsShown ? bench.docs.active : null;
  const openedPath = active?.scope === leftScope ? active.path ?? null : null;
  const browserShown = !dev && !docsShown && !reviewShown && layout === "focus" && tab === "browser";
  const browserFull = browserShown && browserMax;
  const askSeats = useMemo(() => seatInfos.filter(s => s.presence !== "offline").map(s => ({ seat: s.seat })), [seatInfos]);

  return { ...s, setFront, revealCenter, showSession, browserLoading, setBrowserLoading, selectView, focusSeat, focusOrchestratorChat, scmView, setScmView, pickBranch,
    explorerKey, scope, seatInfos, pickScope, bench, showSearch, setShownScope, openedPath,
    openFile, openChange, openChangeAt, openConflict, openCommit, openCommitAt, openRemoteFile, browserFull, browserShown, docsShown, reviewShown, askSeats };
}

function useWorkspaceEvents(s: ReturnType<typeof useWorkspaceDocuments>) {
  const { project, setTab, setBrowserMax, setFront, dev, pickLayout, pickTab, bench } = s;
  const { openBrowser } = bench;
  // #14513: every project starts on Terminal until its remembered tab settles, and the choice
  // never crosses projects — a Browser tab only when the browser really has a page.
  useEffect(() => {
    setTab("terminal");
    setBrowserMax(false);
    let alive = true;
    const stored = readStoredTab(project);
    if (stored && stored !== "terminal") {
      const apply = (hasPage: boolean) => {
        if (alive) setTab(cur => (cur === "terminal" ? restoredTab(stored, hasPage) : cur));
      };
      if (stored !== "browser") apply(true);
      else invoke<BrowserState>("browser_state", { project }).then(known => apply(browserHasPage(known))).catch(() => apply(false));
    }
    return () => { alive = false; };
  }, [project]);
  // An agent that opens a page brings the Browser tab forward, so you can watch it drive.
  // #14619: Developer only marks the Browser document, so arriving activity never takes the editor.
  const devNow = useRef(dev);
  devNow.current = dev;
  useEffect(() => {
    const off = listen<{ project: string }>(BROWSER_REVEAL_EVENT, e => {
      if (e.payload.project !== project) return;
      if (devNow.current) { openBrowser(false); return; }
      setFront("overview");
      pickLayout("focus");
      pickTab("browser");
    });
    return () => { void off.then(stop => stop()).catch(() => {}); };
  }, [project, pickLayout, pickTab, openBrowser]);
}

function useWorkspaceModel(props: ScreenProps) {
  const s = useWorkspaceDocuments(useWorkspaceSeats(props));
  useWorkspaceEvents(s);
  const { project, messageRef, focusOrchestratorChat, seats, setSelKey, data, selected } = s;
  const message = () => {
    s.showSession();
    requestAnimationFrame(() => messageRef.current?.focus());
  };

  const [reviewDraft, setReviewDraft] = useState<ReviewDraft | null>(null);
  // Ask about a selection, a hunk or a commit: added to the one project chat's draft, never sent.
  const addToChat = useCallback((text: string) => { setReviewDraft({ project, text }); focusOrchestratorChat(true); }, [project, focusOrchestratorChat]);
  useEffect(() => watchSelectionDraft(project, addToChat), [project, addToChat]);
  const [seatDraft, setSeatDraft] = useState<{ seat: string; text: string; nonce: number } | null>(null);
  const messageSeat = (agent: string, text?: string) => {
    const seat = seats.find(s => s.agent === agent);
    if (!seat) return;
    setSelKey(seat.key);
    if (text) setSeatDraft({ seat: agent, text, nonce: Date.now() });
    message();
  };
  const reviewMessage = (review: ReviewMessage) => {
    if (isWorktreeScope(review.scope)) {
      if (!seats.some(s => s.isOrchestrator)) return;
      addToChat(`About ${review.name}'s worktree (${review.files} files): `);
    } else messageSeat(review.scope);
  };
  useEffect(() => {
    if (!data.seats) return;
    const pending = peekReviewMessage(project);
    if (!pending) return;
    const recipient = isWorktreeScope(pending.scope) ? seats.some(s => s.isOrchestrator) : seats.some(s => s.agent === pending.scope);
    if (!recipient) return;
    takeReviewMessage(project);
    reviewMessage(pending);
  });

  // #14351: what each seat needs from you, for the "needs you: approve edit a.ts" line on its tab and tile.
  const needs = useMemo(() => {
    const out: Record<string, string> = {};
    for (const s of seats) {
      const hold = data.holds.find(h => h.session === s.session);
      if (hold) { out[s.key] = `approve edit ${hold.file.split("/").pop()}`; continue; }
      const proposal = data.proposals.find(p => p.status === "pending" && p.session === s.session);
      if (proposal) { out[s.key] = `approve ${proposal.scope}`; continue; }
      const ask = data.pendingAsks.find(m => m.from === s.session);
      if (ask) out[s.key] = "answer question";
    }
    return out;
  }, [seats, data.holds, data.proposals, data.pendingAsks]);

  const messageDraft = seatDraft && selected?.agent === seatDraft.seat ? seatDraft : undefined;
  const selectedHolds = selected ? data.holds.filter(h => h.session === selected.session) : [];
  return { ...s, reviewDraft, addToChat, messageSeat, reviewMessage, message, needs, messageDraft, selectedHolds };
}

type WorkspaceModel = ReturnType<typeof useWorkspaceModel>;

/** #14621: Mixed mode's centre. Its own component so the review hook runs only in Mixed. */
function MixedCenter(s: WorkspaceModel & { selected: NonNullable<WorkspaceModel["selected"]> }) {
  const state = useMixedReviews(s.client, s.project, s.seats);
  return <MixedReview client={s.client} project={s.project} seats={s.seats} selected={s.selected} cards={s.data.cards}
    onFocus={seat => s.focusSeat(seat.key)} state={state} />;
}

function WorkspaceBody(s: WorkspaceModel) {
  const { data, selected, project, layout, client, selectedHolds, messageRef, messageDraft, seats, focusSeat, needs, dev } = s;
  if (data.error && data.seats === null) return <div role="alert" className="m-5 text-v2-base text-[var(--v2-muted)]">Can't reach the hub. {data.error}</div>;
  if (data.seats === null) return <div className="m-5 text-v2-base text-[var(--v2-muted)]">Reading seats</div>;
  if (!selected) return <EmptyCrew />;
  if (dev || layout === "focus") {
    return <SeatActivity client={client} project={project} seat={selected} holds={selectedHolds} onDecided={data.refresh}
      messageRef={messageRef} draft={messageDraft} />;
  }
  return <SeatGrid project={project} seats={visibleSeats(layout, tileSeats(seats), selected)} layout={layout}
    selectedKey={selected.key} onFocus={focusSeat} needs={needs} />;
}

function WorkspaceCenter(s: WorkspaceModel) {
  const [omnibox, setOmnibox] = useState(false);
  useEffect(() => setOmnibox(false), [s.project]);
  const pane = useActivePane();
  const { client, data, browserFull, dev, previews, project, seats, selected, focusSeat, layout, pickLayout, crew, mayDo,
    needs, orchestratorLive, wake, onNavigate, bench, docsShown, reviewShown, reviews, reviewTarget, tab, selectView, diff,
    message, browserLoading, seatInfos, askSeats, addToChat, messageSeat, mixed } = s;
  const onDocument = (id: string) => { bench.docs.activate(id); s.revealCenter("document"); };
  return (
    <div {...pane} data-ws-column className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg bg-[var(--v2-panel)]">
      {data.error && data.seats !== null && <div role="alert" className="m-5 text-v2-base text-[var(--v2-muted)]">Can't reach the hub. {data.error}</div>}
      {!browserFull && <SeatStrip compact={dev} previews={previews} project={project} seats={seats} selectedKey={selected?.key} onSelect={focusSeat} layout={layout} onLayout={pickLayout}
        crew={crew} cards={data.cards} mayDo={mayDo} needs={needs} proposals={data.proposals} pendingAsks={data.pendingAsks} seenAt={s.seenAt} />}
      {orchestratorLive === false && wake && !browserFull && (
        <div className="m-5 flex items-center gap-2">
          <StartOrchestrator project={project} wake={wake} onNavigate={onNavigate} />
          {!s.orchestrator && <OfflineSessions key={project} project={project} />}
        </div>
      )}
      {!browserFull && <CenterTabs bench={bench} docsShown={docsShown} onDocument={onDocument} onSearch={() => setOmnibox(true)}
        onReview={mixed ? () => s.setFront("overview") : undefined}
        reviewShown={reviewShown} reviews={reviewTarget && <ReviewTabs tabs={reviews.tabs} activeId={reviewShown ? reviews.activeId : null}
          onActivate={id => { reviews.activate(id); s.revealCenter("review"); }} onPin={reviews.pin} onClose={reviews.close}
          onCloseOthers={reviews.closeOthers} onCloseAll={reviews.closeAll} />}
        seatBar={!dev && selected && !selected.agentInfo ? { project, seat: selected, card: cardOf(data.cards, selected), crew,
          tab, onTab: selectView, changed: diff.diff?.files.length ?? 0,
          onNavigate, onMessage: message, browserLoading: tab === "browser" && browserLoading } : undefined} />}
      {omnibox && <Omnibox key={project} project={project} bench={bench} seats={seats} data={data}
        onDocument={onDocument} onSeat={focusSeat} onClose={() => setOmnibox(false)} />}
      {!browserFull && <CrewNotice crew={crew} />}
      {/* #14619: the document slot never unmounts across modes, so open buffers, undo and scroll survive. */}
      {/* Keep the settling fade off the transcript's ancestors in WebKit (#14733). */}
      <div data-slot="documents" data-settling={s.settling || undefined} inert={!docsShown} className={docsShown ? "v2-layout-settle flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
        <DocumentArea bench={bench} client={client} project={project} onNavigate={onNavigate} seats={seatInfos} askSeats={askSeats}
          onAddToChat={addToChat} onOpenCommit={(sha, scope) => s.openCommitAt(scope, sha)} onSendToSeat={(seat, text) => messageSeat(seat, text)} onMessageSeat={seat => messageSeat(seat)}
          visible={docsShown} previews={previews} />
      </div>
      {reviewShown && reviewTarget && <ReviewContent key={JSON.stringify(reviewTarget)} target={reviewTarget}
        client={client} project={project} seats={seatInfos} onNavigate={onNavigate}
        onAddToChat={text => { reviews.pinActive(); addToChat(text); }}
        onOpenFile={(path, scope) => { reviews.pinActive(); bench.openFile(path, scope); }}
        onOpenCommit={(sha, scope, path) => s.openCommitAt(scope, sha, path)} />}
      {s.browserShown && <BrowserTab client={client} project={project} previews={previews} maximized={s.browserMax}
        onLoadingChange={s.setBrowserLoading} onMaximize={s.setBrowserMax} />}
      {mixed && !docsShown && !reviewShown && <div data-slot="review" className="flex min-h-0 min-w-0 flex-1 flex-col">
        {selected ? <MixedCenter {...s} selected={selected} /> : data.seats === null ? <div className="m-5 text-v2-base text-[var(--v2-muted)]">Reading seats</div> : <EmptyCrew />}
      </div>}
      {!mixed && !docsShown && !reviewShown && !s.browserShown &&
        <ChangesOverview project={project} seat={s.reviewSeat} diff={diff} onAddToChat={addToChat} />}
    </div>
  );
}

export function WorkspaceScreen(props: ScreenProps) {
  const s = useWorkspaceModel(props);
  const { RightPanel: SessionChat } = usePanes();
  const { project, onNavigate, workspaceRef, dev, orchestrator, browserFull, filesCol, scope, reviewMessage, seats,
    seatInfos, pickScope, openFile, openChange, openCommit, openRemoteFile, setShownScope, openedPath, openConflict, scmView, setScmView,
    explorerKey, client, selected, messageRef, messageDraft, bench, chatCol, reviewDraft, pickBranch, wake } = s;
  return (
    // #14250: the area under the project header is a chrome ground; every pane is its own panel with a 6px gap.
    <ChatLinks project={project} navigate={onNavigate}>
    <SeatPaneHosts key={project} project={project} seats={seats} client={client}
      selectedKey={selected?.key} messageRef={messageRef} draft={messageDraft} session={{
      face: s.face, onFace: s.setFace,
      chat: <SessionChat chatVisible={s.face === "chat" && chatCol.shown && !browserFull} reviewDraft={reviewDraft} project={project} seat={orchestrator} orchestrator={orchestrator}
        onPickBranch={pickBranch} onNavigate={onNavigate} wake={wake} onClose={() => s.setFace("terminal")} />,
    }}>
    <div ref={workspaceRef} data-workspace data-layout={dev ? "developer" : "orchestrator"}
      className="relative flex min-h-0 min-w-0 flex-1 gap-[6px] bg-transparent p-[6px]">
      {!browserFull && <FilesColumn frame={filesCol.frame} project={project} scope={scope}
        onReviewMessage={reviewMessage} canAskOrchestrator={seats.some(s => s.isOrchestrator)}
        scopeName={scope ?? "project checkout"} seats={seatInfos} onPickScope={pickScope}
        onOpenRemoteFile={openRemoteFile}
        onOpenFile={openFile} onOpenChange={openChange} onOpenCommit={openCommit} onShownScope={setShownScope}
        selectedPath={openedPath} onOpenConflict={openConflict} onNavigate={onNavigate}
        view={scmView} onView={setScmView} explorerKey={explorerKey} reviewReader={client} landClient={client} aiClient={client} />}
      <div data-region="center" className="flex min-h-0 min-w-0 flex-1 flex-col gap-[6px]">
        <WorkspaceCenter {...s} />
        {/* #14080: keyed by project so one project never shows another project's shell; shells outlive the panel. */}
        {dev && <BottomPanel project={project} terminal={<Terminals key={project} project={project} />}
          onShowAgent={s.showSession}
          output={<Output />} problems={<Problems project={project} seat={scope} onOpen={(path, line, column) => bench.openFile(path, scope, line, column)} />} />}
      </div>
      {!browserFull && <SessionColumn frame={chatCol.frame} working={(dev || s.layout === "focus") && selected?.presence === "working"}>
        <WorkspaceBody {...s} />
      </SessionColumn>}
    </div>
    </SeatPaneHosts>
    </ChatLinks>
  );
}

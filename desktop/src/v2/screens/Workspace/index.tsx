import { LiveRing, liveLabel, ringItems } from "../../../features/live/LiveRing";
import { flushSync } from "react-dom";
import { LiveChatContext } from "../../../features/live/LiveChatSign";
import { chatItem } from "../../../features/live/model";
import { fitLiveWidth } from "../../../features/live/useLiveWidth";
import { writeSideArea } from "../../../features/live/sideArea";
import { useLiveWorkspace } from "../../../features/live/useLiveWorkspace";
import { LivePanel, SideSwitch } from "../../../features/live/LivePanel";
import { liveDraft, sendLiveMessage } from "../../../features/live/actions";
import { settleOnCancel } from "./settleOnCancel";
import { DutyWorkspace } from "./DutyWorkspace";
import { WorkspaceProvider } from "./liveProvider";
import { openCardSheet } from "../../shell/cardIntent";
import { listen } from "@tauri-apps/api/event";
import { openSettingsAt } from "../../shell/settingsIntent";
import type { DesignCapture } from "./browserDesign";
import { designCaptureText } from "./browserDesign";
import { makeChip } from "../../../features/chat/attachments";
import { useBrowserPresentation } from "./browserPresentation";
import { watchSelectionDraft } from "./selectionDraft";
import { Omnibox } from "./Omnibox";
import { peekReviewMessage, takeReviewMessage, type ReviewMessage } from "../../ui/ScmSidebar/reviewScope";
import { isWorktreeScope } from "../Code/scopeGitApi";
import type { ReviewDraft } from "./reviewDraft";
import { MapQuestionBar } from "./MapQuestionBar";
import { currentGraphBack } from "../../shell/graphBack";
import type { GraphOrigin } from "../../../features/code/graph/graphOrigin";
import { useActivePane } from "../../ui/useActivePane";
// One host per seat survives layout changes and document switches within a project.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePreviewDock } from "./usePreviewDock";
import { useLocalServers, usePreviewDiscovery } from "./usePreviewDiscovery";
import type { ScreenProps } from "../../routes";
import { usePreviews } from "./usePreviews";
import { CHECKOUT_SEAT, previewKey, previewStore } from "./previewStore";
import { PreviewChip } from "./PreviewChip";
import { FoldedPreview } from "./FoldedPreview";
import { BrowserTab } from "./BrowserTab";
import { ChatLinks } from "../../chat/LinkContext";
import { ChangesOverview, PreviewColumn, SessionColumn } from "./ChatColumn";
import { ReviewTabs } from "./ReviewTabs";
import { useChatColumn, useFilesColumn, useReviewTabs, useReviewTabsEnabled, useSessionFace, type ReviewTarget } from "./chatColumnState";
import { FilesColumn } from "./FilesColumn";
import { useContainerWidth, useWorkspaceColumns } from "./layoutState";
import { usePanelSlot } from "../../shell/panelSlots";
import { layoutOf, useShellMode } from "../../shell/shellMode";
import { BottomPanel } from "../../ui/BottomPanel";
import { MINIMA } from "../../ui/layoutAllocator";
import { Output } from "../../ui/BottomPanel/Output";
import { Problems } from "../../ui/BottomPanel/Problems";
import { Terminals } from "../../ui/BottomPanel/Terminals";
import { readScmView, revealBranches, requestNewFile, writeScmView, type ScmView } from "../../ui/ScmSidebar/sectionState";
import { revealFolder } from "../Code/revealFolder";
import { useCodeCommands } from "../Code/useCodeCommands";
import { usePanes } from "./panes";
import { useSeats } from "../Code/useSeats";
import { useDirectAgents } from "../../ui/ScmSidebar/useDirectAgents";
import { CenterTabs } from "./CenterTabs";
import { CrewNotice, SeatBar } from "./SeatBar";
import { DocumentArea } from "./DocumentArea";
import { SeatPaneHosts } from "./SeatPane";
import { SeatActivity } from "./SeatActivity";
import { SeatGrid } from "./SeatGrid";
import { BrowserButton, SeatStrip } from "./SeatStrip";
import { liveSeats, matchSeatKey, tileSeats, visibleSeats, type Layout, type SeatView } from "./seatModel";
import { markSeatSeen, onAttentionSeenChange, seatSeenAt } from "../../../shared/attention";
import { peekWorkspaceSeat, takeWorkspaceSeat, watchWorkspaceSeat, workspaceSeatFace } from "../../shell/seatIntent";
import { useCrew } from "./useCrew";
import { useSeatDiff } from "./useSeatDiff";
import { readStoredTab, storeTab } from "./tabState";
import { cardOf, useMayDo, useWorkspaceData } from "./useWorkspaceData";
import { OfflineSessions, ReviewContent } from "./RightPanel";
import { StartOrchestrator } from "./StartOrchestrator";
import type { WorkTab } from "./WorkArea";
import { MixedReview } from "./MixedReview";
import { useMixedReviews } from "./reviewState";
import { useWorkbench } from "./workbench";
import { checkpoint, LAYOUT_KEY } from "../../shell/hangRecovery";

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
  const setSelKey = useCallback((key: string, retainReview: string | null = null) => {
    setReviewKey(retainReview);
    setSelKeyState(key);
    try { localStorage.setItem(seatKey(project), key); } catch { /* storage blocked: the choice lasts the session */ }
  }, [project]);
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
  const browserPresentation = useBrowserPresentation(project);
  const browserMax = browserPresentation.state === "wide";
  const setBrowserMax = useLatest((wide: boolean) => {
    if (wide || browserPresentation.state !== "closed") browserPresentation.change(wide ? "wide" : "side");
  });
  const messageRef = useRef<HTMLInputElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const mayDo = useMayDo(project);
  const crew = useCrew(project, data.refresh);

  const previews = usePreviews(project);
  const seats = useMemo(() => data.seats ?? [], [data.seats]);
  useEffect(() => {
    if (data.seats === null) return;
    for (const p of previewStore.read(project)) {
      if (p.seat !== CHECKOUT_SEAT && !seats.some(s => s.agent === p.seat && s.presence !== "offline")) previewStore.end(project, p.seat);
    }
  }, [project, seats, data.seats]);
  const selected = pickSeat(seats, selKey);
  const tiles = dev || layout === "focus" ? null : visibleSeats(layout, tileSeats(seats), selected);
  const tab = selected?.isOrchestrator && storedTab === "changes" ? "terminal" : storedTab;
  const orchestrator = seats.find(seat => seat.isOrchestrator);
  // Review tabs carry their own scope. The Changes overview follows the seat.
  const reviewSeat = seats.find(seat => seat.key === reviewKey) ?? selected;
  const pickLayout = useCallback((l: Layout) => {
    setLayout(l);
    checkpoint(project, "workspace", l);
    try { localStorage.setItem(LAYOUT_KEY, l); } catch { /* storage blocked: the layout lasts the session */ }
  }, [project]);

  return { client, project, onNavigate, wake, orchestratorLive, dev, mixed, settling, data, setSelKey, seenAt, layout, tab, setTab,
    pickTab, browserPresentation, browserMax, setBrowserMax, messageRef, workspaceRef, face, setFace, orchestrator, mayDo,
    crew, previews, seats, selected, tiles, reviewSeat, reviewTarget, reviews, tabsEnabled, pickLayout };
}

function useWorkspaceDocuments(s: ReturnType<typeof useWorkspaceSeats>) {
  const { client, project, dev, mixed, selected, seats, setSelKey, pickLayout, pickTab, layout, browserMax, tab } = s;
  // The active center view is independent of the documents kept open in the workbench.
  const [front, setFront] = useState<"document" | "review" | "overview">("review");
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
  // #18107: agents the orchestrator runs outside Trantor surface under Branches and seats.
  const directAgents = useDirectAgents(project);
  // A row click in the sidebar's Branches and seats section: that seat in the strip, the main checkout row the orchestrator.
  const pickScope = useCallback((seat: string | null) => {
    if (dev) { setDevScope(seat); return; }
    const view = seat === null ? seats.find(s => s.isOrchestrator) : seats.find(s => s.agent === seat);
    if (view) setSelKey(view.key);
  }, [dev, seats, setSelKey]);
  const peek = s.browserPresentation.state === "side";
  const setPeek = useLatest((open: boolean) => s.browserPresentation.change(open ? "side" : "closed"));
  const suspendedBrowser = useRef<string | null>(null);
  const foldedDrawer = useRef<string | null>(null);
  const revealCenter = useLatest((view: "document" | "review") => {
    setFront(view);
    live.toBack();
    if (s.browserPresentation.state !== "closed") suspendedBrowser.current = project;
    setPeek(false);
    if (!dev) pickTab("terminal");
    if (filesCol.frame.placement === "drawer") filesCol.show(false);
    if (chatCol.frame.placement === "drawer") {
      if (sessionCenter) foldedDrawer.current = project;
      chatCol.show(false);
    }
  });
  const onOpened = useCallback(() => revealCenter("document"), [revealCenter]);
  const onRevealFolder = useLatest((path: string, seat: string | null) => {
    revealFolder(project, seat, path);
    setExplorerKey(n => n + 1);
    setScmView("files");
    showFiles(true);
  });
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
  const hasDocs = bench.docs.tabs.length > 0;
  const sessionCenter = !dev && !hasDocs && !s.reviewTarget;
  const session = useChatColumn();
  useEffect(() => {
    if (suspendedBrowser.current !== project) suspendedBrowser.current = null;
    if (sessionCenter && suspendedBrowser.current === project) {
      suspendedBrowser.current = null;
      s.browserPresentation.open();
    }
  }, [project, sessionCenter, s.browserPresentation.open]);
  const revealPreview = useLatest(() => {
    s.browserPresentation.open();
    if (narrow) chatCol.show(true);
  });
  const preview = usePreviewDock(project, s.previews, revealPreview);
  usePreviewDiscovery(project, seats, sessionCenter || peek || browserMax);
  useLocalServers(project, dev || sessionCenter || peek || browserMax);
  // #14618: one allocator sizes both columns per project and layout; narrow windows turn them into drawers.
  const { files: filesCol, chat: chatCol, narrow } = useWorkspaceColumns(project, s.workspaceRef, useFilesColumn(),
    sessionCenter ? preview : session, sessionCenter ? "preview" : "chat");
  // In a narrow window the open drawer belongs to the session while the file is up.
  const showRight = useLatest(chatCol.show);
  useEffect(() => {
    if (!preview.present) {
      foldedDrawer.current = null;
      s.browserPresentation.change("closed");
      if (narrow && sessionCenter) showRight(false);
    } else if (sessionCenter && foldedDrawer.current === project) {
      foldedDrawer.current = null;
      if (narrow) showRight(true);
    }
  }, [project, preview.present, narrow, sessionCenter, showRight, s.browserPresentation.change]);
  // #14512: the top-bar cluster drives these columns; the old chevron and X controls are gone.
  usePanelSlot("left", { open: filesCol.shown, toggle: () => filesCol.show(!filesCol.shown) });
  const showFiles = useLatest(filesCol.show);
  const showSession = useLatest(() => {
    s.setBrowserMax(false);
    if (!dev) {
      pickLayout("focus");
      pickTab("terminal");
      if (front === "overview") setFront(s.reviewTarget ? "review" : "document");
    }
    if (!sessionCenter) chatCol.show(true);
    else if (chatCol.frame.placement === "drawer") chatCol.show(false);
  });
  const selectView = (view: WorkTab) => {
    if (view === "terminal") showSession();
    else { setFront("overview"); pickLayout("focus"); pickTab(view); }
  };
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
      setSelKey(s.orchestrator.key, retainReview ? s.reviewSeat?.key ?? null : null);
      markSeatSeen(s.orchestrator.session);
    }
    setChatFocusTick(n => n + 1);
  });
  // A question asked on the map brings its chat to the front, once; an answer nobody sees looks like nothing happened.
  const orchestratorKey = s.orchestrator?.key;
  useEffect(() => {
    const asked = currentGraphBack();
    if (!orchestratorKey || asked?.project !== project || !("question" in asked) || followed.has(asked)) return;
    followed.add(asked);
    focusOrchestratorChat();
  }, [project, orchestratorKey, focusOrchestratorChat]);
  const focusSeat = (key: string) => {
    setSelKey(key);
    const target = seats.find(seat => seat.key === key);
    if (target) markSeatSeen(target.session);
    markSeatSeen(key);
    showSession();
    if (target) preview.follow(target.agent);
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
  const reviewFront = !!s.reviewTarget && (front === "review" || (front === "document" && !hasDocs));
  const docsFront = hasDocs && !reviewFront && (front !== "overview" || (dev && !mixed));
  // Live has its own column beside the session. Where the centre is taken it stands in the centre, once somebody presses for it.
  const centerTaken = docsFront || reviewFront || dev || mixed;
  const live = useLiveWorkspace(client, project, centerTaken);
  const liveShown = live.supported && live.area.open && live.area.view === "live" && (!centerTaken || live.front);
  const liveCenter = liveShown && centerTaken;
  const reviewShown = reviewFront && !liveCenter, docsShown = docsFront && !liveCenter;
  // Nothing may lie over what was pressed for, and a browser put aside for the document stays aside.
  const uncoverLive = useLatest(() => {
    suspendedBrowser.current = null;
    if (filesCol.frame.placement === "drawer") filesCol.show(false);
    if (chatCol.frame.placement === "drawer") chatCol.show(false);
  });
  useEffect(() => { if (live.presses) uncoverLive(); }, [live.presses, uncoverLive]);
  const active = reviewShown ? s.reviewTarget : docsShown ? bench.docs.active : null;
  const openedPath = active?.scope === leftScope ? active.path ?? null : null;
  const browserFull = s.browserPresentation.state === "wide";
  const [browserFocus, setBrowserFocus] = useState(0);
  const browserShown = s.browserPresentation.state !== "closed";
  useEffect(() => {
    if (narrow && sessionCenter && s.browserPresentation.state === "side" && !chatCol.shown) {
      s.browserPresentation.change("closed");
      preview.setOpen(false);
    }
  }, [narrow, sessionCenter, chatCol.shown, s.browserPresentation.state, s.browserPresentation.change, preview.setOpen]);
  const openBrowser = useLatest(() => {
    preview.setOpen(true);
    if (!browserShown) s.browserPresentation.open();
    if (narrow) chatCol.show(true);
    setBrowserFocus(n => n + 1);
  });
  const closeBrowser = useLatest(() => {
    writeSideArea(project, { open: false });
    suspendedBrowser.current = null;
    preview.setOpen(false);
    s.browserPresentation.change("closed");
    if (narrow && sessionCenter) chatCol.show(false);
  });
  const toggleBrowser = () => browserShown ? closeBrowser() : openBrowser();
  usePanelSlot("right", sessionCenter || browserShown || preview.present
    ? { open: browserShown, toggle: toggleBrowser }
    : { open: chatCol.shown, toggle: () => chatCol.show(!chatCol.shown) });
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "l") {
        event.preventDefault(); openBrowser();
      }
    };
    const off = listen<{ project: string }>("browser://focus-address", event => {
      if (event.payload.project === project) openBrowser();
    });
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("keydown", key); off.then(stop => stop()).catch(() => {}); };
  }, [openBrowser, project]);
  const changesShown = !mixed && !liveCenter && !docsShown && !reviewShown && !browserFull && (dev || (layout === "focus" && tab === "changes"));
  const diff = useSeatDiff(project, s.reviewSeat, !mixed && !reviewShown);
  const askSeats = useMemo(() => seatInfos.filter(s => s.presence !== "offline").map(s => ({ seat: s.seat })), [seatInfos]);

  return { ...s, live, liveShown, liveCenter, diff, filesCol, chatCol, sessionCenter, changesShown, setFront, revealCenter, showSession, preview, peek, setPeek, selectView, focusSeat, focusOrchestratorChat, scmView, setScmView, pickBranch,
    explorerKey, scope, seatInfos, directAgents, pickScope, bench, showSearch, setShownScope, openedPath,
    openFile, openChange, openChangeAt, openConflict, openCommit, openCommitAt, openRemoteFile, browserFull, browserShown, browserFocus, closeBrowser, toggleBrowser, docsShown, reviewShown, askSeats };
}

function useWorkspaceEvents(s: ReturnType<typeof useWorkspaceDocuments>) {
  const { project, setTab } = s;
  useEffect(() => {
    setTab(readStoredTab(project) === "changes" ? "changes" : "terminal");
  }, [project, setTab]);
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
  const [designResult, setDesignResult] = useState<{ project: string; id: number; title: string } | null>(null);
  const revealDesignChat = () => {
    s.setFace("chat");
    if (s.orchestrator) setSelKey(s.orchestrator.key);
  };
  const designDraft = (capture: DesignCapture, note: string) => {
    setReviewDraft({ project, text: designCaptureText(capture, note), chips: [makeChip(`design-${Date.now()}`, capture.path, null)] });
    revealDesignChat();
  };
  const designCardCreated = (id: number, title: string) => {
    setDesignResult({ project, id, title });
    revealDesignChat();
  };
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
  return { ...s, setReviewDraft, reviewDraft, designDraft, designCardCreated, designResult, addToChat, messageSeat, reviewMessage, message, needs, messageDraft, selectedHolds };
}

type WorkspaceModel = ReturnType<typeof useWorkspaceModel>;

/** #14621: Mixed mode's centre. Its own component so the review hook runs only in Mixed. */
function MixedCenter(s: WorkspaceModel & { selected: NonNullable<WorkspaceModel["selected"]> }) {
  const state = useMixedReviews(s.client, s.project, s.seats);
  return <MixedReview client={s.client} project={s.project} seats={s.seats} selected={s.selected} cards={s.data.cards}
    onFocus={seat => s.focusSeat(seat.key)} state={state} />;
}

function WorkspaceBody(s: WorkspaceModel) {
  const { data, selected, project, layout, client, selectedHolds, messageRef, messageDraft, tiles, focusSeat, needs } = s;
  if (data.error && data.seats === null) return <div role="alert" className="m-5 text-v2-base text-[var(--v2-muted)]">Can't reach the hub. {data.error}</div>;
  if (data.seats === null) return <div className="m-5 text-v2-base text-[var(--v2-muted)]">Reading seats</div>;
  if (!selected) return <EmptyCrew />;
  if (!tiles) {
    return <SeatActivity client={client} project={project} seat={selected} holds={selectedHolds} onDecided={data.refresh}
      messageRef={messageRef} draft={messageDraft} />;
  }
  return <SeatGrid project={project} seats={tiles} layout={layout}
    selectedKey={selected.key} onFocus={focusSeat} needs={needs} />;
}

function SessionNavigation(s: WorkspaceModel) {
  const { data, dev, previews, project, seats, selected, focusSeat, layout, pickLayout, crew, mayDo, needs,
    orchestratorLive, wake, onNavigate, tab, selectView, diff, message } = s;
  const compact = dev || !s.sessionCenter || s.browserFull;
  return (
    <>
      <MapQuestionBar project={project} live={orchestratorLive !== false} visible={!s.docsShown} onNavigate={onNavigate} />
      <SeatStrip compact={compact} previews={previews} project={project} seats={seats} selectedKey={selected?.key} onSelect={focusSeat} layout={layout} onLayout={pickLayout}
        onBrowser={s.toggleBrowser} browserOpen={s.browserShown}
        liveButton={s.live.supported ? <button className="live-button" aria-label={ringItems(s.live.items).length ? `Live: ${liveLabel(ringItems(s.live.items))}` : "Live"} aria-pressed={s.liveShown} onClick={() => { if (s.liveShown) s.live.close(); else s.live.open(); }}><LiveRing items={s.live.items} size={22} pulseScope={`chat:${project}`} /> Live</button> : undefined} crew={crew} cards={data.cards} mayDo={mayDo} needs={needs} proposals={data.proposals} pendingAsks={data.pendingAsks} seenAt={s.seenAt} />
      {data.error && data.seats !== null && <div role="alert" className="m-5 text-v2-base text-[var(--v2-muted)]">Can't reach the hub. {data.error}</div>}
      {orchestratorLive === false && wake && (
        <div className={compact ? "mx-3 my-2 flex shrink-0 items-center gap-2" : "m-5 flex shrink-0 items-center gap-2"}>
          <StartOrchestrator project={project} wake={wake} onNavigate={onNavigate} compact={compact} />
          {!s.orchestrator && <OfflineSessions key={project} project={project} />}
        </div>
      )}
      <CrewNotice crew={crew} />
      {s.preview.offers.length > 0 && <div role="group" aria-label="Local servers" className="flex flex-wrap items-center gap-1 border-b border-[var(--v2-edge)] px-2 py-1">
        {s.preview.offers.map(p => <PreviewChip key={previewKey(p)} project={project} preview={p} />)}
      </div>}
      {s.designResult?.project === project && <div role="status" className="border-b border-[var(--v2-edge)] p-3 text-v2-body">
        <button type="button" className="v2-hover border-0 bg-transparent text-[var(--v2-accent-text)]" onClick={() => { if (s.designResult) openCardSheet(project, s.designResult.id); }}>Card #{s.designResult.id} filed</button> · {s.designResult.title}. Screenshot and element attached.
      </div>}
      {!dev && selected && !selected.agentInfo && <SeatBar project={project} seat={selected} card={cardOf(data.cards, selected)}
        crew={crew} tab={tab} onTab={selectView} changed={diff.diff?.files.length ?? 0}
        onNavigate={onNavigate} onMessage={message} />}
    </>
  );
}

function WorkspaceRight(s: WorkspaceModel) {
  const frame = s.chatCol.frame;
  if (!s.sessionCenter) return (
    <>
    <SessionColumn frame={frame} working={!s.tiles && s.selected?.presence === "working"}>
      <SessionNavigation {...s} />
      <WorkspaceBody {...s} />
    </SessionColumn>
    {s.preview.present && <FoldedPreview project={s.project} workspace={s.workspaceRef} peek={s.peek} setPeek={s.setPeek}>
      <LiveBrowser {...s} />
    </FoldedPreview>}
    </>
  );
  if (s.liveShown || !s.browserShown) return null;
  return <PreviewColumn frame={frame}><LiveBrowser {...s} /></PreviewColumn>;
}

function LiveBrowser(s: WorkspaceModel) {
  return <>{s.live.supported && <div className="live-panel" style={{ flex: "none" }}><SideSwitch view="browser" placement={s.browserFull ? "wide" : "side"} onView={() => { s.preview.setOpen(false); s.live.open(); }} onPlacement={p => s.setBrowserMax(p === "wide")} onClose={s.closeBrowser} /></div>}<BrowserTab key={s.project} sharedPlacement={s.live.supported} sidePreview client={s.client} project={s.project} previews={s.preview.running}
    focusAddress={s.browserFocus} onDesignMode={() => s.setBrowserMax(true)} onDesignDraft={s.designDraft} onCardCreated={s.designCardCreated} onSites={() => { openSettingsAt("sites"); s.onNavigate("settings"); }} dock={s.preview} owner={s.seats.find(seat => seat.agent === (s.preview.active?.seat ?? CHECKOUT_SEAT))} maximized={s.browserFull} onMaximize={s.setBrowserMax} onClose={s.closeBrowser} /></>;
}

function WorkspaceCenter(s: WorkspaceModel & { livePanel: ReactNode }) {
  const [omnibox, setOmnibox] = useState(false);
  useEffect(() => setOmnibox(false), [s.project]);
  const pane = useActivePane(s.sessionCenter && !s.tiles && s.selected?.presence === "working");
  const { client, data, browserFull, project, seats, selected, focusSeat, onNavigate, bench, docsShown,
    reviewShown, reviews, reviewTarget, diff, seatInfos, askSeats, addToChat, messageSeat, mixed } = s;
  const onDocument = (id: string) => { bench.docs.activate(id); s.revealCenter("document"); };
  return (
    <div {...pane} data-ws-column className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg bg-[var(--v2-panel)]">
      {!browserFull && s.sessionCenter && <SessionNavigation {...s} />}
      {!browserFull && !s.sessionCenter && s.chatCol.frame.placement === "rail" && <div className="flex justify-end border-b border-[var(--v2-edge)] px-2 py-1">
        <BrowserButton open={s.browserShown} onClick={s.toggleBrowser} />
      </div>}
      {!browserFull && <CenterTabs bench={bench} docsShown={docsShown} onDocument={onDocument} onSearch={() => setOmnibox(true)}
        onReview={mixed ? () => { s.live.toBack(); s.setFront("overview"); } : undefined}
        reviewShown={reviewShown} reviews={reviewTarget && <ReviewTabs tabs={reviews.tabs} activeId={reviewShown ? reviews.activeId : null}
          onActivate={id => { reviews.activate(id); s.revealCenter("review"); }} onPin={reviews.pin} onClose={reviews.close}
          onCloseOthers={reviews.closeOthers} onCloseAll={reviews.closeAll} />} />}
      {omnibox && <Omnibox key={project} project={project} bench={bench} seats={seats} data={data}
        onDocument={onDocument} onSeat={focusSeat} onClose={() => setOmnibox(false)} />}
      {/* #14619: the document slot never unmounts across modes, so open buffers, undo and scroll survive. */}
      {/* Keep the settling fade off the transcript's ancestors in WebKit (#14733). */}
      <div data-slot="documents" data-settling={s.settling || undefined} inert={!docsShown || browserFull} className={docsShown && !browserFull ? "v2-layout-settle flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
        <DocumentArea bench={bench} client={client} project={project} onNavigate={onNavigate} seats={seatInfos} askSeats={askSeats}
          onAddToChat={addToChat} onOpenCommit={(sha, scope) => s.openCommitAt(scope, sha)} onSendToSeat={(seat, text) => messageSeat(seat, text)} onMessageSeat={seat => messageSeat(seat)}
          visible={docsShown} />
      </div>
      {!browserFull && reviewShown && reviewTarget && <ReviewContent key={JSON.stringify(reviewTarget)} target={reviewTarget}
        client={client} project={project} seats={seatInfos} onNavigate={onNavigate}
        onAddToChat={text => { reviews.pinActive(); addToChat(text); }}
        onOpenFile={(path, scope) => { reviews.pinActive(); bench.openFile(path, scope); }}
        onOpenCommit={(sha, scope, path) => s.openCommitAt(scope, sha, path)} />}
      {browserFull && <LiveBrowser {...s} />}
      {s.livePanel}
      {!browserFull && mixed && !docsShown && !reviewShown && !s.liveCenter && <div data-slot="review" className="flex min-h-0 min-w-0 flex-1 flex-col">
        {selected ? <MixedCenter {...s} selected={selected} /> : data.seats === null ? <div className="m-5 text-v2-base text-[var(--v2-muted)]">Reading seats</div> : <EmptyCrew />}
      </div>}
      {s.sessionCenter && !s.browserFull && !s.changesShown && (
        <div data-slot="seat" className="flex min-h-0 min-w-0 flex-1 flex-col"><WorkspaceBody {...s} /></div>
      )}
      {s.changesShown &&
        <ChangesOverview project={project} seat={s.reviewSeat} diff={diff} onAddToChat={addToChat} />}
    </div>
  );
}

// Move the pane as a unit. Its live terminal and composer stay mounted in SeatPaneHosts.
function useSessionMotion({ workspaceRef, project, dev, sessionCenter, chatCol, browserFull }: WorkspaceModel) {
  const previous = useRef<{ project: string; center: boolean } | null>(null);
  useLayoutEffect(() => {
    const root = workspaceRef.current;
    const from = previous.current;
    previous.current = !dev && !browserFull && chatCol.frame.placement === "open" ? { project, center: sessionCenter } : null;
    if (!root || !previous.current || from?.project !== project || from.center === sessionCenter) return;
    if (root.closest('[data-motion="off"]') || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const center = root.querySelector<HTMLElement>('[data-region="center"]');
    const right = center?.nextElementSibling;
    if (!center || !(right instanceof HTMLElement) || !center.animate) return;
    const distance = right.offsetLeft - center.offsetLeft;
    const timing = { duration: 180, easing: "ease-out" };
    const pane = sessionCenter ? center : right;
    const other = sessionCenter ? right : center;
    const move = settleOnCancel(pane.animate([{ transform: `translateX(${sessionCenter ? distance : -distance}px)` }, { transform: "none" }], timing));
    const reveal = settleOnCancel(other.animate([{ transform: `translateX(${sessionCenter ? 24 : -24}px)`, opacity: 0 }, { transform: "none", opacity: 1 }], timing));
    return () => { move.cancel(); reveal.cancel(); };
  }, [workspaceRef, project, dev, sessionCenter, chatCol.frame.placement, browserFull]);
}

function useBrowserMotion(s: WorkspaceModel) {
  const previous = useRef<{ wide: boolean; left: number } | null>(null);
  useLayoutEffect(() => {
    const root = s.workspaceRef.current;
    const pane = root?.querySelector<HTMLElement>(s.browserFull ? "[data-browser-chat]" : s.sessionCenter ? '[data-region="center"]' : '[aria-label="Session column"]');
    if (!pane) return;
    const left = pane.getBoundingClientRect().left;
    const before = previous.current;
    previous.current = { wide: s.browserFull, left };
    if (!before || before.wide === s.browserFull || !pane.animate || document.documentElement.dataset.motion === "off" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const motion = settleOnCancel(pane.animate([{ transform: `translateX(${before.left - left}px)` }, { transform: "none" }], { duration: 180, easing: "ease-out" }));
    return () => motion.cancel();
  }, [s.browserFull, s.sessionCenter, s.workspaceRef]);
}

/** The questions whose chat was already brought to the front. */
const followed = new WeakSet<GraphOrigin>();

export function WorkspaceScreen(props: ScreenProps) {
  if (props.project === "trantor-duty") return <DutyWorkspace client={props.client} />;
  return <ProjectWorkspace {...props} />;
}

function ProjectWorkspace(props: ScreenProps) {
  const s = useWorkspaceModel(props);
  useSessionMotion(s);
  useBrowserMotion(s);
  const { RightPanel: SessionChat } = usePanes();
  const { project, onNavigate, workspaceRef, dev, orchestrator, browserFull, filesCol, scope, reviewMessage, seats,
    seatInfos, directAgents, pickScope, openFile, openChange, openCommit, openRemoteFile, setShownScope, openedPath, openConflict, scmView, setScmView,
    explorerKey, client, selected, messageRef, messageDraft, bench, chatCol, reviewDraft, pickBranch, wake } = s;
  const liveWide = s.liveShown && s.live.area.placement === "wide";
  const workspaceWidth = useContainerWidth(workspaceRef);
  const sessionVisible = !liveWide && (browserFull || (s.sessionCenter ? !s.browserFull && !s.changesShown : chatCol.shown && !browserFull));
  const livePanel = (
    <LivePanel key={project} project={project} api={s.live.api} items={s.live.items} area={s.live.area} allPress={s.live.allPress} close={s.live.close}
      change={patch => { if (patch.view === "browser") s.preview.setOpen(true); s.live.change(patch); }}
      browser={<BrowserTab sidePreview client={client} project={project} previews={s.preview.running} dock={s.preview} sharedPlacement onMaximize={wide => s.live.change({ placement: wide ? "wide" : "side" })} />}
      actions={{ send: async text => {
        flushSync(() => { s.live.change({ placement: "side" }); s.focusOrchestratorChat(); });
        await sendLiveMessage(project, text);
      }, draft: async (item, entry) => { const draft = await liveDraft(s.live.api, item, entry); s.live.change({ placement: "side" }); s.setReviewDraft(draft); s.focusOrchestratorChat(); } }} />
  );
  const orchestratorShown = s.tiles ? s.tiles.some(seat => seat.isOrchestrator) : selected?.isOrchestrator;
  return (
    // #14250: the area under the project header is a chrome ground; every pane is its own panel with a 6px gap.
    <WorkspaceProvider agent={orchestrator?.brand || null}>
    <LiveChatContext.Provider value={s.live.supported ? { project, item: chatItem(s.live.items, s.live.area.dismissed), api: s.live.api, shown: s.liveShown, visible: s.live.visible && sessionVisible, open: s.live.open, dismiss: s.live.dismiss } : null}>
    <ChatLinks project={project} navigate={onNavigate}>
    <SeatPaneHosts key={project} project={project} seats={seats} client={client}
      selectedKey={selected?.key} messageRef={messageRef} draft={messageDraft} session={{
      face: s.face, onFace: s.setFace,
      chat: <SessionChat chatVisible={!!orchestratorShown && s.face === "chat" && sessionVisible} reviewDraft={reviewDraft} project={project} seat={orchestrator} orchestrator={orchestrator}
        card={orchestrator ? cardOf(s.data.cards, orchestrator) : undefined}
        onPickBranch={pickBranch} onNavigate={onNavigate} wake={wake} onClose={() => s.setFace("terminal")} />,
    }}>
    <div ref={workspaceRef} data-browser-mode={s.browserPresentation.state} data-workspace data-layout={dev ? "developer" : "orchestrator"}
      className="relative flex min-h-0 min-w-0 flex-1 gap-[6px] bg-transparent p-[6px]">
      {!browserFull && !liveWide && <FilesColumn frame={filesCol.frame} project={project} scope={scope}
        onReviewMessage={reviewMessage} canAskOrchestrator={seats.some(s => s.isOrchestrator)}
        scopeName={scope ?? "project checkout"} seats={seatInfos} directAgents={directAgents}
        onPickScope={pickScope}
        onOpenRemoteFile={openRemoteFile}
        onOpenFile={openFile} onOpenChange={openChange} onOpenCommit={openCommit} onShownScope={setShownScope}
        selectedPath={openedPath} onOpenConflict={openConflict} onNavigate={onNavigate}
        view={scmView} onView={setScmView} explorerKey={explorerKey} reviewReader={client} landClient={client} aiClient={client} client={client} />}
      {browserFull && <aside aria-label="Browser chat" data-browser-chat className="flex min-h-0 min-w-0 shrink-0 flex-col overflow-hidden rounded-lg bg-[var(--v2-panel)]" style={{ width: "clamp(300px, 28%, 420px)" }}>
        <SessionNavigation {...s} />
        <div data-slot="seat" className="flex min-h-0 min-w-0 flex-1 flex-col"><WorkspaceBody {...s} /></div>
      </aside>}
      <div data-region="center" style={liveWide ? { display: "none" } : undefined} inert={liveWide || undefined} className="flex min-h-0 min-w-0 flex-1 flex-col gap-[6px]">
        <WorkspaceCenter {...s} livePanel={s.liveCenter && !liveWide && livePanel} />
        {/* #14080: keyed by project so one project never shows another project's shell; shells outlive the panel. */}
        {dev && !browserFull && <BottomPanel project={project} terminal={<Terminals key={project} project={project} />}
          onShowAgent={s.showSession}
          minContentAbove={s.liveCenter && !liveWide ? MINIMA.live : undefined}
          output={<Output />} problems={<Problems project={project} seat={scope} onOpen={(path, line, column) => bench.openFile(path, scope, line, column)} />} />}
      </div>
      {!browserFull && !liveWide && <WorkspaceRight {...s} />}
      {s.liveShown && (liveWide || !s.liveCenter) && <div className={liveWide ? "flex min-h-0 min-w-0 flex-1" : "live-side"} style={liveWide ? undefined : { width: fitLiveWidth(s.live.area.width, workspaceWidth, filesCol.frame) }}>
        {!liveWide && <div className="live-resize" role="separator" aria-label="Live width" aria-orientation="vertical" tabIndex={0}
          onKeyDown={e => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") s.live.change({ width: Math.max(320, Math.min(1200, s.live.area.width + (e.key === "ArrowLeft" ? 20 : -20))) }); }}
          onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)} onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) s.live.change({ width: Math.max(320, Math.min(1200, (workspaceRef.current?.getBoundingClientRect().right || window.innerWidth) - e.clientX)) }); }} onPointerUp={e => e.currentTarget.releasePointerCapture(e.pointerId)} />}
        {livePanel}
      </div>}
    </div>
    </SeatPaneHosts>
    </ChatLinks>
    </LiveChatContext.Provider>
    </WorkspaceProvider>
  );
}

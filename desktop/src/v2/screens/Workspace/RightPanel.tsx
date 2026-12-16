import { Icon as UIIcon } from "../../ui/Icon";
import { ReviewDraftContext, type ReviewDraft } from "./reviewDraft";
// The orchestrator session's Chat face. Sessions opens as a sheet over the live chat.
import { saveTrayOpen } from "../../../features/chat/prefs";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { Chat, DEFAULT_CHAT_DEPS, type ChatDeps } from "../../../features/chat/Chat";
import { SessionsMode } from "../../../features/code/SessionsMode";
import type { SessionRow } from "../../../features/code/sessionsApi";
import type { Navigate, WakeApi } from "../../routes";
import { StartOrchestrator } from "./StartOrchestrator";
import { setOpenIntent } from "../../shell/openIntent";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { IconButton } from "../../ui/IconButton";
import { ChatHeader, type SheetKind } from "./ChatHeader";
import { ComposerAdapter } from "./ComposerAdapter";
import { PromptTimeline } from "./PromptTimeline";
import type { SeatView } from "./seatModel";
import type { ReviewTarget } from "./chatColumnState";
import type { Card, HubClient } from "../../../shared/api/client";
import { cardLine, focusLine, sessionHeaderTitle } from "./sessionTitle";
import { useTasks } from "../../../shared/tasks";
import { CommitDetail } from "../Code/CommitDetail";
import { DiffDocument, type ChatActs } from "../Code/SourceDocuments";
import { RemoteSeatCode } from "../Code/RemoteSeatCode";
import { branchMutationRefusal } from "../Code/scopeGitApi";
import { useScopeGit } from "../Code/useScopeGit";
import type { SeatInfo } from "../Code/model";
import { useShellMode } from "../../shell/shellMode";

/** Chat with the 2.0 composer swapped in; every other seam stays the production one. */
const CHAT_DEPS: ChatDeps = { ...DEFAULT_CHAT_DEPS, Composer: ComposerAdapter };

const SHEET_TITLE = { sessions: "Sessions" } as const satisfies Record<SheetKind, string>;

function Sheet({ kind, onBack, children }: { kind: SheetKind; onBack: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onBack(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onBack]);
  return (
    <div role="dialog" aria-label={SHEET_TITLE[kind]} className="absolute inset-0 z-20 flex flex-col bg-[var(--v2-side)]">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--v2-edge)] px-2.5 py-1.5">
        <IconButton label="Back to chat" title="Back to chat" size={26} onClick={onBack}><UIIcon icon={ArrowLeft} size={14} aria-hidden /></IconButton>
        <span className="text-v2-base font-semibold">{SHEET_TITLE[kind]}</span>
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">{children}</div>
    </div>
  );
}

// History remains available before the project has a hosted seat.
export function OfflineSessions({ project }: { project: string }) {
  const [open, setOpen] = useState(false);
  const [session, setSession] = useState<SessionRow | null>(null);
  const close = () => { setOpen(false); setSession(null); };
  return <>
    <Button variant="quiet" onClick={() => setOpen(true)}>Sessions</Button>
    <Dialog open={open} title="Sessions" onClose={close} size="wide" footer={<Button onClick={close}>Close</Button>}>
      <div className="flex h-[65vh] min-h-0 flex-col">
        {session ? <Chat project={project} sessionId={session.id} dock="pane" variant="v2" onDock={() => {}} onClose={() => setSession(null)} />
          : <SessionsMode project={project} onOpenClaude={setSession} />}
      </div>
    </Dialog>
  </>;
}

export type ReviewContentProps = {
  target: ReviewTarget; client: HubClient; project: string; seats: SeatInfo[];
  onAddToChat: (text: string) => void;
  onOpenFile: (path: string, scope: string | null) => void;
  onOpenCommit: (sha: string, scope: string | null, path?: string) => void;
  onNavigate: Navigate;
};

function ReviewNotice({ children }: { children: ReactNode }) {
  return <div className="p-4 text-v2-base text-[var(--v2-muted)]">{children}</div>;
}

function ChangeReview({ target, ...p }: ReviewContentProps & { acts: ChatActs; target: Extract<ReviewTarget, { kind: "diff" }> }) {
  const git = useScopeGit(p.project, target.scope);
  if (git.state.kind === "error") return <ReviewNotice>{git.state.reason}</ReviewNotice>;
  if (git.state.kind === "loading") return <ReviewNotice>Reading the change</ReviewNotice>;
  return <DiffDocument project={p.project} snap={git.state.snap} path={target.path} acts={p.acts}
    onOpenFile={path => p.onOpenFile(path, target.scope)} onMutated={git.refresh} />;
}

function CommitReview({ target, ...p }: ReviewContentProps & { acts: ChatActs; target: Extract<ReviewTarget, { kind: "commit" }> }) {
  const cards = useTasks(p.client, p.project);
  const git = useScopeGit(p.project, target.scope);
  const [notice, setNotice] = useState<string | null>(null);
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
    {notice && <div role="alert" className="px-3 py-1.5 text-v2-body text-[var(--v2-bad)]">{notice}</div>}
    <CommitDetail row={null} selectedSha={target.sha} selectedFile={target.path} project={p.project} scope={target.scope}
      cards={cards} acts={p.acts} onNavigate={p.onNavigate} onMutated={git.refresh} onError={setNotice}
      onSelectCommit={sha => p.onOpenCommit(sha, target.scope)} onOpenFile={path => p.onOpenFile(path, target.scope)}
      onSelectFile={path => p.onOpenCommit(target.sha, target.scope, path)} />
  </div>;
}

export function ReviewContent(p: ReviewContentProps) {
  const mode = useShellMode();
  const working = p.seats.find(seat => seat.seat === p.target.scope)?.presence === "working";
  const acts: ChatActs = {
    addToChat: p.onAddToChat,
    copy: text => { void navigator.clipboard?.writeText(text).catch(() => undefined); },
    branchRefusal: branchMutationRefusal(p.target.scope, mode) ?? (working ? `${p.target.scope} is working; change its worktree after the turn ends` : null),
  };
  return <div data-review-target={`${p.target.kind}:${p.target.scope ?? ""}`} className="flex min-h-0 min-w-0 flex-1 flex-col">
    {p.target.kind === "diff" && p.target.machine
      ? <RemoteSeatCode project={p.project} seat={p.target.scope ?? ""} machine={p.target.machine} path={p.target.path} onAddToChat={p.onAddToChat} />
      : p.target.kind === "diff" ? <ChangeReview {...p} target={p.target} acts={acts} /> : <CommitReview {...p} target={p.target} acts={acts} />}
  </div>;
}

/** #16829: a past session is named by its own stored title, the live one by the card it is on.
 *  Either falls back to the chat's own title when it holds nothing but a boilerplate prompt. */
function headerTitle(project: string, session: SessionRow | null, card: Card | undefined, fallback: string): string {
  if (session) return focusLine(session.title) ? sessionHeaderTitle({ project, prompts: [session.title] }) : fallback;
  return cardLine(card) ? sessionHeaderTitle({ project, card }) : fallback;
}

export function RightPanel({ chatVisible, reviewDraft, project, seat, orchestrator, card, onPickBranch, onNavigate, onClose, wake }: {
  chatVisible?: boolean;
  /** The card the orchestrator session is on: the live header's focus (#16829). */
  card?: Card;
  reviewDraft?: ReviewDraft | null;
  project: string; seat: SeatView | undefined; orchestrator: SeatView | undefined;
  onPickBranch: (seat: string | null) => void; onNavigate: Navigate; onClose: () => void; wake?: WakeApi;
}) {
  const [sheet, setSheet] = useState<SheetKind | null>(null);
  const [session, setSession] = useState<SessionRow | null>(null);
  useEffect(() => { if (reviewDraft) { setSession(null); setSheet(null); } }, [reviewDraft]);
  const scope = seat && !seat.isOrchestrator && !seat.machine ? seat.agent : null;
  const back = () => setSheet(null);
  // #14630: the branch chip selects this chat's session row — the main checkout for the orchestrator, the seat's row otherwise.
  const pickBranch = () => onPickBranch(scope);
  // #14084 drill: a changed file named on a prompt tick's card opens Code on that change.
  const openChange = (path: string) => { setOpenIntent(project, { kind: "change", path, seat: scope ?? undefined }); onNavigate("workspace"); };
  return (
    <section aria-label="Project panel" className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div data-chat-drop-target className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ReviewDraftContext.Provider value={session ? null : reviewDraft ?? null}><ChatNoTray onOpenChange={openChange}><Chat chatVisible={chatVisible} key={session?.id ?? "live"} project={project} sessionId={session?.id} dock="pane" variant="v2" onOpenTerminal={onClose} onDock={() => {}} deps={CHAT_DEPS}
          renderHeader={state => <ChatHeader state={{ ...state, title: headerTitle(project, session, card, state.title), branch: state.branch || session?.branch || "" }}
            brand={session?.harness ?? orchestrator?.brand} actions={{ sheet, onSheet: setSheet, project,
              sessionId: session?.id ?? orchestrator?.session ?? null, onBranch: pickBranch, onClose }} />}
          emptyAction={wake ? <StartOrchestrator project={project} wake={wake} onNavigate={onNavigate} /> : undefined} onClose={() => setSession(null)} /></ChatNoTray></ReviewDraftContext.Provider>
      </div>
      {sheet === "sessions" && (
        <Sheet kind="sessions" onBack={back}>
          <SessionsMode project={project} onOpenClaude={s => { setSession(s); back(); }} />
        </Sheet>
      )}
    </section>
  );
}

// The Terminal face owns the session attachment. Opening a second tray would evict it.
export function ChatNoTray({ children, onOpenChange }: { children: ReactNode; onOpenChange: (path: string) => void }) {
  useState(() => { saveTrayOpen(false); return null; });
  const chat = useRef<HTMLDivElement | null>(null);
  // #14327: the timeline follows the transcript's centre on the chat's right edge.
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      <div ref={chat} data-v2-chat className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
      <PromptTimeline root={chat} onOpenChange={onOpenChange} />
    </div>
  );
}

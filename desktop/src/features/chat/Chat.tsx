import { blankList } from "./blankChat";
import { gaveUpText, retryText, type Retry } from "../../shared/retry";
import { StartupTrust, useStartupTrust } from "../genesis/StartupTrust";
import { useConversationTranscript } from "./conversationTranscript";
import { usePaneAgent } from "./usePaneAgent";
import { assistantActivityKey } from "./assistantActivity";
import { Button } from "../../v2/ui/Button";
import { openWorkspaceSeat } from "../../v2/shell/seatIntent";
import { Icon as UIIcon } from "../../v2/ui/Icon";
import { HandoffRecapStatus } from "../workspace/HandoffRecapStatus";
// Talking to the orchestrator, as a conversation: renders the transcript the session writes to
// its terminal, since a terminal is a bad place to read one. Tool calls render as collapsed cards
// that fill in when a result arrives. Liveness is row-level (#5475/#5474): the watcher pushes each
// row live in streaming.ts, falling back to polling when no watcher is offered.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type PointerEvent as RPointerEvent } from "react";
import { invoke, type InvokeArgs } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ArrowLeft, ChevronDown, ChevronRight, PanelBottom, PanelBottomClose, PanelRight, PanelRightClose, Wrench } from "lucide-react";
import { orchestratorOf, surfaceFor, type HerdrSeat } from "../workspace/herdr";
import { DEFAULT_TERMINAL_DEPS, revealTerminalPrompt, TerminalPane, type TerminalDeps } from "../workspace/TerminalPane";
import { bannerCountdown, type HandoffCountdown } from "./banner";
import { clearQueuedEchoes, sendEcho, sentMessages, useChatInput, useLocalEchoes, type ChatBinding } from "./composerDraft";
import { Composer, EchoConversation, type Provenance } from "./Composer";
import { dialModel, projectModelApi, useLiveSessionModel, type ConfiguredModel } from "./projectModel";
import { MarkdownText } from "./MarkdownText";
import { OperatorAsk } from "./OperatorAsk";
import { keepLayout, layoutTalk, NO_TALK } from "./talkItems";
import { AgentTalkMenu } from "./AgentTalkMenu";
import { useChatTalk, useHelperWords } from "./agentTalkPrefs";
import { useAgentTalk } from "./useAgentTalk";
import { mayBeSettled, personWroteAt, sidecarAskCovered } from "./operatorAsks";
import { useOpenAsks } from "../inbox/openAsks";
import { MultiAskCard } from "./MultiAskCard";
import { hasSeveralQuestions, type AskAnswerOut } from "./askPicks";
import { askLeadIn, CC_LEAD_IN, declaredFromQuestion, selectChips, trimAsk, type DeclaredAsk } from "./suggestions";
import { SuggestionChips } from "./SuggestionChips";
import { isPinned, LAYOUT_SETTLE_MS, READER_DRAG_MS, READER_INPUT_MS, READER_JUMP_EVENT } from "./scrollPin";
import { LatestPill } from "../../v2/chat/LatestPill";
import { ChatHeader, type ChatHeaderState } from "../../v2/screens/Workspace/ChatHeader";
import { sessionHeaderTitle } from "../../v2/screens/Workspace/sessionTitle";
import { Transcript } from "../../v2/chat/Transcript";
import { batch, group } from "./groupTurns";
import {
  terminalPromptsEnabled, watchTerminalPrompts, clampPanel, fontScale, loadDismissedAt, loadFontStep, loadPanelSize, loadTrayOpen,
  loadChatTop, saveChatTop, saveDismissedAt, saveFontStep, savePanelSize, saveTrayOpen, type FontStep,
} from "./prefs";
import {
  applyBackfill, applyRows, applySessionChanged, bannerVisible, changedFiles, isDividerTurn,
  elapsedShort, gaveUp, lastToolLabel, promptFacts, sessionLiveness, tickerText, turnStart,
  type AskQuestion, type Backfill, type Block, type ChatState, type OpenQuestion, type RowsPayload,
  type SessionPayload, type ToolResult, type Turn,
} from "./streaming";
import {
  apply as applyStatus, initialArbiterState, needsReseed, RESEED_DELAYS_MS,
  type ArbiterState, type StatusSource,
} from "./statusArbiter";
import { WAKE_PENDING_LINE, WAKE_OUTCOME_MS } from "../genesis/wakeRow";
import { wakeProgressText, WAKE_PROGRESS_EVENT, type WakeProgress } from "../genesis/wakeProgress";

/** "pane" = hosted inside the ModePane (#5841): the pane owns width, height and the mode rail,
 *  so the chat must render no column chrome of its own for that mode: no fixed width, no
 *  resize strip, no dock/hide buttons. Duplicating that chrome inside the pane made it taller
 *  and wider than the host, breaking the layout. */
export type Dock = "right" | "bottom" | "pane";

/** chat_watch's return shape (#6113): `current` is the tail cursor at seed time, `generation` is
 *  the token chat_unwatch must echo back so a stale unwatch can't stop a fresher watcher sharing
 *  the same project:session key. */
type ChatWatchResult = { current: number; generation: number; binding: ChatBinding | null };
type WatchFrame<T> = T & { generation: number };

function watchFrame<T extends object>(payload: T | string): T {
  // SAFETY: Tauri delivers the Rust struct directly. Serialized events use
  // the same schema and both forms must pass the session and generation checks.
  return payload instanceof Object ? payload : JSON.parse(payload);
}

type TerminalDialog = {
  id: string;
  kind: "permission" | "elicitation";
  title: string;
  text: string;
  options: { id: string; label: string }[];
};
const STALE_PROMPT = "The terminal prompt changed. Nothing was sent.";
type PromptPick = { answers: AskAnswerOut[] } | { choice: string };
type PromptAnswer = PromptPick & {
  generation: number;
  sessionId: string;
  project: string;
  toolId: string | null;
  ts: number;
  questions: AskQuestion[];
  dialog?: TerminalDialog;
};
type OrchAsk = {
  ts: number;
  dialog?: TerminalDialog;
  project: string;
  session_id: string;
  tool_use_id: string | null;
  open: boolean;
  visible: boolean;
  /** #7776: `AskUserQuestion` or `relay_ask`; absent from an older sidecar. */
  kind?: string;
  /** #7776: the declared ask the chips render verbatim; absent from an older sidecar. */
  ask?: DeclaredAsk | null;
  questions: AskQuestion[];
};
type LiveAsk = OrchAsk & { target: string | null };

const askKey = (ask: Pick<OrchAsk, "session_id" | "tool_use_id">) =>
  `${ask.session_id}\u0000${ask.tool_use_id ?? ""}`;

function sameAskQuestions(left: AskQuestion[], right: AskQuestion[]): boolean {
  return left.length === right.length && left.every((question, index) => {
    const other = right[index];
    return Boolean(other) && question.header === other.header && question.question === other.question &&
      question.multiSelect === other.multiSelect && question.options.length === other.options.length &&
      question.options.every((option, optionIndex) => option.label === other.options[optionIndex]?.label &&
        option.description === other.options[optionIndex]?.description);
  });
}

function transcriptAnswered(ask: OrchAsk, chat: ChatState): boolean {
  // A relay_ask's tool_result is the bus receipt, not the answer (#7776): the next prompt closes it.
  if (ask.kind === "relay_ask" || ask.dialog) return false;
  if (ask.tool_use_id) return Boolean(chat.results[ask.tool_use_id]);
  return chat.turns.some(turn => turn.blocks.some(block =>
    block.tool === "AskUserQuestion" && Boolean(block.tool_id && chat.results[block.tool_id]) &&
    Boolean(block.ask && sameAskQuestions(block.ask, ask.questions)),
  ));
}

/** A run of consecutive tool calls is ONE act to a reader — "checked nine things" — not nine
 *  stacked cards around a single sentence. Failures stay visible while collapsed, because a run
 *  that went wrong is exactly the one you want to open. */
function ToolRun({ blocks, results }: {
  blocks: Block[]; results: Record<string, ToolResult>;
}) {
  const [open, setOpen] = useState(false);
  const failed = blocks.filter(b => b.tool_id && results[b.tool_id] && !results[b.tool_id].ok).length;
  const running = blocks.filter(b => !b.tool_id || !results[b.tool_id]).length;
  if (blocks.length === 1) {
    return <ToolCard block={blocks[0]} result={blocks[0].tool_id ? results[blocks[0].tool_id] : undefined} />;
  }
  return (
    <div className="mt-1.5">
      <button type="button" onClick={() => setOpen(o => !o)} className="flex w-full items-center gap-1.5 rounded-lg border border-tr-edge bg-black/20 px-2.5 py-1.5 text-left">
        <UIIcon icon={ChevronRight} size={12}  className="shrink-0" style={{ transform: open ? "rotate(90deg)" : undefined }} />
        <UIIcon icon={Wrench} size={12}  className="shrink-0 opacity-60" />
        <span className="text-[length:calc(11.5px*var(--chat-scale,1))] font-medium">{blocks.length} tools</span>
        <span className="tr-mono min-w-0 flex-1 truncate text-[length:calc(11px*var(--chat-scale,1))] text-tr-muted">
          {[...new Set(blocks.map(b => b.tool))].join(", ")}
        </span>
        {failed > 0 && <span className="shrink-0 text-[length:calc(10.5px*var(--chat-scale,1))] text-tr-fail">{failed} failed</span>}
        {failed === 0 && running > 0 && <span className="shrink-0 text-[length:calc(10.5px*var(--chat-scale,1))] text-tr-doing">running</span>}
      </button>
      {open && blocks.map((b, i) => <ToolCard key={i} block={b} result={b.tool_id ? results[b.tool_id] : undefined} />)}
    </div>
  );
}

function ToolCard({ block, result }: { block: Block; result?: ToolResult }) {
  const [open, setOpen] = useState(false);
  if (block.tool === "AskUserQuestion" && block.ask && block.tool_id && result) {
    return <AskCard questions={block.ask} result={result} target={null} onAnswer={async () => {}} />;
  }
  if (block.tool === "AskUserQuestion") return null;
  // Running until its answer arrives. Saying so beats an empty card that looks finished.
  const state = result ? (result.ok ? "ok" : "failed") : "running";
  const colour = state === "failed" ? "var(--color-tr-fail)" : state === "ok" ? "var(--color-tr-muted)" : "var(--color-tr-doing)";
  return (
    <div className="mt-1.5 overflow-hidden rounded-lg border border-tr-edge bg-black/20">
      <button type="button" onClick={() => setOpen(o => !o)} className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left">
        <UIIcon icon={ChevronRight} size={12}  className="shrink-0 transition-transform" style={{ transform: open ? "rotate(90deg)" : undefined, color: colour }} />
        <UIIcon icon={Wrench} size={12}  className="shrink-0 opacity-60" />
        <span className="shrink-0 text-[length:calc(11.5px*var(--chat-scale,1))] font-medium">{block.tool}</span>
        <span className="tr-mono min-w-0 flex-1 truncate text-[length:calc(11px*var(--chat-scale,1))] text-tr-muted">{block.text}</span>
        {state !== "ok" && <span className="shrink-0 text-[length:calc(10.5px*var(--chat-scale,1))]" style={{ color: colour }}>{state}</span>}
      </button>
      {open && (
        <div className="border-t border-tr-edge px-2.5 py-2">
          {block.text && <pre className="tr-mono mb-2 whitespace-pre-wrap break-words text-[length:calc(11px*var(--chat-scale,1))] text-tr-muted">{block.text}</pre>}
          {result ? (
            <pre className="tr-mono max-h-[280px] overflow-auto whitespace-pre-wrap break-words text-[length:calc(11px*var(--chat-scale,1))]">{result.preview || "(no output)"}</pre>
          ) : (
            <div className="text-[length:calc(11px*var(--chat-scale,1))] text-tr-muted">still running…</div>
          )}
        </div>
      )}
    </div>
  );
}

/** The question card (#6094): renders an AskUserQuestion tool_use as something the operator can
 *  answer, with buttons, a multi-select tray, or free text. Answered state comes only from the
 *  transcript's tool_result landing, never asserted locally. A click writes keystrokes into the
 *  pane hosting that session rather than claiming success itself. */
function AskCard({ questions, result, target, visible = true, onAnswer }: {
  questions: AskQuestion[]; result?: ToolResult;
  target: string | null; visible?: boolean;
  onAnswer: (answers: AskAnswerOut[]) => Promise<void>;
}) {
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [otherText, setOtherText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One question per AskUserQuestion call is the overwhelming case; render every one the tool
  // actually sent rather than assuming there is exactly one.
  const q = questions[0];
  if (!q) return null;
  if (questions.length > 1 && !result) {
    return <MultiAskCard questions={questions} enabled={!!target && visible} waiting={!!target && !visible} onAnswer={onAnswer} />;
  }

  if (result) {
    return (
      <div data-testid="ask-card" className="mt-1.5 rounded-lg border border-tr-edge bg-black/20 px-2.5 py-2">
        <div className="mb-1 flex items-center gap-1.5 text-[length:calc(11.5px*var(--chat-scale,1))] font-medium">
          <span>{q.header || "Question"}</span>
          <span className="shrink-0 text-[10.5px] font-normal text-tr-muted">answered</span>
        </div>
        <div className="text-[length:calc(11.5px*var(--chat-scale,1))] text-tr-muted">{result.preview || q.question}</div>
      </div>
    );
  }

  const send = async (picks: number[], other: string | null = null) => {
    if (!target || !visible || busy) return;
    setBusy(true); setError(null);
    try {
      await onAnswer([{ picks, other }]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const pickSingle = (i: number) => { void send([i]); };
  const toggleMulti = (i: number) => {
    setPicked(s => { const n = new Set(s); n.has(i) ? n.delete(i) : n.add(i); return n; });
  };
  const submitMulti = () => { void send([...picked]); };
  const submitOther = () => {
    if (!otherText.trim()) return;
    void send([], otherText);
  };

  return (
    <div data-testid="ask-card" className="mt-1.5 rounded-lg border border-tr-warn/40 bg-tr-warn/5 px-2.5 py-2">
      <div className="mb-1 flex items-center gap-1.5 text-[length:calc(11.5px*var(--chat-scale,1))] font-medium">
        <span className="tr-dot shrink-0" style={{ background: "var(--color-tr-warn)", width: 6, height: 6 }} />
        <span>{q.header || "Question"}</span>
        {q.multiSelect && <span className="shrink-0 text-[10.5px] font-normal text-tr-muted">pick any</span>}
      </div>
      <div className="mb-2 text-[length:calc(12px*var(--chat-scale,1))] leading-relaxed">{q.question}</div>
      <div className="flex flex-col gap-1">
        {q.options.map((opt, i) => (
          <button
            key={i}
            type="button"
            disabled={!target || !visible || busy}
            onClick={() => q.multiSelect ? toggleMulti(i) : pickSingle(i)}
            className="flex items-start gap-1.5 rounded-lg border border-tr-edge bg-black/20 px-2.5 py-1.5 text-left disabled:opacity-50"
          >
            {q.multiSelect && (
              <span
                className="mt-0.5 h-3 w-3 shrink-0 rounded-[3px] border border-tr-edge"
                style={{ background: picked.has(i) ? "var(--color-tr-warn)" : "transparent" }}
              />
            )}
            <span className="min-w-0 flex-1">
              <div className="text-[length:calc(11.5px*var(--chat-scale,1))] font-medium">{opt.label}</div>
              {opt.description && (
                <div className="text-[length:calc(11px*var(--chat-scale,1))] text-tr-muted">{opt.description}</div>
              )}
            </span>
          </button>
        ))}
      </div>
      {q.multiSelect && (
        <button
          type="button"
          disabled={!target || !visible || busy || picked.size === 0}
          onClick={submitMulti}
          className="mt-1.5 rounded-[8px] bg-tr-panel px-2.5 py-1 text-[11.5px] font-medium disabled:opacity-40"
        >
          Submit {picked.size || ""}
        </button>
      )}
      <div className="mt-1.5 flex items-center gap-1.5">
        <input
          type="text"
          value={otherText}
          onChange={e => setOtherText(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter") submitOther(); }}
          disabled={!target || !visible || busy}
          placeholder="Other — type an answer"
          className="min-w-0 flex-1 rounded-[8px] border border-tr-edge bg-black/20 px-2 py-1 text-[11.5px] disabled:opacity-50"
        />
        <button
          type="button"
          disabled={!target || !visible || busy || !otherText.trim()}
          onClick={submitOther}
          className="shrink-0 rounded-[8px] bg-tr-panel px-2.5 py-1 text-[11.5px] font-medium disabled:opacity-40"
        >
          Send
        </button>
      </div>
      {!target && (
        <div className="mt-1.5 text-[10.5px] text-tr-muted">No pane hosts this session — answer it in its terminal.</div>
      )}
      {target && !visible && (
        <div className="mt-1.5 text-[10.5px] text-tr-muted">Waiting for the terminal question picker…</div>
      )}
      {error && <div className="tr-mono mt-1.5 text-[10.5px] text-tr-fail">{error}</div>}
    </div>
  );
}

// Resolve only the bound session. Replay can arrive before chat_watch, and neither a
// delayed pane lookup nor the legacy picker timer may enable a replacement.
function useLiveAsk(offer: OrchAsk | null, pane: string | undefined, invokeFn: ChatDeps["invoke"]) {
  const [resolved, setResolved] = useState<OrchAsk | null>(null);
  const [fallback, setFallback] = useState<OrchAsk | null>(null);
  useEffect(() => {
    if (!offer || !pane || offer.kind === "relay_ask") return;
    let alive = true;
    const session = offer.session_id;
    invokeFn<string | null>("ask_target", { sessionId: session }).then(target => {
      if (alive && target === pane) setResolved(offer);
    }).catch(() => {});
    const trace = (via: string) => {
      void invokeFn("app_log", { line: `ask visible session=${session} via=${via} ts=${Date.now()}` }).catch(() => {});
    };
    if (offer.visible) trace("permission-request");
    const timer = !offer.visible && !offer.dialog ? setTimeout(() => {
      setFallback(offer);
      trace("fallback");
    }, 1_500) : undefined;
    return () => { alive = false; clearTimeout(timer); };
  }, [offer, pane, invokeFn]);
  return useMemo((): LiveAsk | null => offer && ({
    ...offer, visible: offer.visible || fallback === offer, target: resolved === offer ? pane ?? null : null,
  }), [offer, resolved, fallback, pane]);
}

function LiveAskCard({ ask, onAnswer, invokeFn }: {
  ask: LiveAsk;
  onAnswer: (ask: LiveAsk, pick: PromptPick) => Promise<void>;
  invokeFn: ChatDeps["invoke"];
}) {
  useEffect(() => {
    const ts = Date.now();
    void invokeFn("app_log", {
      line: `ask card mounted session=${ask.session_id} tool=${ask.tool_use_id ?? "null"} ts=${ts}`,
    }).catch(() => {});
  }, [ask.session_id, ask.tool_use_id, invokeFn]);
  useEffect(() => {
    if (!ask.visible) return;
    const ts = Date.now();
    void invokeFn("app_log", {
      line: `ask buttons enabled session=${ask.session_id} tool=${ask.tool_use_id ?? "null"} ts=${ts}`,
    }).catch(() => {});
  }, [ask.visible, ask.session_id, ask.tool_use_id, invokeFn]);
  return (
    <AskCard
      questions={ask.questions}
      target={ask.target}
      visible={ask.visible}
      onAnswer={answers => onAnswer(ask, { answers })}
    />
  );
}

function TerminalPrompt({ dialog, preview, open, choose }: {
  dialog?: TerminalDialog; preview: string; open: () => void;
  choose?: (id: string) => Promise<void>;
}) {
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState("");
  const pick = async (id: string) => {
    if (!choose || sending) return;
    setSending(id);
    setError("");
    try {
      await choose(id);
    } catch (e) {
      setSending(null);
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const body = dialog ? dialog.text : preview;
  return (
    <section aria-label="Terminal prompt" className="mx-3 mb-3 flex flex-col gap-2 rounded-lg border border-[var(--v2-warn)] p-3 text-v2-body">
      <div className="break-words font-medium">{dialog?.title || "The session is waiting for input in Terminal."}</div>
      {body && body !== dialog?.title && <pre className="m-0 max-h-56 overflow-auto whitespace-pre-wrap break-words text-v2-small">{body}</pre>}
      <div className="flex flex-wrap gap-2">
        {dialog?.options.map(option => (
          <Button key={option.id} size="sm" disabled={!choose || !!sending} busy={sending === option.id}
            busyLabel="Sending…" onClick={() => void pick(option.id)} className="max-w-full whitespace-normal break-words">
            {option.label}
          </Button>
        ))}
        <Button size="sm" variant="quiet" onClick={open}>Open Terminal</Button>
      </div>
      {error && <div role="alert" className="text-v2-small text-[var(--v2-danger-text)]">{error}</div>}
    </section>
  );
}

function Thinking({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1.5">
      <button type="button" onClick={() => setOpen(o => !o)} className="flex items-center gap-1.5 text-[length:calc(11px*var(--chat-scale,1))] text-tr-muted hover:text-tr-text">
        <UIIcon icon={ChevronRight} size={12}  style={{ transform: open ? "rotate(90deg)" : undefined }} />
        thinking
      </button>
      {open && <pre className="mt-1 whitespace-pre-wrap break-words rounded-lg bg-black/20 px-2.5 py-2 text-[length:calc(11.5px*var(--chat-scale,1))] leading-relaxed text-tr-muted">{text}</pre>}
    </div>
  );
}

/** The context window's early warning, offered as a choice (#5509 W1): at the red threshold the
 *  banner offers a same-pane handoff via Tauri instead of just colouring a bar, and shows its own
 *  failure here since a silent handoff failure is a trap. Success stays quiet: the session-changed
 *  divider and composer's liveness gate already cover the restart. */
function HandoffBanner({ frac, busy, error, onKeepGoing, onHandOffNow }: {
  frac: number;
  countdown: HandoffCountdown;   // still passed by the caller (drives the expiry auto-fire upstream); the banner no longer shows a clock (#6528)
  busy: boolean;
  error: string | null;
  onKeepGoing: () => void;
  onHandOffNow: () => void;
}) {
  // The same rounding the gauge shows, so the banner and the bar can never name different numbers.
  const pct = Math.round(frac * 100);
  return (
    <div className="mx-2 mb-1 rounded-lg border border-tr-fail/40 bg-tr-fail/10 px-2.5 py-1.5 text-[11.5px]">
      <div className="flex items-center gap-2">
        {/* #6528: the promise is the BOUNDARY, not the clock. The fire goes through the
            session's turn-boundary gate now, so a countdown ("handing off in Ns") could lie —
            it would promise a mid-turn yank exactly like the one this gate exists to prevent. */}
        <span className="min-w-0 flex-1">
          Context at <span className="tr-mono text-tr-fail">{pct}%</span> — handing off when this turn finishes
        </span>
        <button
          type="button"
          onClick={onHandOffNow}
          disabled={busy}
          title="Write the handoff, end this session, and open the next one in the same pane"
          className="shrink-0 rounded-[8px] bg-tr-panel px-2.5 py-1 text-[11.5px] font-medium disabled:opacity-40"
        >
          {busy ? "handing off…" : "Hand off now"}
        </button>
        <button
          type="button"
          onClick={onKeepGoing}
          disabled={busy}
          title="Not yet — the offer returns once context grows another 2%"
          className="shrink-0 text-tr-muted hover:underline disabled:opacity-40"
        >
          Keep going
        </button>
      </div>
      {error && <div className="tr-mono mt-1 truncate text-[10.5px] text-tr-fail" title={error}>{error}</div>}
    </div>
  );
}

// The window filling up (#5508) moved to the composer (#5521) — the gauge lives beside the
// model/effort dials that spend the window it measures. Its implementation moved with it.

// The reading size's units (#5522): the chat root carries the step as a `--chat-scale` custom
// property, and transcript text sizes below are literal calc() Tailwind classes over it, never
// helper-built, since Tailwind only emits classes its scanner can read. Header, composer and
// tray chrome keep fixed sizes; only text scales, never spacing or bubble padding.

// The tray mounts the Workspace lens's live pane WATCHING ONLY (#5523). TerminalPane is not
// this tree's to edit, so the keyboard is severed at the deps seam it already exposes:
// termWrite goes nowhere while bytes keep streaming in — the same live view, read-only by
// construction rather than by a prop this file cannot add.
const TRAY_DEPS: TerminalDeps = { ...DEFAULT_TERMINAL_DEPS, termWrite: async () => "" };

/** The seams Chat crosses, injected so a test supplies a faithful in-memory stand-in instead of
 *  mocking @tauri/herdr modules (TerminalPane's `deps` is the same idea). Production default. */
export type ChatDeps = {
  invoke: <T>(cmd: string, args?: InvokeArgs) => Promise<T>;
  listen: <T>(event: string, cb: (ev: { payload: T }) => void) => Promise<() => void>;
  orchestratorOf: (project: string) => Promise<HerdrSeat | null>;
  /** Rust verifies the offer against the current sidecar and maps picks to keys. */
  answerAtSession: (request: PromptAnswer) => Promise<void>;
  /** Heavy neighbours Chat mounts; the chat tests replace them with null renderers. */
  Composer: React.ComponentType<React.ComponentProps<typeof Composer>>;
  TerminalPane: React.ComponentType<React.ComponentProps<typeof TerminalPane>>;
};

export const DEFAULT_CHAT_DEPS: ChatDeps = {
  // Share the IPC function identity with the Workspace pane observer.
  invoke,
  listen: (event, cb) => listen(event, cb),
  orchestratorOf,
  answerAtSession: request => invoke("chat_prompt_answer", { request }),
  Composer,
  TerminalPane,
};

/** An orch-status payload arrives as the emitter's OrchStatusPayload object; a string is the test
 *  harness's shape (Chat's `deps.listen` fake, unlike Tauri's real one, hands events through as
 *  whatever `JSON.stringify` the test wrote — never a live object). */
type OrchStatusFields = { generation?: number; pane?: string; project?: string; status?: string; suggestion?: string | null; retry?: Retry | null };
type OrchStatusRaw = string | OrchStatusFields;
/** `suggestion` is Claude Code's own suggested next prompt (#11649), null when none is showing. */
type OrchStatusDecoded = { generation?: number; pane?: string; project: string; status: string; suggestion: string | null; retry: Retry | null };
function decodeOrchStatus(payload: OrchStatusRaw): OrchStatusDecoded {
  // SAFETY: a string payload is always this same {project,status} shape JSON-encoded (the test
  // harness's fake `listen`); both fields are re-checked below before use, and a wrong shape falls
  // through to the empty-string default rather than being trusted.
  const obj: OrchStatusFields = payload instanceof Object ? payload : (JSON.parse(payload) as OrchStatusFields);
  return {
    generation: obj.generation, pane: obj.pane,
    project: String(obj.project ?? ""),
    status: String(obj.status ?? ""),
    suggestion: obj.suggestion?.trim() ? obj.suggestion : null,
    retry: obj.retry ?? null,
  };
}

export function Chat({ project, chatVisible = true, onOpenTerminal, seat = "orchestrator", machine, sessionId, dock, onDock, onClose, deps = DEFAULT_CHAT_DEPS, emptyAction, variant = "classic", renderHeader }: {
  project: string; onOpenTerminal?: () => void; seat?: string; machine?: string; sessionId?: string; dock: Dock; onDock: (d: Dock) => void; onClose: () => void;
  chatVisible?: boolean;
  /** The shell adds workspace actions to the session header through this render seam. */
  renderHeader?: (state: ChatHeaderState) => ReactNode;
  /** #14327: "v2" draws the 2.0 transcript and a single session header. */
  variant?: "classic" | "v2";
  /** #14271: the 2.0 panel's replacement for the "no session hosted" sentence (it carries Start orchestrator). */
  emptyAction?: ReactNode;
  /** Test seam — production callers omit it and get the real modules. */
  deps?: ChatDeps;
}) {
  const { invoke: invokeFn, listen: listenFn, orchestratorOf: paneOf, Composer: ComposerView, TerminalPane: TermView } = deps;
  const history = Boolean(sessionId);
  const v2 = variant === "v2";
  const { chat, visible, setChat, bindTranscript, invalidateTranscript, onSwitchState, switching } = useConversationTranscript(deps, project, seat, machine, sessionId);
  const [switchHost, setSwitchHost] = useState<HTMLDivElement | null>(null);
  const [cardsHost, setCardsHost] = useState<HTMLDivElement | null>(null);
  const [liveAsks, setLiveAsks] = useState<Record<string, OrchAsk>>({});
  const [revision, rebind] = useState(0);
  const scope = useMemo(() => ({ project, seat, machine, sessionId, revision }), [project, seat, machine, sessionId, revision]);
  const [askReady, setAskReady] = useState<typeof scope | null>(null);
  const [discovery, setDiscovery] = useState<{ scope: typeof scope; pane: string | null } | null>(null);
  const surface = discovery?.scope === scope ? discovery.pane : undefined;
  const watchRef = useRef<ChatWatchResult | null>(null);
  const [active, setActive] = useState<ChatWatchResult | null>(null);
  const binding = active?.binding;
  // #19157: why the session behind the pane could not be reached. Chat keeps trying, and says so meanwhile.
  const [unreached, setUnreached] = useState<{ project: string; pane: string | null; why: string } | null>(null);
  const paneAgent = usePaneAgent(history ? null : surface === undefined && unreached?.project === project ? unreached.pane : surface, invokeFn);
  const target = history ? "history" : binding && binding.project === project && binding.seat === seat &&
    binding.pane === surface && active === watchRef.current ? `chat:${active.generation}` : null;
  const userTexts = chat.receiptTexts.length ? chat.receiptTexts
    : chat.turns.filter(t => t.role === "user").map(t => t.blocks.filter(b => b.kind === "text").map(b => b.text).join("\n"));
  const sent = useMemo(() => sentMessages(chat.turns), [chat.turns]);
  const echoes = useLocalEchoes(project, history ? null : target, userTexts);
  const [error, setError] = useState<string | null>(null);
  const unreachedWhy = useRef("");
  // Reading comfort (#5522): the size the last drag left the panel at (null = the designed
  // default), the transcript's S/M/L step, and the terminal tray's fold (#5523) — all persisted
  // per the prefs module's contract, loaded once here and saved at the moment they change.
  const [panel, setPanel] = useState<{ width: number | null; height: number | null }>(
    () => ({ width: loadPanelSize("width"), height: loadPanelSize("height") }),
  );
  const [fontStep, setFontStep] = useState<FontStep>(() => loadFontStep());
  const [trayOpen, setTrayOpen] = useState<boolean>(() => loadTrayOpen());
  const [longRunState, setLongRunState] = useState({ project, on: false });
  const longRun = longRunState.project === project && longRunState.on;
  const setLongRun = useCallback((on: boolean) => setLongRunState({ project, on }), [project]);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [handoffConfirm, setHandoffConfirm] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [bannerArmedAt, setBannerArmedAt] = useState<number | null>(null);
  const [bannerNow, setBannerNow] = useState(() => Date.now());
  // The handoff banner's episode marker (#5509 W1): the frac "keep going" was last said at, or
  // null when the offer owes nothing. Persisted so a restart does not re-ask an answered
  // question; cleared when the episode it belonged to is over.
  const [dismissedAt, setDismissedAt] = useState<number | null>(() => loadDismissedAt());
  const root = useRef<HTMLDivElement | null>(null);
  const input = useChatInput(history ? null : binding, target, root);
  // Mid-turn or not. Asked of the pane (herdr's agent list) rather than guessed from the
  // transcript, because a turn in progress has written nothing yet. The full status string also
  // decides whether the composer is worth typing into (#5477) — a registered pane whose agent
  // exited must not look like a conversation.
  const [status, setStatus] = useState("unknown");
  // #6146: status has two racing sources (a one-shot seed and a stream of pushes); a late seed
  // must never stomp a fresher push. arbiterRef mirrors `status` plus the seq of whichever event
  // produced it (statusArbiter.ts) so a late arrival can be told from a newer one. seqRef assigns
  // a seed's seq at DISPATCH and a push's at ARRIVAL, never at resolution, so order reflects truth.
  const arbiterRef = useRef<ArbiterState>(initialArbiterState);
  const seqRef = useRef(0);
  const nextSeq = useCallback(() => seqRef.current++, []);
  // Apply one candidate status and log it — every commit, applied or dropped, so a genesis drill
  // can read the ordering straight out of app-trace.log instead of guessing at it again.
  const commitStatus = useCallback((source: StatusSource, seq: number, value: string) => {
    const next = applyStatus(arbiterRef.current, { source, seq, value });
    const applied = next !== arbiterRef.current;
    if (applied) {
      const previous = arbiterRef.current.value;
      const unblocked = previous === "blocked" && value !== "blocked";
      const ended = previous === "working" && (value === "idle" || value === "done");
      arbiterRef.current = next;
      setStatus(next.value);
      const session = watchRef.current?.binding?.sessionId;
      if ((unblocked || ended) && session) {
        // Escape may dismiss a permission dialog without a closing hook.
        setLiveAsks(current => {
          if (!current[session] || current[session].kind === "relay_ask") return current;
          if (ended && !current[session].tool_use_id?.startsWith("repl_")) return current;
          const next = { ...current };
          delete next[session];
          return next;
        });
      }
    }
    invokeFn("app_log", {
      line: `chat status ${project}: ${source}=${value} (seq ${seq})${applied ? "" : ` dropped stale, effective=${arbiterRef.current.value}`}`,
    }).catch(() => {});
  }, [project, invokeFn]);
  // True once the watcher is feeding us events; false means the 2s poll IS the transport.
  const [streamed, setStreamed] = useState(false);
  // What the session REPORTED, versus what we sent and have not seen confirmed.
  const [modelSource, setModelSource] = useState<Provenance>("unknown");
  const [pending, setPending] = useState<string>("");
  const [activeSuggestion, setActiveSuggestion] = useState<string | null>(null);
  const [ccSuggestion, setCcSuggestion] = useState<string | null>(null);
  // #18736: the session works, but only tries again to reach the API.
  const [retry, setRetry] = useState<Retry | null>(null);
  // The model this project's next session starts on (#11657): local settings over the user file.
  // Re-read after a pick, since a pick rewrites the project's settings.
  const [configuredModel, setConfiguredModel] = useState<ConfiguredModel>(null);
  useEffect(() => {
    let alive = true;
    void projectModelApi.get(project, invokeFn).then(c => { if (alive) setConfiguredModel(c); });
    return () => { alive = false; };
  }, [project, pending, invokeFn]);
  const liveModel = useLiveSessionModel(binding, history ? null : target);
  const dial = dialModel(pending, chat.meta.model, modelSource, configuredModel, liveModel);
  const foot = useRef<HTMLDivElement | null>(null);
  const transcript = useRef<HTMLDivElement | null>(null);
  const content = useRef<HTMLDivElement | null>(null);
  const memoryProject = v2 && !history && !machine && seat === "orchestrator" ? project : null;
  const readingTop = useRef<number | null>(null);
  const [pinned, setPinned] = useState(true);
  const [unseen, setUnseen] = useState(false);
  const [unseenCount, setUnseenCount] = useState(0);
  const spokenSeen = useRef(0);
  const restoring = useRef(false);
  // The offset restoreScroll last wrote itself. The scroll event for that write arrives after the
  // layout may have grown again (backfill, late content), and measured then it looks like the reader
  // scrolled up: it saved a mid-chat position and showed Latest on every return.
  const placed = useRef<number | null>(null);
  // Late layout above the view makes WebKit move scrollTop on its own, several times and sometimes
  // with no height change. Until layout settles, only a scroll after the reader's input is theirs.
  const placedAt = useRef(-Infinity);
  const readerUntil = useRef(-Infinity);
  const noteReaderInput = useCallback((e: { type: string }) => {
    readerUntil.current = performance.now()
      + (e.type === "pointerdown" || e.type === READER_JUMP_EVENT ? READER_DRAG_MS : READER_INPUT_MS);
  }, []);
  const [backfilled, setBackfilled] = useState<typeof scope | null>(null);

  useLayoutEffect(() => {
    readingTop.current = memoryProject ? loadChatTop(memoryProject) : null;
    restoring.current = readingTop.current !== null;
    setPinned(!restoring.current);
    setUnseen(false);
    setUnseenCount(0);
    spokenSeen.current = 0;
  }, [scope, memoryProject]);

  const remember = useCallback((top: number | null) => {
    if (readingTop.current === top) return;
    readingTop.current = top;
    if (memoryProject) saveChatTop(memoryProject, top);
    setPinned(top === null);
    if (top === null) { setUnseen(false); setUnseenCount(0); }
  }, [memoryProject]);
  // The session portal can be parked or hidden behind Terminal when the backfill arrives.
  // A face flip can return to the same box size without a resize notification. Reapply the
  // position on reveal and observe both boxes for late layout and backfill.
  const restoreScroll = useCallback(() => {
    const el = transcript.current;
    if (chatVisible && el?.clientHeight && (v2 || readingTop.current === null)) {
      el.scrollTop = readingTop.current ?? el.scrollHeight;
      placed.current = el.scrollTop;
      placedAt.current = performance.now();
    }
  }, [chatVisible, v2]);
  const onTranscriptScroll = useCallback(() => {
    const el = transcript.current;
    if (!chatVisible || !el || el.closest("[inert]")) return;
    if (el.scrollLeft !== 0) el.scrollLeft = 0;
    if (placed.current !== null) {
      const ours = el.scrollTop === placed.current;
      placed.current = null;
      if (ours) return;
    }
    if (!el.clientHeight || el.scrollHeight <= el.clientHeight) return;
    const now = performance.now();
    if (now > readerUntil.current && now - placedAt.current < LAYOUT_SETTLE_MS) { restoreScroll(); return; }
    // While a backfill is still short, the browser clamps the requested offset to its current end.
    const top = readingTop.current;
    if (top !== null && el.scrollTop === Math.min(top, el.scrollHeight - el.clientHeight)) return;
    remember(isPinned(el) ? null : Math.max(0, el.scrollTop));
  }, [chatVisible, remember, restoreScroll]);
  useLayoutEffect(() => {
    const el = transcript.current;
    if (!chatVisible || !el) return;
    window.addEventListener("resize", restoreScroll);
    el.addEventListener(READER_JUMP_EVENT, noteReaderInput);
    const observer = "ResizeObserver" in globalThis ? new ResizeObserver(restoreScroll) : null;
    observer?.observe(el);
    if (content.current) observer?.observe(content.current);
    // questions sit below the conversation, so opening one doesn't resize it
    if (cardsHost) observer?.observe(cardsHost);
    if (switchHost) observer?.observe(switchHost);
    return () => {
      window.removeEventListener("resize", restoreScroll);
      el.removeEventListener(READER_JUMP_EVENT, noteReaderInput);
      observer?.disconnect();
    };
  }, [chatVisible, noteReaderInput, restoreScroll, cardsHost, switchHost]);
  const showCard = useCallback((card: HTMLElement) => {
    if (readingTop.current === null) restoreScroll();
    else card.scrollIntoView?.({ block: "nearest" });
  }, [restoreScroll]);
  useLayoutEffect(() => {
    if (v2) restoreScroll();
  }, [v2, restoreScroll, scope, chat.turns.length, echoes.length]);
  const jumpToLatest = useCallback(() => {
    remember(null);
    if (v2) restoreScroll();
    else foot.current?.scrollIntoView({ behavior: "smooth" });
  }, [remember, restoreScroll, v2]);
  // #19157: messages that are there and none in view. One line each time it begins.
  const wasBlank = useRef(false);
  useEffect(() => {
    if (!v2 || !chatVisible) return;
    const frame = requestAnimationFrame(() => {
      const found = transcript.current && blankList(transcript.current, visible.turns.length);
      if (found && !wasBlank.current) void invokeFn("app_log", { line: `chat blank ${project}: ${found} pinned=${readingTop.current === null}` }).catch(() => {});
      wasBlank.current = !!found;
    });
    return () => cancelAnimationFrame(frame);
  }, [v2, chatVisible, visible.turns, liveAsks, project, invokeFn]);
  // The decision cursor: updated synchronously where the state is updated asynchronously, so two
  // arrivals in one tick still see the cursor the first one left.
  const seenRef = useRef(0);
  const syncRef = useRef<() => Promise<void>>(() => Promise.resolve());
  // The project this panel mounted on (#5509 W1) — lets the [project] effect tell a real switch
  // (a new episode, dismissals cleared) from the mount it must leave alone.
  const prevProject = useRef(project);
  const autoHandoffKey = useRef<string | null>(null);

  useEffect(() => {
    // A DIFFERENT project's session is a different episode (#5509 W1): a dismissal must not
    // travel across projects. Mount is not a switch — the persisted dismissal was recorded for
    // the project this panel opened on, so it survives restarts.
    const switched = prevProject.current !== project;
    prevProject.current = project;
    if (switched) { setDismissedAt(null); saveDismissedAt(null); }
    setBannerArmedAt(null); setHandoffError(null); autoHandoffKey.current = null;
    setLiveAsks({}); seenRef.current = 0; setError(null);
    // A new mount/switch owes nothing to the last episode's seq clock (#6146) — reset the
    // arbiter before the first commit of this episode so an in-flight commit from the PREVIOUS
    // project can never be mistaken for a newer one here.
    arbiterRef.current = initialArbiterState;
    seqRef.current = 0;
    commitStatus("seed", nextSeq(), "unknown");
    setHandoffConfirm(false);
    setActive(null);
    setPending("");
    setModelSource("unknown");
    setCcSuggestion(null);
    setRetry(null);
    setActiveSuggestion(null);
  }, [project, sessionId, machine, seat, revision]);

  // Discovery is only a hint. Never give a raw surface to the composer, even
  // briefly while the new watch is being established.
  useEffect(() => {
    if (history) return;
    let alive = true;
    const lookup = machine || seat !== "orchestrator"
      ? surfaceFor(project, seat, machine).then(location => location.machine ? null : location.surface)
      : paneOf(project).then(row => row?.surface ?? null);
    lookup.catch(() => null).then(pane => {
      if (alive) setDiscovery({ scope, pane });
    });
    return () => { alive = false; };
  }, [history, project, seat, machine, scope, paneOf]);

  // The hook sidecar is the live authority for a pending question (#6533). Subscribe BEFORE
  // asking Rust to watch: ask_watch replays files already present, which is how a cold Chat tab
  // receives an ask that opened while another lens was visible.
  useEffect(() => {
    if (history) return;
    let alive = true;
    let off: (() => void) | null = null;
    const listener = listenFn<OrchAsk>("orch-ask", event => {
      const ask = event.payload;
      const session = ask.session_id;
      const bound = watchRef.current?.binding;
      if (!alive || ask.project !== project || (bound && bound.sessionId !== session)) return;
      void invokeFn("app_log", {
        line: `ask event in webview session=${session} open=${ask.open} visible=${ask.visible} tool=${ask.tool_use_id ?? "null"} ts=${Date.now()}`,
      }).catch(() => {});
      // One sidecar per session. A replay can cross a newer open, and a close
      // belongs to the tool and hook timestamp it names.
      setLiveAsks(current => {
        const previous = current[session];
        if (ask.open) {
          if (previous && previous.ts > ask.ts) return current;
          return { ...current, [session]: ask };
        }
        if (!previous || askKey(previous) !== askKey(ask) || previous.ts !== ask.ts) return current;
        const next = { ...current };
        delete next[session];
        return next;
      });
    });
    listener.then(unlisten => {
      if (!alive) { unlisten(); return; }
      off = unlisten;
      const watch = invokeFn("ask_watch");
      setAskReady(scope);
      watch.catch(error => setError(String(error)));
    }).catch(error => setError(String(error)));
    return () => {
      alive = false;
      off?.();
    };
  }, [history, project, scope, invokeFn, listenFn]);

  // #6094: sync() can be asked for concurrently from several independent sources (mount, gap
  // checks, cursor-mismatch resync, handoff restart) that don't know about each other, and a slow
  // decode round trip let two stale-cursor calls retrigger each other forever. One fetch in flight
  // per watch: a call that arrives mid-flight marks `pending` and returns; completion picks it up.
  const syncBusyRef = useRef<ChatWatchResult | null>(null);
  const syncPendingRef = useRef(false);
  /** Fetch everything past the cursor and fold it in. This is the backfill, the mismatch repair
   *  and the post-send refresh — one path, so they cannot disagree. */
  const sync = useCallback((): Promise<void> => {
    const watch = watchRef.current;
    if (!watch || (!history && !watch.binding)) return Promise.resolve();
    if (syncBusyRef.current === watch) {
      syncPendingRef.current = true;
      return Promise.resolve();
    }
    syncBusyRef.current = watch;
    syncPendingRef.current = false;
    const after = seenRef.current;
    return invokeFn<string>("orchestrator_chat", {
      project, after, sessionId: sessionId ?? watch.binding?.sessionId,
      generation: history ? null : watch.generation,
    })
      .then(raw => {
        if (watchRef.current !== watch) return;
        // JSON.parse's `any` flows into the tuple without a cast — Rust owns validation, the
        // same boundary herdr.ts documents for herdr_seats().
        const b: Backfill = JSON.parse(raw);
        const m = b[3];
        if (m.model) {
          // A reported model outranks a dispatch: the session has spoken, so the guess retires.
          setModelSource("reported");
          setPending(p => (p === m.model ? "" : p));
        }
        if (b[2] < after) {
          // The transcript went BACKWARD — shorter than where we are. That is a handoff having
          // swapped in a new file; rows 0..b[2] are the conversation now, so restart from the
          // top as a continuation rather than skipping the new session entirely.
          seenRef.current = 0;
          setChat(s => applySessionChanged(s));
          // The new session's window is a new episode (#5509 W1) — a dismissal said to the OLD
          // context must not muzzle the offer when the new one fills up too.
          setDismissedAt(null); saveDismissedAt(null);
          syncRef.current();
          return;
        }
        // A push may have advanced the cursor while this snapshot was in flight.
        // Resume at the new cursor so overlapping reads cannot drop live rows.
        if (seenRef.current !== after) {
          if (b[2] > seenRef.current) syncRef.current();
          return;
        }
        seenRef.current = b[2];
        setChat(s => applyBackfill(s, b, after));
        setBackfilled(scope);
        setError(null);
      })
      .catch(e => { if (watchRef.current === watch) setError(String(e)); })
      .finally(() => {
        if (syncBusyRef.current !== watch) return;
        syncBusyRef.current = null;
        if (syncPendingRef.current) {
          syncPendingRef.current = false;
          void syncRef.current();
        }
      });
  }, [project, sessionId, history, invokeFn, setChat, scope]);
  syncRef.current = sync;

  const seedStatus = useCallback((watch: ChatWatchResult) => {
    const seq = nextSeq();
    invokeFn<string>("orchestrator_status", { project, generation: watch.generation })
      .then(st => { if (watchRef.current === watch && st) commitStatus("seed", seq, st); })
      .catch(() => {});
  }, [project, invokeFn, commitStatus, nextSeq]);

  useEffect(() => {
    if (!history && (askReady !== scope || surface === undefined)) return;
    let alive = true;
    const offs: Array<() => void> = [];
    let badFrames = 0;
    setStreamed(false);
    // #6094: cleanup must echo THIS instance's own generation back to chat_unwatch, never a
    // snapshot taken too early. A ref read synchronously at cleanup can still be undefined while
    // a Rust-side watcher for this instance already exists, sending chat_unwatch's generation-less
    // fallback (#6113), which can kill a DIFFERENT, later mount's live watcher under the same key.
    let resolveGeneration: (g: number | undefined) => void = () => {};
    const generationPromise = new Promise<number | undefined>(resolve => { resolveGeneration = resolve; });
    let retry: ReturnType<typeof setTimeout> | undefined;
    const subscribe = async <T,>(event: string, receive: (payload: T, watch: ChatWatchResult) => void) => {
      const off = await listenFn<T>(event, async ev => {
        const generation = await generationPromise;
        const watch = watchRef.current;
        if (alive && watch && watch.generation === generation) receive(ev.payload, watch);
      });
      if (alive) offs.push(off);
      else off();
    };
    void (async () => {
      try {
        // #6146: the "orch-status" listener must be registered, and its registration awaited,
        // BEFORE chat_watch is invoked. chat_watch spawns the Rust status watcher thread, which
        // can emit its first frame within microseconds of returning; a listener wired up after
        // would miss it (same race fixed for LSP's TauriMessageReader). The re-seed below is the belt.
        if (!history) {
          await subscribe<OrchStatusRaw>("orch-status", (payload, watch) => {
            try {
              // SAFETY: payload comes from our own Rust emitter (orch-status); both fields are
              // re-checked before use and a malformed payload falls through the guard or catch.
              // Tauri hands the listener the emitted struct as an OBJECT, never a JSON string
              // (only tests ever sent a string, #6094): decodeOrchStatus must parse an object.
              const p = decodeOrchStatus(payload);
              if (p.project === project && p.status) {
                if (p.generation !== watch.generation || (p.pane && p.pane !== watch.binding?.pane)) return;
                commitStatus("push", nextSeq(), p.status);
                // Claude Code's suggestion rides the same payload (#11649); every payload restates
                // it, so a working/none status or a screen without ghost text clears it.
                setCcSuggestion(p.suggestion);
                setRetry(p.retry);
              } else {
                void invokeFn("app_log", {
                  line: `chat orch-status received but did not match: expected project=${project}, got project=${p.project} status=${p.status}`,
                }).catch(() => {});
              }
            } catch (e) {
              void invokeFn("app_log", {
                line: `chat orch-status FAILED to parse: project=${project} raw=${payload} error=${e instanceof Error ? e.message : String(e)}`,
              }).catch(() => {});
            }
          });
        }
        await subscribe<WatchFrame<RowsPayload> | string>("chat-rows", (payload, watch) => {
          try {
            const p = watchFrame<WatchFrame<RowsPayload>>(payload);
            if (p.project !== project || p.generation !== watch.generation ||
                p.sessionId !== (sessionId ?? watch.binding?.sessionId)) return;
            // #5993 — the transcript says a turn ended. Re-seed the pushed status ONCE (never a
            // polling loop): the stream can freeze on `working`, and a frozen gate must not
            // outlive the batch that proves the turn is over. Fires even when the batch misses
            // the cursor — the resync heals rows, not the gate. History views keep "ended".
            if (p.turn_ended && !history) seedStatus(watch);
            badFrames = 0;
            // Something was said, so it got through. The next look at the screen comes seconds later.
            if (p.turns.some(t => t.role === "assistant" || (t.role === "user" && !t.queued))) setRetry(null);
            if (p.after !== seenRef.current) { syncRef.current(); return; }
            seenRef.current = p.total ?? p.after + p.turns.length;
            setChat(s => applyRows(s, p).state);
          } catch {
            // Three bad frames in a row means the payload is not the shape we decode — say so by
            // falling back to polling rather than dying silently.
            if (++badFrames >= 3) setStreamed(false);
          }
        });
        await subscribe<WatchFrame<SessionPayload> | string>("chat-session-changed", (payload, watch) => {
          try {
            const p = watchFrame<WatchFrame<SessionPayload>>(payload);
            if (history || p.project !== project || p.generation !== watch.generation ||
                p.sessionId !== watch.binding?.sessionId) return;
            invalidateTranscript();
            watchRef.current = null;
            setActive(null);
            setRetry(null);
            seenRef.current = 0;
            setDismissedAt(null); saveDismissedAt(null);
            rebind(n => n + 1);
          } catch { if (++badFrames >= 3) setStreamed(false); }
        });
        if (!alive) { resolveGeneration(undefined); return; }
        const watch = await invokeFn<ChatWatchResult>("chat_watch", { project, seat, machine, sessionId: sessionId ?? null });
        resolveGeneration(watch.generation);
        if (!alive) return;
        const b = watch.binding;
        if (!history && (!Number.isSafeInteger(watch.generation) || watch.generation <= 0 ||
            !b || b.project !== project || b.seat !== seat || !b.machine ||
            !b.worktree || !b.sessionId || !b.pane || (surface && b.pane !== surface))) {
          throw new Error("Cannot verify this Chat session");
        }
        const boundSession = sessionId ?? b?.sessionId;
        if (boundSession) seenRef.current = bindTranscript(boundSession).seen;
        watchRef.current = watch;
        setActive(watch);
        setUnreached(null);
        if (unreachedWhy.current) void invokeFn("app_log", { line: `chat reached ${project} again: session=${boundSession} generation=${watch.generation}` }).catch(() => {});
        unreachedWhy.current = "";
        setStreamed(true);
        if (!history) seedStatus(watch);
        void sync();
        if (!history && !surface) retry = setTimeout(() => rebind(n => n + 1), 5_000);
      } catch (reason) {
        resolveGeneration(undefined);
        if (!alive) return;
        if (history) {
          watchRef.current = { current: 0, generation: 0, binding: null };
          void sync();
        } else {
          const why = reason instanceof Error ? reason.message : String(reason);
          setUnreached(known => known?.project === project && known.why === why && known.pane === surface ? known : { project, pane: surface ?? null, why });
          // One line for each reason, not one every two seconds.
          const trace = `chat unreached ${project}: seat=${seat} pane=${surface ?? "none"} reason=${why}`;
          if (unreachedWhy.current !== trace) void invokeFn("app_log", { line: trace }).catch(() => {});
          unreachedWhy.current = trace;
          retry = setTimeout(() => rebind(n => n + 1), 2_000);
        }
      }
    })();
    return () => {
      alive = false;
      watchRef.current = null;
      clearTimeout(retry);
      for (const off of offs) off();
      // Echo back the generation THIS instance's OWN chat_watch resolved to (#6113, #6094),
      // awaited, never read from the ref synchronously: a mount torn down early must still learn
      // its true generation before unwatching, or it sends the generation-less fallback and can
      // kill a DIFFERENT, later mount's live watcher instead of its own.
      void generationPromise.then(generation => {
        if (generation !== undefined) invokeFn("chat_unwatch", { project, seat, sessionId: sessionId ?? null, generation }).catch(() => {});
      });
    };
  }, [project, sessionId, seat, machine, surface, revision, sync, history, askReady, scope, commitStatus, nextSeq, invokeFn, listenFn, seedStatus, bindTranscript, invalidateTranscript]);

  // The poll transport: runs until the watcher takes over, and again if it ever gives up.
  useEffect(() => {
    if (streamed) return;
    const iv = setInterval(sync, 2_000);
    return () => clearInterval(iv);
  }, [streamed, sync]);

  // Status is PUSHED (Phase 3): backend emits on every lifecycle change via the chat_watch
  // subscription (#6146). The watch seeds on registration. This effect owns a
  // bounded re-seed at RESEED_DELAYS_MS offsets while status is still closed ("none"/"unknown"),
  // guarding against a seed landing after a push already arrived. Finite, never a polling loop.
  useEffect(() => {
    if (history) { commitStatus("seed", nextSeq(), "ended"); return; }
    if (!active || watchRef.current !== active) return;
    const timers = RESEED_DELAYS_MS.map(ms => setTimeout(() => {
      if (watchRef.current === active && needsReseed(arbiterRef.current.value)) seedStatus(active);
    }, ms));
    return () => { for (const t of timers) clearTimeout(t); };
  }, [history, active, commitStatus, nextSeq, seedStatus]);
  // #6697 — new turns pull the view down ONLY while it already sits at the foot; scrolled up, the
  // operator keeps reading where they are and the jump button lights its "more below" dot.
  useEffect(() => {
    const spoken = chat.turns.filter(t => t.blocks.some(b => b.kind === "text")).length;
    const added = Math.max(0, spoken - spokenSeen.current);
    spokenSeen.current = spoken;
    // Cached turns can precede the current session's backfill on a project return.
    // Establish the unread baseline only once that backfill has reached the view.
    if (restoring.current) {
      if (backfilled === scope) restoring.current = false;
      return;
    }
    if (readingTop.current === null) {
      if (!v2) foot.current?.scrollIntoView({ behavior: "smooth" });
    } else if (chat.turns.length) {
      setUnseen(true);
      if (added) setUnseenCount(n => n + added);
    }
  }, [chat.turns.length, echoes.length, v2, backfilled, scope]);

  const working = status === "working";
  useEffect(() => {
    if (!history && status === "idle") clearQueuedEchoes(project, target);
  }, [history, status, project, target]);

  // #6201: during the idle gate the session's own startup makes status read "working" for a
  // silent stretch, which reads as idle-with-nothing-to-do. So while a wake runs, its truth
  // REPLACES the ticker; when the chain lands, the outcome shows for the same few seconds the
  // sidebar row gives it, then the ticker returns.
  const startupTrust = useStartupTrust(project, invokeFn, listenFn);
  const [wakeNote, setWakeNote] = useState<{ kind: "pending" | "outcome"; text: string } | null>(null);
  useEffect(() => {
    if (history) return;
    let alive = true;
    let fade: ReturnType<typeof setTimeout> | undefined;
    const armFade = () => {
      if (fade) clearTimeout(fade);
      fade = setTimeout(() => { fade = undefined; if (alive) setWakeNote(null); }, WAKE_OUTCOME_MS);
    };
    const drop = () => { if (fade) { clearTimeout(fade); fade = undefined; } };
    setWakeNote(null);
    drop();
    // A window opened mid-wake reads the mount-time mark; events keep it current afterwards.
    invokeFn<string[]>("wake_in_progress").then(ps => {
      if (alive && (ps ?? []).includes(project)) setWakeNote({ kind: "pending", text: WAKE_PENDING_LINE });
    }).catch(() => {});
    const un = listenFn<WakeProgress>(WAKE_PROGRESS_EVENT, e => {
      if (!alive || e.payload.project !== project) return;
      const note = wakeProgressText(e.payload.phase, e.payload.detail);
      if (e.payload.phase === "ended") {
        setWakeNote(prev => prev?.text.includes("Orchestrator start cancelled") ? prev : null);
      } else setWakeNote(note);
      if (note?.kind === "outcome") armFade();
      else drop();
    });
    return () => { alive = false; drop(); void un.then(f => f()); };
  }, [history, project, invokeFn, listenFn]);

  // A result closes an ask even when the closing hook was omitted. Only compare
  // against the bound session's results, since tool ids are local to a session.
  const showPrompts = useSyncExternalStore(watchTerminalPrompts, terminalPromptsEnabled);
  const offer = !history && target && binding ? liveAsks[binding.sessionId] : null;
  const nativeAnswers = !binding?.agent || binding.agent === "claude";
  const pendingAsk = offer && offer.project === project && (nativeAnswers || offer.kind === "relay_ask") && !transcriptAnswered(offer, chat) ? offer : null;
  const blocked = status === "blocked";
  const busAsk = pendingAsk?.kind === "relay_ask";
  const locked = blocked || !!(pendingAsk && !busAsk && !pendingAsk.dialog);
  const live = useLiveAsk(showPrompts || busAsk ? pendingAsk : null, binding?.pane, invokeFn);
  const activeLiveAsk = live?.dialog ? null : live;
  // #17577: the operator's open asks ride the bus, and the card that answers them replaces the
  // sidecar's bare copy of the same question rather than printing beside it.
  const openAsks = useOpenAsks(project);
  // #17760: an answer typed in the chat folds the questions asked before it.
  const wroteAt = useMemo(() => personWroteAt(chat.turns), [chat.turns]);
  const askWaits = seat === "orchestrator" && !machine && openAsks.some(ask => !mayBeSettled(ask.ts, wroteAt));
  const bareAsk = busAsk ? activeLiveAsk?.questions[0]?.question : undefined;
  const sidecarCovered = bareAsk !== undefined && sidecarAskCovered(openAsks, bareAsk);
  const permission = blocked && live?.dialog?.kind === "permission" ? live : null;
  const [snapshot, setSnapshot] = useState<{ source: LiveAsk; offer: LiveAsk } | null>(null);
  useEffect(() => {
    if (!permission?.target || !active) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = (remaining: number) => {
      invokeFn<TerminalDialog["options"]>("chat_permission_options", {
        generation: active.generation, sessionId: permission.session_id,
      }).then(options => {
        if (alive && permission.dialog && options?.length) {
          setSnapshot({ source: permission, offer: { ...permission, dialog: { ...permission.dialog, options } } });
        }
      }).catch(() => {
        // The hook may beat the first paint. Leave only Open Terminal on an unreadable screen.
        if (alive && remaining) timer = setTimeout(() => read(remaining - 1), 300);
      });
    };
    read(4);
    return () => { alive = false; clearTimeout(timer); };
  }, [permission, active, invokeFn]);
  const offered = permission ? (snapshot?.source === permission ? snapshot.offer : null) : live;
  const dialog = blocked ? offered?.dialog : undefined;
  const showTerminal = !!target && !history && locked && (!activeLiveAsk || busAsk);
  const unknown = showTerminal && blocked && showPrompts && !dialog && !permission;
  const currentOffer = useRef<LiveAsk | null>(null);
  currentOffer.current = !busAsk && (!live?.dialog || blocked) ? offered : null;
  const [preview, setPreview] = useState("");
  useEffect(() => {
    setPreview("");
    if (!unknown || !active || !binding) return;
    let reading = true;
    // A Claude permission prompt that lives only in the terminal is offered with its real choices (#16346).
    invokeFn("chat_terminal_dialog", { generation: active.generation, sessionId: binding.sessionId }).catch(() => {});
    invokeFn<string>("chat_prompt_screen", { generation: active.generation, sessionId: binding.sessionId })
      .then(text => { if (reading) setPreview(text); })
      .catch(() => { /* Open Terminal remains available if the read fails. */ });
    return () => { reading = false; };
  }, [unknown, active, binding, invokeFn]);
  useEffect(() => {
    if (readingTop.current !== null || !(live || showTerminal || openAsks.length)) return;
    if (v2) restoreScroll();
    else foot.current?.scrollIntoView({ behavior: "smooth" });
  }, [live, showTerminal, openAsks.length, preview, v2, restoreScroll]);
  const openAsk: OpenQuestion | null = activeLiveAsk
    ? { tool_id: activeLiveAsk.tool_use_id ?? askKey(activeLiveAsk), questions: activeLiveAsk.questions }
    : null;
  // Suggested-reply chips (#5929): the most recent orchestrator ask since the last user turn,
  // capped at three, purely derived (suggestions.ts), live only while composer is empty. An
  // open AskUserQuestion (#6094) wins over prose: reading only `kind === "text"` blocks missed a
  // tool-shaped ask and produced zero chips (#5993), so structured options are read too.
  const [composerDraft, setComposerDraft] = useState("");
  const [chipsDismissed, setChipsDismissed] = useState(false);
  const orchestratorTexts = useMemo(() => {
    const out: string[] = [];
    for (const t of [...chat.turns].reverse()) {
      if (t.role === "user") break;
      if (t.role === "assistant") {
        out.push(t.blocks.filter(b => b.kind === "text").map(b => b.text).join("\n"));
      }
    }
    return out;
  }, [chat.turns]);
  // A chip answers one question; with several open the card's own Submit sends them all.
  const askQuestion = openAsk?.questions.length === 1 ? openAsk.questions[0] : null;
  // #7776: the declaration wins, and prose is parsed only when the turn declared nothing. An
  // older sidecar without `ask` still declares through its first question.
  const declared: DeclaredAsk | null = useMemo(
    () => activeLiveAsk?.ask ?? (askQuestion ? declaredFromQuestion(askQuestion) : null),
    [activeLiveAsk, askQuestion],
  );
  // #11649 — Claude Code's own suggested next prompt (pushed on orch-status while the pane is idle
  // and its screen shows one) is the FIRST chip, and while it exists the prose guesses stand down.
  const chosen = useMemo(() => selectChips({
    history, working, draft: composerDraft, declared,
    ccSuggestion: sessionId ? null : ccSuggestion, turnTextsNewestFirst: orchestratorTexts,
  }), [history, working, composerDraft, declared, ccSuggestion, sessionId, orchestratorTexts]);
  const suggestions = chosen.chips;
  const ccChip = suggestions.find(c => c.cc)?.text ?? null;
  // #6702 — the row reads with its question: the declared one, or the prose ask the chips were
  // read from. Claude Code's own suggestion leads the row under its own name.
  const chipLeadIn = useMemo(
    () => declared ? trimAsk(declared.question) : ccChip ? CC_LEAD_IN : askLeadIn(suggestions),
    [declared, ccChip, suggestions],
  );
  const lastSpeechRole = [...chat.turns].reverse().find(t => t.role === "user" || t.role === "assistant")?.role ?? null;
  // A declared ask is fresher than the transcript, which flushes at the turn's end (#6533), so
  // it counts as the turn having asked before the asking turn lands.
  const turnAsked = declared !== null || lastSpeechRole === "assistant";
  const chipsVisible =
    (!locked || (activeLiveAsk?.visible && !busAsk)) && !hasSeveralQuestions(openAsk) &&
    !history && !!target && !working && suggestions.length > 0 &&
    // The question card carries its own answers; a second row of the same ones reads as another question.
    !askWaits && (turnAsked || ccChip !== null) && !composerDraft.trim() && !chipsDismissed;
  useEffect(() => { setChipsDismissed(false); }, [orchestratorTexts, ccChip]);
  // #5993: whenever the chip row should show but is hidden, one line traces the first gate
  // input (in gate order) that failed, deduped on reason plus turn tail. #7776: the
  // empty-extractor line and the rendered line carry a running tally, so the hidden-by-empty
  // share can be re-measured from app-trace.log.
  const chipTraceRef = useRef("");
  const chipTally = useRef({ rendered: 0, empty: 0 });
  const chipTarget = activeLiveAsk?.target ?? target;
  const chipTail = (orchestratorTexts[0] ?? "").replace(/\s+/g, " ").trim().slice(-80);
  useEffect(() => {
    if (history || chipsVisible || !turnAsked) return;
    const blocker =
      !chipTarget ? "no target" :
      working ? "working" :
      suggestions.length === 0 ? (declared ? "declared without options" : "suggestions.length===0") :
      askWaits ? "question card" : composerDraft.trim() ? "composerDraft non-empty" : "chipsDismissed";
    const line = `chat chips ${project}: hidden by ${blocker}${blocker === "suggestions.length===0" ? ` (last turn ends: "${chipTail}")` : ""}`;
    if (chipTraceRef.current === line) return;
    chipTraceRef.current = line;
    if (blocker !== "suggestions.length===0") {
      invokeFn("app_log", { line }).catch(() => {});
      return;
    }
    chipTally.current.empty += 1;
    const tally = chipTally.current;
    invokeFn("app_log", { line: `${line} tally rendered=${tally.rendered} empty=${tally.empty}` }).catch(() => {});
  }, [history, chipsVisible, turnAsked, chipTarget, working, suggestions, declared, askWaits, composerDraft, chipTail, project, invokeFn]);
  const chipSource = chosen.source;
  const chipSet = chipsVisible ? `${chipSource}:${suggestions.map(s => s.text).join("\u0000")}` : "";
  useEffect(() => {
    if (!chipSet || chipTraceRef.current === chipSet) return;
    chipTraceRef.current = chipSet;
    chipTally.current.rendered += 1;
    const tally = chipTally.current;
    invokeFn("app_log", {
      line: `chat chips ${project}: rendered source=${chipSource} n=${suggestions.length} tally rendered=${tally.rendered} empty=${tally.empty}`,
    }).catch(() => {});
  }, [chipSet, chipSource, suggestions.length, project, invokeFn]);
  useEffect(() => {
    if (!chipsVisible) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setChipsDismissed(true); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [chipsVisible]);
  // #5608, #18736 — the turn's clock runs from the turn's first transcript row. Where that is not
  // known, for other agents, from the moment this panel saw the flip into working.
  const [turnSeenAt, setTurnSeenAt] = useState<number | null>(null);
  useEffect(() => { setTurnSeenAt(working ? Date.now() : null); }, [working, project, target]);
  const [idleAt, setIdleAt] = useState<number | null>(null);
  useEffect(() => { setIdleAt(null); }, [project, target]);
  useEffect(() => { if (status === "idle" || status === "done") setIdleAt(Date.now()); }, [status]);
  const startedAt = turnStart(chat.meta.turnStarted, idleAt, turnSeenAt);
  const workedMs = Math.max(0, Date.now() - (startedAt ?? Date.now()));
  const [, tickNow] = useState(0);
  useEffect(() => {
    if (!working) return;
    const iv = setInterval(() => tickNow(n => n + 1), 1000);
    return () => clearInterval(iv);
  }, [working]);
  const waitsFor = working && retry
    ? retryText(retry, chat.turns.some(t => t.queued) || echoes.some(e => e.queued && e.outcome !== "failed")) : null;
  const ticker = waitsFor ?? tickerText(status, startedAt != null ? workedMs : null,
    lastToolLabel(chat.turns), chat.meta.context.tokens);
  const notice = !history && !working && status !== "blocked" ? gaveUp(chat.turns) : null;
  const stopped = notice?.gave_up;
  // One click sends one "continue" for one notice; a new notice offers it again.
  const [triedAfter, setTriedAfter] = useState<Turn | null>(null);
  const tryAgain = () => {
    if (!target || !notice || triedAfter === notice) return;
    setTriedAfter(notice);
    void sendEcho("continue", project, target, userTexts, () => invokeFn("pane_send", { target, text: "continue" })).then(sync);
  };
  const liveness = !history && surface && !target
    ? { live: false, why: "Waiting to verify the session in this pane" }
    : sessionLiveness(status, target);
  const answering = useRef<LiveAsk | null>(null);
  const answerAsk = useCallback(async (ask: LiveAsk, pick: PromptPick) => {
    if (!input || !target || !ask.visible || !ask.target || ask.target !== binding?.pane ||
        !active || watchRef.current !== active || ask.session_id !== binding.sessionId) {
      throw new Error("No pane hosts this session — answer it in its terminal.");
    }
    if (answering.current === ask) return;
    answering.current = ask;
    const clickedAt = Date.now();
    void invokeFn("app_log", {
      line: `ask answer clicked session=${ask.session_id} tool=${ask.tool_use_id ?? "null"} ts=${clickedAt}`,
    }).catch(() => {});
    try {
      await input.run(() => {
        if (currentOffer.current !== ask || watchRef.current !== active) {
          const current = currentOffer.current;
          const watch = watchRef.current;
          const reason = watch !== active ? "chat-watch" : "chat-offer";
          void invokeFn("app_log", {
            line: `ask stale reason=${reason} stage=input-queue session=${ask.session_id} tool=${ask.tool_use_id}` +
              ` generation=${active.generation} current_generation=${watch?.generation ?? "none"}` +
              ` request_ts=${ask.ts} current_ts=${current?.ts ?? "none"} current_tool=${current?.tool_use_id ?? "none"}` +
              ` offer_changed=${current !== ask} status=${arbiterRef.current.value} visible=${ask.visible}` +
              ` kind=${ask.kind ?? "legacy"} screen=unread sidecar=unread`,
          }).catch(() => {});
          throw new Error(STALE_PROMPT);
        }
        return deps.answerAtSession({
          generation: active.generation, sessionId: ask.session_id, project, toolId: ask.tool_use_id,
          ts: ask.ts, questions: ask.questions, dialog: ask.dialog, ...pick,
        });
      });
      const resolvedAt = Date.now();
      void invokeFn("app_log", {
        line: `ask answer resolved session=${ask.session_id} tool=${ask.tool_use_id ?? "null"} ts=${resolvedAt}`,
      }).catch(() => {});
      sync();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void invokeFn("app_log", {
        line: `ask answer rejected session=${ask.session_id} tool=${ask.tool_use_id ?? "null"} ts=${Date.now()} error=${message}`,
      }).catch(() => {});
      if (answering.current === ask) answering.current = null;
      if (message === STALE_PROMPT && watchRef.current === active && onOpenTerminal) {
        const other = "answers" in pick ? pick.answers.map(a => a.other).filter(Boolean).join("\n") : "";
        if (other) void navigator.clipboard?.writeText(other).catch(() => {});
        revealTerminalPrompt(project, ask.target);
        onOpenTerminal();
        return;
      }
      throw error;
    }
  }, [deps, invokeFn, project, sync, active, binding, target, input, onOpenTerminal]);
  const side = dock === "right";
  const hosted = dock === "pane";

  /** Resize by dragging the panel's inner edge (#5522). The panel anchors to the window's far
   *  side, so size = anchored edge minus pointer position: pulling away from content grows it.
   *  Clamped on every move to the panel's sane range; persisted once, on release. */
  const startDrag = (e: RPointerEvent<HTMLDivElement>) => {
    const anchored = root.current?.getBoundingClientRect();
    if (!anchored) return;
    e.preventDefault();
    const axis: "width" | "height" = side ? "width" : "height";
    const sizeAt = (ev: PointerEvent) =>
      clampPanel(axis === "width" ? anchored.right - ev.clientX : anchored.bottom - ev.clientY, axis);
    const move = (ev: PointerEvent) => setPanel(p => ({ ...p, [axis]: sizeAt(ev) }));
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.style.cursor = "";
      const px = sizeAt(ev);
      setPanel(p => ({ ...p, [axis]: px }));
      savePanelSize(axis, px);
    };
    document.body.style.cursor = side ? "col-resize" : "row-resize";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const pickFont = (s: FontStep) => { setFontStep(s); saveFontStep(s); };
  const toggleTray = () => { const open = !trayOpen; setTrayOpen(open); saveTrayOpen(open); };

  /** "Keep going" parks the offer at the frac it was said at (#5509 W1) — persisted, so neither
   *  a restart nor a rerender re-asks an answered question; bannerVisible re-offers once context
   *  has grown one more episode-step. */
  const keepGoing = () => {
    const at = chat.meta.context.frac;
    if (at === null) return;
    setDismissedAt(at);
    saveDismissedAt(at);
    setBannerArmedAt(null);
    autoHandoffKey.current = null;
  };

  const addDivider = useCallback((text: string) => {
    setChat(s => ({
      ...s,
      turns: [...s.turns, { role: "system", blocks: [{ kind: "divider", text }] }],
    }));
  }, [setChat]);

  // reason values are the CONTRACT with lib.rs HANDOFF_REASONS ("clicked"|"countdown"|
  // "unattended") — the rust side REJECTS anything else, so a rename here is a broken banner,
  // not a cosmetic choice. Caught live at integration: the seats shipped "button"/"long-run"
  // and every hand-off would have errored at the seam.
  const startHandoff = useCallback((reason: "clicked" | "countdown") => {
    if (handoffBusy || !target || !active || watchRef.current !== active || seat !== "orchestrator") return;
    setHandoffBusy(true);
    setHandoffError(null);
    if (reason === "countdown") addDivider("handoff countdown expired - handing off now");
    invokeFn<string>("handoff_now", { project, reason })
      .catch(e => setHandoffError(String(e)))
      .finally(() => setHandoffBusy(false));
  }, [addDivider, handoffBusy, project, target, active, seat, invokeFn]);

  // #6668: the offer (banner, countdown, unattended auto-fire) needs a LIVE agent in the pane,
  // the same liveness the composer gates on. A gauge is a property of a transcript; a handoff
  // is an act on a session. No session, no offer, and the withheld gauge is traced once per
  // status so a bad read reads itself.
  const gaugeOver = seat === "orchestrator" && !history && bannerVisible(chat.meta.context.frac, dismissedAt);
  const bannerOffered = gaugeOver && liveness.live;
  const withheldKey = useRef<string | null>(null);
  useEffect(() => {
    if (!gaugeOver || liveness.live) { withheldKey.current = null; return; }
    const key = `${project}:${status}`;
    if (withheldKey.current === key) return;
    withheldKey.current = key;
    invokeFn("app_log", {
      line: `chat handoff gauge ${project}: frac=${(chat.meta.context.frac ?? 0).toFixed(2)} past the threshold but no live agent in the pane (status=${status}) — banner withheld, no chain`,
    }).catch(() => {});
  }, [gaugeOver, liveness.live, project, status, chat.meta.context.frac, invokeFn]);
  useEffect(() => {
    if (!bannerOffered || longRun) { setBannerArmedAt(null); return; }
    setBannerArmedAt(at => at ?? Date.now());
  }, [bannerOffered, longRun]);
  useEffect(() => {
    if (!bannerOffered || longRun) return;
    setBannerNow(Date.now());
    const iv = setInterval(() => setBannerNow(Date.now()), 250);
    return () => clearInterval(iv);
  }, [bannerOffered, longRun]);
  const countdown = bannerCountdown(chat.meta.context.frac, bannerArmedAt, bannerNow);
  useEffect(() => {
    if (!countdown.expired) return;
    const key = `${project}:countdown:${bannerArmedAt ?? 0}`;
    if (autoHandoffKey.current === key) return;
    autoHandoffKey.current = key;
    startHandoff("countdown");
  }, [bannerArmedAt, countdown.expired, project, startHandoff]);
  // Unattended handoffs are owned by the Rust app watcher, including off-screen projects.

  // CSS custom properties have no key in React's CSSProperties, so the variable is declared as
  // part of the object's own type — an intersection, not an assertion: every key is checked.
  const rootStyle: CSSProperties & Record<"--chat-scale", string> = {
    "--chat-scale": String(fontScale(fontStep)),
  };
  // hosted in the pane: the pane owns both dimensions, so neither is set here
  if (!hosted && side) rootStyle.width = `${panel.width ?? 420}px`;
  if (!hosted && !side) rootStyle.height = `${panel.height ?? 340}px`;

  // #14084: the prompt timeline reads the turns as rendered, so its per-prompt changed-files
  // answer is computed on the same grouped list the transcript below draws.
  const grouped = v2 ? [] : group(visible.turns);
  const changed = changedFiles(grouped);
  // #14250: each prompt's reply line and worked time, on the same grouped list.
  const facts = promptFacts(grouped);

  // #18959: the messages between this chat's agent and the others, by time beside the turns.
  const between = useAgentTalk(project, memoryProject !== null);
  const talkMode = useChatTalk(project), helpers = useHelperWords();
  const lastLayout = useRef(NO_TALK);
  const layout = useMemo(() => lastLayout.current = v2 ? keepLayout(lastLayout.current, layoutTalk(visible.turns, between.messages, helpers)) : NO_TALK,
    [v2, visible.turns, between.messages, helpers]);
  const talk = useMemo(() => layout.count ? { layout, project, hidden: talkMode === "hidden",
    view: { me: between.me, agents: between.agents, start: talkMode === "open" ? "open" as const : "folded" as const } } : undefined,
  [layout, project, talkMode, between.me, between.agents]);

  const assistantActivity = useMemo(() => assistantActivityKey(chat.turns), [chat.turns]);
  const headerState: ChatHeaderState = {
    title: sessionHeaderTitle({ project }),
    branch: chat.meta.branch,
    tone: wakeNote ? (wakeNote.kind === "outcome" ? "ok" : "doing") : status === "blocked" ? "warn" : waitsFor ? "waiting" : "doing",
    text: history ? null : wakeNote?.text ?? ticker,
    model: dial.model,
    agent: history ? binding?.agent : paneAgent,
    sessionId: binding?.sessionId,
    handoff: seat === "orchestrator" && target && !history ? {
      confirming: handoffConfirm,
      disabledReason: handoffBusy ? "A handoff is already running" : liveness.live ? null : liveness.why,
      onAsk: () => setHandoffConfirm(true),
      onConfirm: () => { setHandoffConfirm(false); startHandoff("clicked"); },
      onCancel: () => setHandoffConfirm(false),
    } : null,
    onBack: hosted && history ? onClose : null,
    talk: talk && <AgentTalkMenu talk={layout} agents={between.agents} project={project} shown={talkMode !== "hidden"} />,
  };

  return (
    <div
      ref={root}
      onFocusCapture={input?.focus}
      onPointerDownCapture={input?.focus}
      style={rootStyle}
      className={`relative flex min-h-0 min-w-0 flex-col ${v2 ? "" : "border-tr-edge bg-tr-bg"} ${hosted ? "flex-1" : side ? "h-full shrink-0 border-l" : "shrink-0 border-t"}`}
    >
      {/* The inner edge, as a grab strip (#5522): left when the panel is docked right, top when
          it is docked bottom. touch-none so a touch drag resizes instead of scrolling. */}
      {!hosted && <div
        role="separator"
        aria-orientation={side ? "vertical" : "horizontal"}
        aria-label={side ? "Resize chat width" : "Resize chat height"}
        title="Drag to resize"
        onPointerDown={startDrag}
        style={{ touchAction: "none" }}
        className={side
          ? "absolute inset-y-0 left-0 z-10 w-[5px] cursor-col-resize hover:bg-white/[0.06]"
          : "absolute inset-x-0 top-0 z-10 h-[5px] cursor-row-resize hover:bg-white/[0.06]"}
      />}
      {v2 && (renderHeader ? renderHeader(headerState) : <ChatHeader state={headerState} />)}
      {!v2 && (<>
      {/* One row that cannot wrap. Every part is shrink-0 except the project name, which truncates,
          because a header that reflows into three lines is what "mangled" looked like. */}
      <div className="flex shrink-0 items-center gap-2 overflow-hidden px-3 py-2">
        <span className="shrink-0 text-[12.5px] font-semibold">{history ? "Claude session" : "Orchestrator"}</span>
        <span className="tr-mono min-w-0 flex-1 truncate text-[11px] text-tr-muted">{history ? sessionId : project}</span>
        {/* Reported by the session, never asserted. The context gauge moved out of this header
            to the composer bar (#5521), where the dials that fill the window live. */}
        {chat.meta.model && <span className="tr-chip shrink-0 text-[10.5px]">{chat.meta.model}</span>}
        <div className="flex shrink-0 items-center gap-1">
          {seat === "orchestrator" && target && !history && (handoffConfirm ? <>
            <button type="button" disabled={handoffBusy || !liveness.live}
              title="End this session and open a successor to recap the handoff"
              onClick={() => { setHandoffConfirm(false); startHandoff("clicked"); }}
              className="px-2 py-1.5 text-[11px] text-tr-text disabled:opacity-50">Confirm handoff</button>
            <button type="button" onClick={() => setHandoffConfirm(false)}
              className="px-2 py-1.5 text-[11px] text-tr-muted hover:text-tr-text">Cancel</button>
          </> : <button type="button" onClick={() => setHandoffConfirm(true)}
            disabled={handoffBusy || !liveness.live}
            title="Write a handoff, end this session, and open a successor to recap it"
            className="px-2 py-1.5 text-[11px] text-tr-muted hover:text-tr-text disabled:opacity-50">
            Hand off
          </button>)}
          {/* The dock toggle says what it is (#5521): an icon that reads as the target dock,
              not a mystery square. Hosted in the pane, the mode rail IS the dock control. */}
          {!hosted && <button
            type="button"
            onClick={() => onDock(side ? "bottom" : "right")}
            title={side ? "Dock chat to bottom" : "Dock chat to right"}
            className="rounded-[7px] p-1.5 text-tr-muted hover:text-tr-text"
          >
            {side ? <UIIcon icon={PanelBottom} size={14}  /> : <UIIcon icon={PanelRight} size={14}  />}
          </button>}
          {/* No bare ✕ (#5521): hiding is a labeled action whose undo is named right here, so
              closing the chat never becomes a dismissal you need prior knowledge to reverse. */}
          {!hosted && <button
            type="button"
            onClick={onClose}
            title="Hide chat — the Orchestrator button in the corner brings it back"
            className="flex items-center gap-1 rounded-[7px] px-2 py-1.5 text-[11px] text-tr-muted hover:text-tr-text"
          >
            {side ? <UIIcon icon={PanelRightClose} size={14}  /> : <UIIcon icon={PanelBottomClose} size={14}  />}
            hide
          </button>}
          {hosted && history && (
            <button type="button" onClick={onClose} title="Back to session history"
              className="flex items-center gap-1 rounded-[7px] px-2 py-1.5 text-[11px] text-tr-muted hover:text-tr-text">
              <UIIcon icon={ArrowLeft} size={14}  />
              back
            </button>
          )}
        </div>
      </div>

      {/* #6201 — a running wake's line outranks the session's own startup ticker: during the
          idle gate "working · 44s" is precisely the lie this card exists to correct. The
          outcome keeps the row for its few seconds, then the ticker returns. */}
      {wakeNote && !startupTrust ? (
        <div className="flex shrink-0 items-center gap-1.5 px-3 pb-1.5">
          <span className="tr-dot shrink-0"
            style={{ background: wakeNote.kind === "outcome" ? "var(--color-tr-ok)" : "var(--color-tr-doing)", width: 6, height: 6 }} />
          <span className="tr-mono min-w-0 truncate text-[10.5px] text-tr-muted">{wakeNote.text}</span>
        </div>
      ) : ticker && (
        <div className="flex shrink-0 items-center gap-1.5 px-3 pb-1.5">
          <span className="tr-dot shrink-0"
            style={{ background: status === "blocked" ? "var(--color-tr-warn)" : "var(--color-tr-doing)", width: 6, height: 6 }} />
          <span className="tr-mono min-w-0 truncate text-[10.5px] text-tr-muted">{ticker}</span>
        </div>
      )}
      </>)}

      {!history && !machine && seat === "orchestrator" && startupTrust && <StartupTrust key={startupTrust.id} prompt={startupTrust} invokeFn={invokeFn} />}
      {!history && <HandoffRecapStatus project={project} divider error={handoffError} busy={handoffBusy} />}

      <div className="relative min-h-0 min-w-0 flex-1">
      <div ref={transcript} onScroll={onTranscriptScroll} onWheel={noteReaderInput} onTouchMove={noteReaderInput}
        onPointerDown={noteReaderInput} onKeyDown={noteReaderInput} className={`h-full min-w-0 overflow-x-hidden overflow-y-auto ${v2 ? "" : "px-3 pb-2"}`}>
        {!switching && !target && surface === null && <div className={v2 ? "px-4 pt-3" : undefined}>{emptyAction ?? (
          <div className="tr-card-ghost px-4 py-3 text-[length:calc(12px*var(--chat-scale,1))] leading-relaxed">
            No orchestrator session is hosted for this project yet. Open one from the Workspace lens
            and this becomes the conversation with it.
          </div>
        )}</div>}
        {/* The "session continued" divider is a TURN now (#5646): applySessionChanged keeps the
            predecessor thread and appends a divider item, so a second panel-level rule here would
            draw the same line twice. */}
        {target && !visible.turns.length && !echoes.length && !activeLiveAsk && !showTerminal && !chat.continued && !error && (
          <div className={`px-1 py-2 text-[length:calc(12px*var(--chat-scale,1))] leading-relaxed text-tr-muted ${v2 ? "mx-4 mt-2" : ""}`}>
            {history
              ? "Nothing renderable was written to this session transcript."
              : "Nothing said yet. Type below and it reaches the session exactly as if you had typed it in the terminal."}
          </div>
        )}
        {v2 && <Transcript ref={content} turns={visible.turns} results={visible.results} working={working} scale={fontScale(fontStep)} talk={talk}>
          {!history && <EchoConversation project={project} target={target} userTexts={userTexts} v2 working={working} onSent={sync}
            send={(text, target) => invokeFn("pane_send", { target, text })} />}
          {!history && (working || status === "blocked" || stopped) && (
            <div role="status" data-testid="chat-working" data-waiting={waitsFor ? true : undefined} className="flex items-center gap-2 py-2 text-v2-small text-[var(--v2-muted)]">
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${waitsFor || stopped ? "bg-[var(--v2-proposal)]" : working ? "bg-[var(--v2-accent)] v2-pulse" : "bg-[var(--v2-warn)]"}`} />
              {stopped ? gaveUpText(stopped) : status === "blocked" ? "Blocked" : waitsFor ?? `Working · ${elapsedShort(workedMs)}`}
              {stopped && target && triedAfter !== notice && <Button size="sm" title="Sends “continue” to the session" onClick={tryAgain}>Try again</Button>}
            </div>
          )}
        </Transcript>}
        {!v2 && grouped.map((t, i) =>
          // Bookkeeping, not speech (#5502): a /compact record or a harness caveat renders as a
          // centered quiet mono line with no speaker label — never a bubble, never "you".
          t.role === "system" && t.blocks.some(b => b.kind === "system_notice") ? (
            <Transcript key={i} turns={[t]} results={{}} />
          ) : isDividerTurn(t) ? (
            <div key={i}>
              {t.blocks.map((b, j) => (
                <div key={j} title={b.text} className="tr-mono my-2 truncate text-center text-[length:calc(10.5px*var(--chat-scale,1))] text-tr-muted">
                  {b.text}
                </div>
              ))}
            </div>
          ) : (
            <div key={i} className="mb-3">
              <div className="mb-1 flex items-center gap-1.5 text-[length:calc(10.5px*var(--chat-scale,1))] uppercase tracking-wider text-tr-muted">
                <span>{t.role === "user" ? "you" : "orchestrator"}</span>
                {t.queued && (
                  <span
                    className="rounded bg-black/30 px-1.5 py-0.5 normal-case tracking-normal text-tr-warn"
                    title="Delivered to the session's queue — it has not read this yet; it will on its next turn boundary"
                  >
                    queued
                  </span>
                )}
              </div>
              {batch(t.blocks).map((b, j) =>
                Array.isArray(b) ? (
                  <ToolRun key={j} blocks={b} results={visible.results} />
                ) : b.kind === "thinking" ? (
                  <Thinking key={j} text={b.text} />
                ) : b.kind === "image" ? (
                  <div key={j} className="mt-1.5 text-[length:calc(11.5px*var(--chat-scale,1))] text-tr-muted">[image]</div>
                ) : (
                  <div
                    key={j}
                    data-prompt-id={t.role === "user" ? `${i}.${j}` : undefined}
                    data-prompt-ts={t.role === "user" && t.ts !== undefined ? t.ts : undefined}
                    data-prompt-reply={t.role === "user" ? facts[i]?.reply : undefined}
                    data-prompt-worked-ms={t.role === "user" ? facts[i]?.workedMs : undefined}
                    data-prompt-files={t.role === "user" && changed[i].length ? JSON.stringify(changed[i]) : undefined}
                    className={`rounded-lg px-3 py-2 text-[length:calc(12.5px*var(--chat-scale,1))] leading-relaxed ${
                      t.role === "user"
                        ? "whitespace-pre-wrap break-words bg-tr-panel"
                        : "break-words bg-black/25"
                    }`}
                  >
                    {/* #6005: the operator reads the terminal because assistant replies showed
                        literal markdown. Assistant text renders as markdown; user turns are exactly
                        what was typed, so they keep the pre-wrap bubble. */}
                    {t.role === "user"
                      ? b.text
                      : <MarkdownText text={b.text} />}
                  </div>
                ),
              )}
            </div>
          ),
        )}
        {!history && !v2 && <EchoConversation project={project} target={target} userTexts={userTexts} working={working} onSent={sync}
          send={(text, target) => invokeFn("pane_send", { target, text })} />}
        <div ref={setCardsHost} data-chat-cards>
        {activeLiveAsk && !sidecarCovered && (
          <div key={JSON.stringify([askKey(activeLiveAsk), activeLiveAsk.ts, activeLiveAsk.questions])} className={`mb-3 ${v2 ? "px-4" : ""}`}>
            <div className="mb-1 text-[length:calc(10.5px*var(--chat-scale,1))] uppercase tracking-wider text-tr-muted">
              session · {activeLiveAsk.session_id.slice(0, 8)}
            </div>
            {busAsk ? <div data-testid="ask-card" className="text-v2-body">{activeLiveAsk.questions[0]?.question}</div>
              : <LiveAskCard ask={activeLiveAsk} onAnswer={answerAsk} invokeFn={invokeFn} />}
          </div>
        )}
        <OperatorAsk project={project} enabled={!history && seat === "orchestrator" && !machine} className={v2 ? "px-4" : ""} wroteAt={wroteAt} onOpened={showCard} />
        {showTerminal && !(seat === "orchestrator" && !machine && startupTrust) && <TerminalPrompt key={dialog ? JSON.stringify([live?.ts, dialog]) : "terminal"}
          dialog={dialog} preview={unknown ? preview : ""} open={onOpenTerminal ?? (() => openWorkspaceSeat(project, seat))}
          choose={dialog && offered?.visible && offered.target === binding?.pane ? choice => answerAsk(offered, { choice }) : undefined} />}
        </div>
        {!history && v2 && <div ref={setSwitchHost} className="px-4" data-switch-transcript />}
        <div ref={foot} />
      </div>
      {!pinned && v2 && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <span className="pointer-events-auto"><LatestPill unseen={unseenCount} onClick={jumpToLatest} /></span>
        </div>
      )}
      {!pinned && !v2 && (
        <button
          type="button"
          onClick={jumpToLatest}
          aria-label={unseen ? "Jump to latest — new messages below" : "Jump to latest"}
          title={unseen ? "New messages below — jump to the latest" : "Jump to the latest"}
          className="absolute bottom-3 right-4 flex h-7 w-7 items-center justify-center rounded-full border border-tr-edge bg-tr-panel text-tr-muted shadow-md hover:text-tr-text focus-visible:outline focus-visible:outline-1 focus-visible:outline-tr-doing"
        >
          <UIIcon icon={ChevronDown} size={14} />
          {unseen && (
            <span data-testid="chat-unseen" className="tr-dot absolute -right-0.5 -top-0.5"
              style={{ background: "var(--color-tr-doing)", width: 7, height: 7 }} />
          )}
        </button>
      )}
      </div>

      {/* Outside the scrolled part, so it is in sight wherever one reads, and above the message box, not over it (#19157).
          A new try forgets the pane for a moment; the line stays meanwhile instead of blinking. */}
      {!history && !target && surface !== null && !switching && unreached?.project === project && unreached.pane && (
        <div role="status" data-testid="chat-unreached" className={`shrink-0 py-1.5 text-[length:calc(12px*var(--chat-scale,1))] leading-relaxed text-tr-muted ${v2 ? "px-4" : "px-3"}`}>
          {visible.turns.length ? "New messages don't reach this chat right now." : "This chat can't reach its session right now."} It keeps trying.{paneAgent ? " The session goes on in Terminal." : ""}
        </div>
      )}

      {/* The terminal tray (#5523): the orchestrator's live pane folded under the transcript,
          watching only. Collapsed by default; opening it takes the transcript's space, not the
          composer's — reading stays possible with the terminal up. */}
      {!history && <div className="shrink-0 border-t border-tr-edge">
        <button
          type="button"
          onClick={toggleTray}
          title="The orchestrator's live terminal — watching only, typing goes nowhere"
          className="flex w-full items-center gap-1.5 px-3 py-1.5 text-[11px] text-tr-muted hover:text-tr-text"
        >
          <UIIcon icon={ChevronDown} size={12}  className="shrink-0 transition-transform" style={{ transform: trayOpen ? undefined : "rotate(-90deg)" }} />
          <span>Terminal</span>
          <span className="text-[10.5px] opacity-70">read-only</span>
        </button>
        {trayOpen && (
          <div className="flex h-[220px] min-h-0 flex-col overflow-hidden bg-black/20">
            <TermView project={project} agent="orchestrator" interactive={false} deps={TRAY_DEPS} />
          </div>
        )}
      </div>}

      {error && <div className="tr-mono px-3 pb-1 text-[11px] text-tr-fail">{error}</div>}

      {/* The banner sits ABOVE the composer (#5509 W1): it is the last thing said before the
          words you are about to type, at the moment the window it types into is running out. The
          guard proves frac is known, so the ?? 0 below only satisfies the type. */}
      {bannerOffered && !longRun && (
        <HandoffBanner
          frac={chat.meta.context.frac ?? 0}
          countdown={countdown}
          busy={handoffBusy}
          error={null}
          onKeepGoing={keepGoing}
          onHandOffNow={() => startHandoff("clicked")}
        />
      )}

      {/* Suggested replies (#5929): one-click answers read from the orchestrator's recent turns.
          A prose ask sends the text as a NORMAL user turn — receipts intact. An open AskUserQuestion
          (#6094) is a blocking terminal picker, not a chat prompt: its chip answers the SAME way the
          ask card's own option click does, by keystrokes into the pane, not a composer send. */}
      {chipsVisible && (
        <SuggestionChips
          suggestions={suggestions}
          leadIn={chipLeadIn}
          onPick={text => {
            if (activeLiveAsk && askQuestion) {
              const idx = askQuestion.options.findIndex(o => o.label === text);
              if (idx >= 0) {
                void answerAsk(activeLiveAsk, { answers: [{ picks: [idx], other: null }] })
                  .catch(error => { void invokeFn("app_log", { line: `ask suggestion failed: ${String(error)}` }).catch(() => {}); });
                return;
              }
            }
            setActiveSuggestion(text);
          }}
          onDismiss={() => setChipsDismissed(true)}
        />
      )}

      {!history && <ComposerView
        orchestrator={seat === "orchestrator" && !machine}
        switchHost={switchHost}
        onSwitchState={onSwitchState}
        switchSuccessInTranscript={seat === "orchestrator" && !machine}
        project={project}
        target={target}
        agent={binding?.agent}
        live={liveness.live && !locked}
        liveWhy={locked ? "Answer the terminal prompt before sending a message." : liveness.why}
        blockedAsk={openAsk}
        model={dial.model}
        modelSource={dial.source}
        working={working}
        assistantActivity={assistantActivity}
        userTexts={userTexts}
        sentMessages={sent}
        context={chat.meta.context}
        fontStep={fontStep}
        onFontStep={pickFont}
        onSent={sync}
        onLongRunChange={setLongRun}
        onDispatch={(dial, value) => { if (dial === "model") { setPending(value); setModelSource("dispatched"); } }}
        onDraftChange={setComposerDraft}
        ccSuggestion={chipsVisible ? ccChip : null}
        suggestion={activeSuggestion}
        onSuggestionHandled={() => setActiveSuggestion(null)}
      />}
    </div>
  );
}

import { TerminalSelectionHint } from "./TerminalSelectionHint";
import { TerminalScrollbar, trackScrollback, type PaneScroll, type TermScroll } from "./TerminalScrollbar";
import { attachTerminalInteraction, copyTerminalSelection, terminalDataAllowed, TERMINAL_SELECTION_OPTIONS } from "./terminalInteraction";
import { Button } from "../../v2/ui/Button";
import { useChatContextEnabled } from "../../v2/ui/chatContextSettings";
import { addSelectionToChat, selectionContext } from "../../v2/screens/Workspace/selectionDraft";
// The seat's live terminal: a client pty attached to herdr, so xterm sees raw bytes and its
// onData goes straight back to Rust.
// HONESTY RULE: without a local herdr surface, an online hub peer gets a stated remote-live
// fallback; an offline peer keeps the no-pane ghost, never an imitation of a live terminal.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import "@xterm/xterm/css/xterm.css";
import { invoke } from "@tauri-apps/api/core";
import type { Peer } from "../../shared/api/client";
import { describeHit, dropPointToCss } from "../../shared/dropPoint";
import { createDragTrace } from "../../shared/dragTrace";
import { attachTerminalInput } from "../chat/composerDraft";
import { quotePaths } from "./quotePaths";
import { SLOW_ECHO_MS, TERMINAL_FONT, TERMINAL_THEME } from "./terminalTheme";
import {
  orchestratorOpen,
  surfaceFor,
  termAttach,
  termDetach,
  terminalBytes,
  termResize,
  termWrite,
  type TerminalBytes,
  type SurfaceLocation,
} from "./herdr";

const SEATS_POLL_MS = 12_000;

// #10028, #17307: one SIGWINCH per drag. Keep parsing the old grid until both sides resize.
const PANE_RESIZE_DEBOUNCE_MS = 150;

/** The slice of Tauri's DragDropEvent the pane reacts to. HTML5 drop never fires under Tauri —
 *  onDragDropEvent is the only channel (same receipt as the composer's drop, #5507). */
export type PaneDragDropEvent =
  | { type: "enter"; paths: string[]; position?: { x: number; y: number } }
  | { type: "over"; position?: { x: number; y: number } }
  | { type: "drop"; paths: string[]; position?: { x: number; y: number } }
  | { type: "leave" };

// Everything this pane reaches outside itself, behind one narrow surface, so a test can supply a
// faithful stand-in instead of module-mocking (anti-slop: no-module-mocking).
// The three xterm objects collapse into ONE session because they share a lifetime: terminal, fit
// addon and webgl addon are used together and disposed as a unit.
export type PaneSession = {
  readonly viewport?: Pick<Terminal, "buffer" | "resize" | "scrollToLine" | "scrollToBottom" | "onWriteParsed" | "onRender">;
  getSelection?(): string;
  onSelectionChange?(cb: () => void): { dispose(): void };
  onData(cb: (data: string) => void): { dispose(): void };
  write(bytes: Uint8Array): void;
  writeln(text: string): void;
  drain?(): Promise<void>;
  fit(): void | false;
  readonly cols: number;
  readonly rows: number;
  dispose(): void;
};

export type TerminalDeps = {
  createSession(host: HTMLElement, context: { project: string; agent: string }): PaneSession;
  surfaceFor(project: string, agent: string, machine?: string): Promise<SurfaceLocation>;
  orchestratorOpen(project: string): Promise<string>;
  termAttach: typeof termAttach;
  termWrite(sub: number, data: string): Promise<string>;
  termResize(sub: number, cols: number, rows: number): Promise<void>;
  termScroll?: TermScroll;
  termDetach(sub: number): Promise<void>;
  /** Webview-level drag-drop subscription (#5949); returns the unsubscribe. Injectable so the
   *  drop path is driven by a real object in tests, like every other dep here. */
  subscribeDragDrop(handler: (event: PaneDragDropEvent) => void): () => void;
};

/** After a lost WebGL context: drop the addon (xterm swaps its DOM renderer back in) and repaint
 *  every row, since the fallback renderer starts empty and would otherwise wait for new output. */
export function recoverFromContextLoss(
  term: { refresh(start: number, end: number): void; readonly rows: number },
  addon: { dispose(): void },
): void {
  void invoke("app_log", { line: "terminal #14686 webgl context lost; falling back to the DOM renderer" }).catch(() => {});
  try { addon.dispose(); } catch { /* already gone */ }
  try { term.refresh(0, Math.max(0, term.rows - 1)); } catch { /* terminal disposed meanwhile */ }
}

// The real xterm wiring lives here and nowhere else, so its concrete types line up naturally
// instead of being asserted into place at a call site.
function createXtermSession(host: HTMLElement, context: { project: string; agent: string }): PaneSession {
  const term = new Terminal({
    convertEol: true,
    ...TERMINAL_SELECTION_OPTIONS,
    ...TERMINAL_FONT,
    theme: { ...TERMINAL_THEME },
    scrollback: 5000,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);

  // WebGL is an optimisation, not always available in a WKWebView, and mishandling its lifecycle
  // can freeze the whole app, not just the renderer: only hold the addon if loadAddon actually
  // accepted it (disposing one that never activated throws inside a React effect cleanup), and a
  // lost context must dispose the addon or xterm keeps drawing into a dead surface.
  let webgl: WebglAddon | null = null;
  try {
    const addon = new WebglAddon();
    term.loadAddon(addon);
    // #14686: the addon is pinned to xterm 5's line; a mismatched one threw in dispose, leaked its
    // context and left the evicted orchestrator terminal blank (held by TerminalPane.test.tsx).
    addon.onContextLoss(() => { webgl = null; recoverFromContextLoss(term, addon); });
    webgl = addon;
  } catch { webgl = null; }

  term.attachCustomKeyEventHandler(event => !copyTerminalSelection(event, term.getSelection()));
  term.open(host);
  const detachInteraction = attachTerminalInteraction(term, host, context.project, context.agent);
  const recordGrid = () => {
    host.dataset.terminalCols = String(term.cols);
    host.dataset.terminalRows = String(term.rows);
  };
  term.onResize(recordGrid);
  recordGrid();
  return {
    viewport: term,
    getSelection: () => term.getSelection(),
    onSelectionChange: cb => term.onSelectionChange(cb),
    onData: cb => term.onData(data => { if (terminalDataAllowed(data)) cb(data); }),
    write: bytes => term.write(bytes),
    drain: () => new Promise(resolve => term.write("", resolve)),
    writeln: text => term.writeln(text),
    fit() {
      if (!host.clientWidth || !host.clientHeight || !fit.proposeDimensions()) return false;
      fit.fit();
    },
    get cols() { return term.cols; },
    get rows() { return term.rows; },
    // Teardown runs inside a React cleanup, where a throw is fatal to the whole tree. Each step
    // is independent: one failing addon must not strand the terminal itself undisposed.
    dispose() {
      detachInteraction();
      try { webgl?.dispose(); } catch { /* never activated, or context already lost */ }
      try { fit.dispose(); } catch { /* addon may be detached already */ }
      try { term.dispose(); } catch { /* nothing further we can do here */ }
    },
  };
}

export const DEFAULT_TERMINAL_DEPS: TerminalDeps = {
  createSession: createXtermSession,
  surfaceFor,
  orchestratorOpen,
  termAttach,
  termWrite,
  termResize,
  termScroll: (sub, offset) => invoke<PaneScroll>("term_scroll", { sub, offset }),
  termDetach,
  subscribeDragDrop: handler => {
    let off: (() => void) | undefined;
    try {
      getCurrentWebview()
        .onDragDropEvent(ev => handler(ev.payload))
        .then(un => { off = un; })
        .catch(() => { /* no webview under this window (tests) — drops are a no-op there */ });
    } catch {
      // getCurrentWebview throws outside a Tauri window; the pane still works, just undroppable.
    }
    return () => { try { off?.(); } catch { /* already gone */ } };
  },
};

// One line per drop into the app trace (#11513): the resolved point, the topmost element and
// this pane's verdict, pairing with the composer's line so a misrouted drop names its claimant.
const tracePaneDrop = (line: string) => { void invoke("app_log", { line: `drop #11513 ${line}` }).catch(() => {}); };

type PaneProps = { project: string; agent: string; peer?: Pick<Peer, "online" | "status" | "machine">; interactive?: boolean; readOnly?: boolean; deps?: TerminalDeps };

// An unattended handoff can finish while Workspace is showing a different project.
// Keep only the renderer and its scrollback. Each visit owns a fresh PTY and input handlers.
type ParkedPane = { surface: string; node: HTMLDivElement; session: PaneSession; create: TerminalDeps["createSession"] };
const parked = new Map<string, ParkedPane>();
const MAX_PARKED = 4; // Each parked xterm can retain a WebGL context and 5,000 lines.

function mountTerminal(host: HTMLDivElement, project: string, surface: string, agent: string, retain: boolean, create: TerminalDeps["createSession"]) {
  if (!retain) {
    const session = create(host, { project, agent });
    return { session, release: () => session.dispose() };
  }

  const previous = parked.get(project);
  parked.delete(project);
  const same = previous?.surface === surface && previous.create === create;
  if (!same) previous?.session.dispose();
  const node = same ? previous.node : document.createElement("div");
  node.className = "h-full";
  host.append(node);
  const session = same ? previous.session : create(node, { project, agent });
  return {
    session,
    release() {
      node.remove();
      parked.get(project)?.session.dispose();
      parked.set(project, { surface, node, session, create });
      if (parked.size > MAX_PARKED) {
        const [oldest, pane] = parked.entries().next().value!;
        parked.delete(oldest);
        pane.session.dispose();
      }
    },
  };
}

const answerPromptEvent = "trantor:answer-in-terminal";

export function revealTerminalPrompt(project: string, surface: string) {
  window.dispatchEvent(new CustomEvent(answerPromptEvent, { detail: { project, surface } }));
}

// A reparented or formerly hidden xterm can report line zero without any
// reader input. Remember only deliberate scrolling, with the cached renderer.
const readingOffsets = new WeakMap<PaneSession, number>();

function trackViewport(host: HTMLElement, session: PaneSession, scroll: TermScroll | undefined, publish: (p: PaneScroll | null) => void) {
  const term = session.viewport;
  if (!term) return;
  const history = trackScrollback(session, scroll, publish);
  let frame = 0;
  let reading = false;
  let slot: Element | null | undefined;
  let shown = false;
  const visible = () => host.isConnected && !host.closest("[hidden], [inert], .hidden");
  const restore = () => {
    if (!visible() || reading) return;
    const distance = readingOffsets.get(session) ?? 0;
    if (distance > 0) term.scrollToLine(Math.max(0, term.buffer.active.baseY - distance));
    else term.scrollToBottom();
  };
  const remember = () => {
    if (!reading || !visible()) return;
    const buffer = term.buffer.active;
    readingOffsets.set(session, buffer.baseY - buffer.viewportY);
  };
  const gesture = () => {
    if (!visible()) return;
    reading = true;
    cancelAnimationFrame(frame);
    // xterm handles wheel and page keys after capture. Native scrollbar
    // scrolling also updates the buffer through the viewport's scroll event.
    frame = requestAnimationFrame(() => {
      remember();
      reading = false;
    });
  };
  const pageKey = (event: KeyboardEvent) => {
    if (["PageUp", "PageDown", "Home", "End"].includes(event.key)) gesture();
  };
  const drag = (event: PointerEvent) => { if (event.buttons) gesture(); };
  host.addEventListener("wheel", gesture, { capture: true, passive: true });
  host.addEventListener("pointerdown", gesture, true);
  host.addEventListener("pointermove", drag, true);
  host.addEventListener("keydown", pageKey, true);
  const viewport = host.querySelector(".xterm-viewport");
  const onScroll = () => {
    if (reading) remember();
    else if (term.buffer.active.viewportY === 0 && term.buffer.active.baseY > 0) restore();
  };
  viewport?.addEventListener("scroll", onScroll);
  return {
    attach: history.attach,
    seek(offset: number) {
      if (term.buffer.active.type === "alternate") void history.seek(offset);
      else {
        readingOffsets.set(session, offset);
        restore();
      }
    },
    sync(fitted = false) {
      const nextSlot = host.closest("[data-agent-slot]");
      if (!visible()) {
        history.show(false);
        shown = false;
        return;
      }
      history.show(true);
      if (shown && slot === nextSlot && !fitted) return;
      shown = true;
      slot = nextSlot;
      if (reading) return;
      restore();
      // The browser can dispatch the detached viewport's scroll after commit.
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(restore);
    },
    dispose() {
      history.dispose();
      cancelAnimationFrame(frame);
      host.removeEventListener("wheel", gesture, true);
      host.removeEventListener("pointerdown", gesture, true);
      host.removeEventListener("pointermove", drag, true);
      host.removeEventListener("keydown", pageKey, true);
      viewport?.removeEventListener("scroll", onScroll);
    },
  };
}

// Keep late discovery, wake, and attachment replies inside the seat that requested them.
export function TerminalPane(props: PaneProps) {
  return <SeatTerminal key={JSON.stringify([props.project, props.agent, props.peer?.machine])} {...props} />;
}

function SeatTerminal({
  project,
  agent,
  peer,
  interactive = true,
  readOnly = false,
  deps = DEFAULT_TERMINAL_DEPS,
}: PaneProps) {
  // A visible runner still supports selection and scrolling. Its only prompt path is the bus.
  const acceptsInput = interactive && !readOnly;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const hostId = useId();
  const [position, setPosition] = useState<PaneScroll | null>(null);
  const viewportRef = useRef<ReturnType<typeof trackViewport>>(undefined);
  // A portal can move between equal-size slots without a ResizeObserver tick.
  useLayoutEffect(() => { viewportRef.current?.sync(); });
  const fitNow = useRef<() => void>(undefined);
  useLayoutEffect(() => { if (interactive) fitNow.current?.(); }, [interactive]);
  const acceptsInputRef = useRef(acceptsInput);
  const inputRef = useRef<ReturnType<typeof attachTerminalInput> | null>(null);
  useLayoutEffect(() => {
    acceptsInputRef.current = acceptsInput;
    inputRef.current?.enable(acceptsInput);
    if (acceptsInput) inputRef.current?.focus();
    else setDragOver(false);
  }, [acceptsInput]);
  const subRef = useRef<number | null>(null);
  const lastInputAtRef = useRef<number | null>(null);
  const selectionEnabled = useChatContextEnabled("selection");
  const [selectedText, setSelectedText] = useState("");
  const [surface, setSurface] = useState<string | null | undefined>(undefined);
  const [prompt, setPrompt] = useState(false);
  const [showHint, setShowHint] = useState(false);
  useEffect(() => {
    const reveal = (event: Event) => {
      if (event instanceof CustomEvent && event.detail.project === project && event.detail.surface === surface) {
        setPrompt(true);
      }
    };
    window.addEventListener(answerPromptEvent, reveal);
    return () => window.removeEventListener(answerPromptEvent, reveal);
  }, [project, surface]);
  useLayoutEffect(() => {
    if (!interactive) {
      setShowHint(false);
      return;
    }
    if (!prompt) return;
    viewportRef.current?.seek(0);
    setPrompt(false);
    setShowHint(true);
  }, [prompt, interactive]);
  useEffect(() => {
    if (!showHint) return;
    const timer = window.setTimeout(() => setShowHint(false), 4000);
    return () => window.clearTimeout(timer);
  }, [showHint]);
  const [surfaceMachine, setSurfaceMachine] = useState<string | null>(null);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteMissing, setRemoteMissing] = useState(false);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [attachError, setAttachError] = useState<string | null>(null);
  // A file is being dragged over THIS pane (#5949) — the composer's calm ring, borrowed.
  const [dragOver, setDragOver] = useState(false);

  // Resolve (and re-resolve) the seat's herdr surface. Surfaces change when the crew restarts,
  // so this keeps polling at the hub-data cadence; terminal bytes stream over the pty once attached.
  useEffect(() => {
    let alive = true;
    setSurface(undefined);
    setSurfaceMachine(null);
    setLatencyMs(null);
    setOpenError(null);
    setAttachError(null);
    setRemoteError(null);
    setRemoteMissing(false);
    const lookup = () => deps.surfaceFor(project, agent, peer?.machine)
      .then(location => {
        if (!alive) return;
        setSurface(location.surface);
        setSurfaceMachine(location.machine);
        setRemoteError(null);
        setRemoteMissing(!!location.machine && !location.surface);
      })
      .catch(err => {
        if (!alive) return;
        setSurface(null);
        setSurfaceMachine(peer?.machine ?? null);
        setRemoteError(err instanceof Error ? err.message : String(err));
        setRemoteMissing(false);
      });
    lookup();
    const iv = setInterval(lookup, SEATS_POLL_MS);
    return () => { alive = false; clearInterval(iv); };
  }, [project, agent, peer?.machine, deps]);

  const attachOpenSession = useCallback(async () => {
    setOpening(true);
    setOpenError(null);
    try {
      setSurface(await deps.orchestratorOpen(project));
    } catch (err) {
      setOpenError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpening(false);
    }
  }, [project, deps]);

  const writeSub = (sub: number, data: string) => {
    const t0 = performance.now();
    return deps.termWrite(sub, data).then(chunks => {
      invoke("app_log", {
        line: `term_write sub=${sub} bytes=${data.length} chunks=${chunks} ms=${Math.max(0, Math.round(performance.now() - t0))}`,
      }).catch(() => {});
    }).catch(() => {});
  };

  // Open xterm, attach to the Rust pty, and keep resize/input lifecycles tied to this component.
  // Frequent terminal bytes stay inside refs and xterm; React only sees the low-rate latency chip.
  useLayoutEffect(() => {
    if (!surface || !hostRef.current) return;
    subRef.current = null;
    const { session, release } = mountTerminal(hostRef.current, project, surface, agent,
      agent === "orchestrator" && !surfaceMachine, deps.createSession);
    const viewport = trackViewport(hostRef.current, session, surfaceMachine ? undefined : deps.termScroll, setPosition);
    viewportRef.current = viewport;
    viewport?.sync();
    setSelectedText("");
    const selectionSub = session.onSelectionChange?.(() => setSelectedText(session.getSelection?.() ?? ""));

    let alive = true;
    // Dictation and paste arrive as a drip of small onData fragments, and each raw write became a
    // separate input the TUI could split into two submissions. So a lone keystroke goes straight
    // through (no added latency), but a multi-char fragment buffers for one beat and flushes as
    // ONE bracketed paste, so the TUI treats the whole block as a single atomic paste.
    let input: ReturnType<typeof attachTerminalInput> | null = null;
    let pasteBuf = "";
    let pasteTimer: ReturnType<typeof setTimeout> | null = null;
    const flushPaste = () => {
      if (pasteTimer !== null) { clearTimeout(pasteTimer); pasteTimer = null; }
      const buf = pasteBuf; pasteBuf = "";
      if (buf) input?.write(`\x1b[200~${buf}\x1b[201~`);
    };
    const onData = session.onData(data => {
      if (!input?.active() || hostRef.current?.closest("[inert],[hidden]")) return;
      lastInputAtRef.current = performance.now();
      // A single keystroke, or ANY escape sequence (arrows, function keys, control codes all
      // start with ESC), goes straight through — never buffered, never bracket-wrapped.
      if (data.length === 1 || data.charCodeAt(0) === 0x1b) {
        if (pasteBuf) flushPaste();     // preserve order if a burst was pending
        input.write(data);
        return;
      }
      pasteBuf += data;                 // printable multi-char: a paste/dictation fragment
      if (pasteTimer !== null) clearTimeout(pasteTimer);
      pasteTimer = setTimeout(flushPaste, 30);
    });
    // herdr answers a failed attach on STDOUT and exits, so its error arrives as terminal bytes
    // rather than a rejected promise — which is how a raw JSON envelope ended up rendered as the
    // seat's "terminal". Catch that one shape and say what it means instead.
    let sniffed = "";
    const decoder = new TextDecoder();
    const onBytes = (bytes: TerminalBytes) => {
      if (!alive) return;
      const chunk = terminalBytes(bytes);
      if (sniffed.length < 400) {
        sniffed += decoder.decode(chunk, { stream: true });
        if (sniffed.includes("agent_not_found")) setAttachError("notAnAgent");
      }
      session.write(chunk);
      const inputAt = lastInputAtRef.current;
      if (inputAt !== null) {
        setLatencyMs(Math.max(0, Math.round(performance.now() - inputAt)));
        lastInputAtRef.current = null;
      }
    };

    let attaching = false;
    let resizing = false;
    let fitting = false;
    let pending = false;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const fitAndSync = async () => {
      clearTimeout(resizeTimer);
      if (!alive || attaching) return;
      if (resizing || fitting) {
        pending = true;
        return;
      }
      // Parse queued cursor moves on the grid that produced them before changing its rows.
      fitting = true;
      await session.drain?.();
      fitting = false;
      pending = false;
      if (!alive) return;
      const previous = { cols: session.cols, rows: session.rows };
      try { if (session.fit() === false) return; } catch { return; }
      viewport?.sync(true);
      const { cols, rows } = session;
      const sub = subRef.current;
      if (sub === null) {
        attaching = true;
        void deps.termAttach(surface, onBytes, { cols, rows }, surfaceMachine)
          .then(id => {
            if (!alive) {
              void deps.termDetach(id);
              return;
            }
            subRef.current = id;
            input = attachTerminalInput(project, agent, surface, surfaceMachine, data => writeSub(id, data), flushPaste);
            inputRef.current = input;
            input.enable(acceptsInputRef.current);
            if (hostRef.current?.contains(document.activeElement)) input.focus();
            viewport?.attach(id);
            // The slot may have moved while the attach child was starting.
            attaching = false;
            fitAndSync();
          })
          .catch(err => {
            if (alive) session.writeln(`\r\nterminal attach failed: ${err instanceof Error ? err.message : String(err)}`);
          });
        return;
      }
      if (cols === previous.cols && rows === previous.rows) return;
      resizing = true;
      void deps.termResize(sub, cols, rows).catch(() => {
        if (alive) session.viewport?.resize(previous.cols, previous.rows);
      }).finally(() => {
        resizing = false;
        if (pending) {
          pending = false;
          fitAndSync();
        }
      });
    };
    const ro = new ResizeObserver(() => {
      viewport?.sync(true);
      clearTimeout(resizeTimer);
      if (subRef.current === null) fitAndSync();
      else resizeTimer = setTimeout(fitAndSync, PANE_RESIZE_DEBOUNCE_MS);
    });
    ro.observe(hostRef.current);
    fitNow.current = fitAndSync;
    fitAndSync();

    return () => {
      alive = false;
      ro.disconnect();
      viewport?.dispose();
      viewportRef.current = undefined;
      fitNow.current = undefined;
      clearTimeout(resizeTimer);
      selectionSub?.dispose();
      onData.dispose();
      const sub = subRef.current;
      subRef.current = null;
      inputRef.current = null;
      if (sub !== null) input?.close(() => { void deps.termDetach(sub); });
      release();
    };
  }, [project, agent, surface, surfaceMachine, deps]);

  // Dropped files (#5949, leak fixed #5949-bounce): paths are written into the seat's terminal
  // shell-quoted and space-separated, through the same term_write path keystrokes use. "Over this
  // pane" is decided by the TOPMOST element under the cursor, not a rectangle test, since a
  // floating sheet can cover the pane's rect. No position means not ours, never a drop.
  useEffect(() => {
    if (!surface || !acceptsInput) return;
    const hitAt = (position: { x: number; y: number } | undefined): { at: { x: number; y: number }; top: Element | null } | null => {
      if (!position) return null;
      const at = dropPointToCss(position);
      return { at, top: document.elementFromPoint(at.x, at.y) };
    };
    const overThisPane = (position: { x: number; y: number } | undefined): boolean => {
      const el = hostRef.current;
      // No position = not ours, never a drop. And the TOPMOST element under the cursor decides:
      // a rectangle test passes whenever a floating sheet covers the pane's rect, which typed a
      // dropped path into the orchestrator's terminal (the operator's bounce, 0.3.110).
      if (!el) return false;
      const hit = hitAt(position);
      return !!hit?.top && el.contains(hit.top);
    };
    const traceDrag = createDragTrace(`pane(${agent})`);
    return deps.subscribeDragDrop(ev => {
      void traceDrag(ev);
      if (ev.type === "leave") { setDragOver(false); return; }
      const over = overThisPane(ev.position);
      if (ev.type === "drop") {
        const hit = hitAt(ev.position);
        tracePaneDrop(`pane(${agent}) point=${hit ? `${hit.at.x},${hit.at.y}` : "none"} over=${over} hit=${describeHit(hit?.top ?? null)}`);
      }
      if (!over) { setDragOver(false); return; }
      if (ev.type === "drop") {
        setDragOver(false);
        const input = inputRef.current;
        if (!input || !ev.paths.length || hostRef.current?.closest("[inert],[hidden]")) return;
        input.focus();
        if (!input.active()) return;
        const text = quotePaths(ev.paths);
        lastInputAtRef.current = performance.now();
        input.drop(`${text} `);
        return;
      }
      setDragOver(true); // enter / over
    });
  }, [surface, deps, agent, acceptsInput]);

  if (attachError === "notAnAgent") {
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="max-w-[460px] rounded-lg border border-dashed border-[var(--v2-edge-2,#2A2E36)] px-6 py-5 text-center text-v2-body leading-relaxed text-[var(--v2-text-2,#C9CAD1)]">
          <div>This pane exists, but herdr is not tracking anything running in it, so there is no terminal to show.</div>
          <div className="mt-2 text-[var(--v2-muted,#A9AAB3)]">
            That usually means the seat&rsquo;s process exited. It comes back on the seat&rsquo;s next turn.
          </div>
        </div>
      </div>
    );
  }
  if (remoteError) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="max-w-[460px] rounded-lg border border-dashed border-[var(--v2-edge-2,#2A2E36)] px-6 py-5 text-center text-v2-body leading-relaxed text-[var(--v2-text-2,#C9CAD1)]">
          <div>SSH to {peer?.machine || "the remote machine"} is unavailable.</div>
          <div className="mt-2 break-words text-[var(--v2-muted,#A9AAB3)]">{remoteError}</div>
        </div>
      </div>
    );
  }
  if (remoteMissing) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="max-w-[460px] rounded-lg border border-dashed border-[var(--v2-edge-2,#2A2E36)] px-6 py-5 text-center text-v2-body leading-relaxed text-[var(--v2-text-2,#C9CAD1)]">
          <div>No herdr pane for {agent} was found on {peer?.machine}.</div>
          <div className="mt-2 text-[var(--v2-muted,#A9AAB3)]">The seat may have stopped or its pane record may be stale.</div>
        </div>
      </div>
    );
  }
  if (surface === null && peer?.online && agent !== "orchestrator") {
    const machine = peer.machine?.trim();
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="max-w-[460px] rounded-lg border border-dashed border-[var(--v2-edge-2,#2A2E36)] px-6 py-5 text-center text-v2-body leading-relaxed text-[var(--v2-text-2,#C9CAD1)]">
          <div>{agent} is running on {machine || "another machine"}.</div>
          <div className="mt-2 text-[var(--v2-muted,#A9AAB3)]">Live state: {peer.status || "online"}.</div>
        </div>
      </div>
    );
  }
  if (!surface) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="max-w-[460px] rounded-lg border border-dashed border-[var(--v2-edge-2,#2A2E36)] px-6 py-5 text-center text-v2-body leading-relaxed text-[var(--v2-text-2,#C9CAD1)]">
          {/* "Wake" starts the ORCHESTRATOR, which is only the right verb on the orchestrator's
              own pane — the same verb the sidebar's hover button carries, so the two doors into
              one action can never read as two actions. Offering it on a seat meant clicking it
              under kimi opened your own session and rendered it under kimi's name. A seat is
              started by the crew, not from here, so say that instead of offering the wrong
              action. */}
          {agent === "orchestrator" ? (
            <>
              <div>No session is hosted for this project yet.</div>
              <button
                type="button"
                onClick={attachOpenSession}
                disabled={opening}
                className="mt-3 rounded-md border-0 bg-[var(--v2-ok,#7CC49A)] px-3 py-1.5 text-v2-body font-semibold text-[var(--v2-ink,#0E0F12)] disabled:opacity-60"
              >
                {opening ? "Waking…" : "Wake session"}
              </button>
              {openError && <div className="mt-2 text-v2-small text-[var(--v2-bad,#E58A8A)]">{openError}</div>}
            </>
          ) : (
            <>
              <div>{agent} has no terminal pane — it is not running under this crew.</div>
              <div className="mt-2 text-[var(--v2-muted,#A9AAB3)]">
                Start it with <span className="v2-mono">trantor up {agent}</span>. Its past work is
                still in the record rail either way.
              </div>
            </>
          )}
        </div>
      </div>
    );
  }
  return (
    <div
      className={`relative min-h-0 flex-1 bg-[var(--v2-terminal,#0F1015)] transition-shadow ${dragOver ? "ring-1 ring-inset ring-[var(--v2-accent,#9BA1FF)]" : ""}`}
      onPointerDownCapture={() => inputRef.current?.focus()}
      onFocusCapture={() => inputRef.current?.focus()}
      data-pane={surface}
      data-drag-over={dragOver}
      data-interactive={interactive}
      data-read-only={readOnly || undefined}
      data-echo-ms={latencyMs ?? undefined}
    >
      {showHint && <div role="status" className="pointer-events-none absolute right-2 top-2 z-10 rounded bg-tr-panel px-2 py-1 text-xs text-tr-fg">
        Answer this one in the terminal
      </div>}
      {selectionEnabled && selectedText && <div className="absolute right-2 top-2 z-10">
        <Button onPointerDown={event => event.preventDefault()} onClick={() => addSelectionToChat(project, selectionContext(`Terminal ${agent} · pane ${surface}${surfaceMachine ? ` · ${surfaceMachine}` : ""}`, selectedText))}>Add to chat</Button>
      </div>}
      <div id={hostId} ref={hostRef} className="h-full min-h-0 px-2 pt-1 [&_.xterm-viewport]:[scrollbar-width:none]" />
      {position && <TerminalScrollbar position={position} controls={hostId}
        seek={offset => viewportRef.current?.seek(offset)} />}
      <TerminalSelectionHint />
      {latencyMs !== null && latencyMs >= SLOW_ECHO_MS && (
        <div className="v2-mono absolute right-2 top-1 text-v2-micro text-[var(--v2-faint,#90929A)]">
          echo {latencyMs}ms
        </div>
      )}
    </div>
  );
}

// A faithful stand-in for everything TerminalPane reaches outside itself: it implements
// the same PaneSession/TerminalDeps surface the real wiring does, so tests run the pane's
// real code path against a real object, per the anti-slop no-module-mocking rule. It also
// records what the pane did and can inject pty bytes and simulate user typing.
import type { PaneSession, PaneDragDropEvent, TerminalDeps } from "./TerminalPane";
import type { TerminalBytes, TerminalSize } from "./herdr";

export type TerminalDouble = {
  deps: TerminalDeps;
  /** every chunk the pane wrote into the terminal, in order */
  writes: Uint8Array[];
  /** lines the pane wrote itself (attach failures) */
  lines: string[];
  attached: string[];
  attachSizes: TerminalSize[];
  attachedMachines: Array<string | null | undefined>;
  opened: string[];
  written: Array<{ sub: number; data: string }>;
  resized: Array<{ sub: number; cols: number; rows: number }>;
  detached: number[];
  fits: number;
  disposed: boolean;
  /** the pane's drag-over ring is showing (#5949) */
  dragOver: boolean;
  /** drive the pty: bytes arrive from Rust */
  emitBytes(bytes: TerminalBytes): void;
  /** drive the user: a keystroke reaches xterm's onData */
  emitData(data: string): void;
  /** drive the container: the ResizeObserver fires */
  fireResize(): void;
  /** change what the session reports as its fitted size (a divider drag moves it) */
  setSessionSize(cols: number, rows: number): void;
  /** drive a webview drag-drop event into the pane (#5949) */
  emitDragDrop(event: PaneDragDropEvent): void;
};

type ResizeCallback = () => void;
const resizeCallbacks: ResizeCallback[] = [];

/** happy-dom has no ResizeObserver. This is a plain implementation, not a mock: the pane observes
 *  a node and we call it back, which is the whole contract the pane depends on. */
class TestResizeObserver implements ResizeObserver {
  private readonly fire: ResizeCallback;
  constructor(callback: ResizeObserverCallback) {
    // The pane ignores entries entirely (it re-fits from the live element), so firing with an
    // empty set is faithful, not a shortcut.
    this.fire = () => callback([], this);
    resizeCallbacks.push(this.fire);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {
    const i = resizeCallbacks.indexOf(this.fire);
    if (i >= 0) resizeCallbacks.splice(i, 1);
  }
}

export function installResizeObserver(): void {
  globalThis.ResizeObserver = TestResizeObserver;
}

export function makeTerminalDouble(opts: {
  surface?: string | null;
  surfaceMachine?: string | null;
  surfaceError?: string;
  opened?: string;
  sub?: number;
  cols?: number;
  rows?: number;
} = {}): TerminalDouble {
  const surface = opts.surface === undefined ? "pane-1" : opts.surface;
  const openedPane = opts.opened ?? "opened-pane";
  const sub = opts.sub ?? 42;
  const cols = opts.cols ?? 100;
  const rows = opts.rows ?? 30;

  let onDataCb: ((data: string) => void) | null = null;
  let onBytesCb: ((bytes: TerminalBytes) => void) | null = null;
  let dragCb: ((event: PaneDragDropEvent) => void) | null = null;
  let fitted = { cols, rows };
  let curCols = cols;
  let curRows = rows;
  const d: TerminalDouble = {
    dragOver: false,
    deps: {
      createSession(): PaneSession {
        const session: PaneSession = {
          onData(cb) {
            onDataCb = cb;
            return { dispose() { onDataCb = null; } };
          },
          write(bytes) { d.writes.push(bytes); },
          writeln(text) { d.lines.push(text); },
          fit() { d.fits += 1; fitted = { cols: curCols, rows: curRows }; },
          get cols() { return fitted.cols; },
          get rows() { return fitted.rows; },
          dispose() { d.disposed = true; },
        };
        return session;
      },
      surfaceFor: async () => {
        if (opts.surfaceError) throw new Error(opts.surfaceError);
        return { surface, machine: opts.surfaceMachine ?? null };
      },
      orchestratorOpen: async project => { d.opened.push(project); return openedPane; },
      termAttach: async (target, onBytes, size, machine) => {
        d.attachSizes.push(size);
        d.attached.push(target);
        d.attachedMachines.push(machine);
        onBytesCb = onBytes;
        return sub;
      },
      termWrite: async (s, data) => {
        d.written.push({ sub: s, data });
        return "1"; // the chunk count the trace reports; a double never chunks
      },
      termResize: async (s, c, r) => { d.resized.push({ sub: s, cols: c, rows: r }); },
      termDetach: async s => { d.detached.push(s); },
      subscribeDragDrop(handler) {
        dragCb = handler;
        return () => { dragCb = null; };
      },
    },
    writes: [],
    lines: [],
    attached: [],
    attachSizes: [],
    attachedMachines: [],
    opened: [],
    written: [],
    resized: [],
    detached: [],
    fits: 0,
    disposed: false,
    emitBytes(bytes) { onBytesCb?.(bytes); },
    emitData(data) { onDataCb?.(data); },
    fireResize() { for (const cb of [...resizeCallbacks]) cb(); },
    setSessionSize(c, r) { curCols = c; curRows = r; },
    emitDragDrop(event) {
      dragCb?.(event);
      d.dragOver = event.type === "enter" || event.type === "over";
    },
  };
  return d;
}

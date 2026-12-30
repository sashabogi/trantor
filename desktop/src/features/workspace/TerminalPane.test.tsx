// @vitest-environment happy-dom
// The pane is exercised through injected dependencies, never module mocking: it runs its real
// effects against a faithful stand-in (terminalDouble.ts) implementing the same surface the
// production wiring does.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { Terminal, type ILink } from "@xterm/xterm";
import type { Link } from "../../shared/linkify";
import { TERMINAL_SELECTION_OPTIONS, copyTerminalSelection, forcePlainDrag, openTerminalLink, terminalDataAllowed, terminalLinkProvider } from "./terminalInteraction";
import { plainDragEnabled } from "./terminalSettings";
import { TerminalSelectionRow } from "../../v2/screens/Settings/GeneralPages";
import { watchSelectionDraft } from "../../v2/screens/Workspace/selectionDraft";
import { takeOpenIntent } from "../../v2/shell/openIntent";
import { revealTerminalPrompt, TerminalPane } from "./TerminalPane";
import { recoverFromContextLoss } from "./terminalGlyphs";
import { quotePaths } from "./quotePaths";
import { installResizeObserver, makeTerminalDouble, type TerminalDouble } from "./terminalDouble";

// SAFETY: React reads this flag off the global object to enable act(); it is not in lib.dom's
// typing because it is React's own contract, not a platform API. The assertion only widens
// globalThis by that one boolean and writes it, so nothing else is reinterpreted.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

installResizeObserver();

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key), clear: () => values.clear(),
  });
});
afterEach(() => vi.unstubAllGlobals());

const flush = () => act(async () => {
  await Promise.resolve();
  await Promise.resolve();
});

describe("TerminalPane", () => {
  let host: HTMLDivElement;
  let root: Root;
  let d: TerminalDouble;

  const render = (double: TerminalDouble) =>
    act(async () => root.render(<TerminalPane project="trantor" agent="codex" deps={double.deps} />));

  beforeEach(() => {
    d = makeTerminalDouble();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("offers a clean retry when startup fails and redraw attaches again", async () => {
    let attempts = 0;
    const attach = d.deps.termAttach;
    d.deps.termAttach = async (...args) => {
      if (++attempts === 1) throw new Error("terminal attach failed: terminal t has a read in progress; retry");
      return attach(...args);
    };
    await render(d);
    await flush();
    expect(host.textContent).toContain("Try again");
    expect(host.textContent).not.toContain("has a read in progress");
    await act(async () => window.dispatchEvent(new Event("trantor:redraw-terminal")));
    await flush();
    expect(attempts).toBe(2);
    expect(d.attached).toEqual(["pane-1"]);
  });

  it("redraw replaces a dead subscription and leaves a live one attached", async () => {
    await render(d);
    await flush();
    await act(async () => window.dispatchEvent(new Event("trantor:redraw-terminal")));
    await flush();
    expect(d.attached).toHaveLength(1);
    d.deps.termResize = async () => { throw new Error("The terminal has disconnected."); };
    await act(async () => window.dispatchEvent(new Event("trantor:redraw-terminal")));
    await flush();
    expect(d.attached).toHaveLength(2);
  });

  it("attaches the selected herdr surface and streams bytes into xterm", async () => {
    await render(d);
    await flush();

    expect(d.attached).toEqual(["pane-1"]);
    d.emitBytes([36, 32]);
    expect(d.writes).toEqual([new Uint8Array([36, 32])]);
  });

  it("lands on the latest line after face flips, equal-size slot moves and a parked project return", async () => {
    const middle = document.createElement("div");
    const right = document.createElement("div");
    middle.dataset.agentSlot = right.dataset.agentSlot = "__orchestrator__";
    document.body.append(middle, right);
    middle.append(host);
    let terminal!: Terminal;
    const other = makeTerminalDouble({ surface: "other" });
    d.deps.createSession = node => {
      terminal = new Terminal({ cols: 60, rows: 23, scrollback: 5000 });
      terminal.open(node);
      return Object.assign(terminal, { fit() {}, viewport: terminal });
    };
    const show = (visible: boolean, source = d) => act(async () => root.render(
      <div className={visible ? "" : "hidden"} inert={!visible}>
        <TerminalPane project={source === d ? "long" : "other"} agent="orchestrator" interactive={visible} deps={source.deps} />
      </div>,
    ));
    const latest = () => {
      const buf = terminal.buffer.active;
      expect(buf.baseY).toBe(5000);
      expect(buf.viewportY).toBe(buf.baseY);
      expect(buf.getLine(buf.viewportY + terminal.rows - 1)?.translateToString(true)).toBe("last line");
    };
    const frame = () => act(async () => { await new Promise(requestAnimationFrame); });
    try {
      await show(false);
      d.emitBytes(new TextEncoder().encode("old output\r\n".repeat(9043) + "last line"));
      await new Promise<void>(resolve => terminal.write("", resolve));
      // Model the scroll reset when WebKit hides or reparents the viewport.
      terminal.scrollToTop();
      await show(true);
      latest();
      // A queued scroll event can arrive after the face has already changed.
      const viewport = host.querySelector<HTMLElement>(".xterm-viewport")!;
      terminal.scrollToTop();
      viewport.dispatchEvent(new Event("scroll"));
      await frame();
      latest();
      right.append(host);
      terminal.scrollToTop();
      await show(true);
      latest();
      terminal.scrollToTop();
      d.fireResize();
      latest();
      expect(d.attached).toHaveLength(1);
      await show(true, other);
      terminal.scrollToTop();
      await show(true);
      latest();
      expect(d.attached).toHaveLength(2);

      // A real reader scroll differs from a layout reset, even all the way to line zero.
      viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -20, bubbles: true }));
      terminal.scrollLines(-37);
      await frame();
      await show(false);
      terminal.scrollToTop();
      await show(true);
      expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY - 37);
      await show(true, other);
      terminal.scrollToTop();
      await show(true);
      expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY - 37);
      viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -20, bubbles: true }));
      terminal.scrollToTop();
      await frame();
      await show(false);
      terminal.scrollToBottom();
      await show(true);
      expect(terminal.buffer.active.viewportY).toBe(0);
      await show(false);
      act(() => revealTerminalPrompt("long", "pane-1"));
      await show(true);
      latest();
      expect(host.querySelector('[role="status"]')?.textContent).toContain("Answer this one in the terminal");
      viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: 20, bubbles: true }));
      terminal.scrollToBottom();
      await frame();
      await show(false);
      terminal.scrollToTop();
      await show(true);
      latest();
    } finally {
      document.body.append(host);
      middle.remove();
      right.remove();
    }
  });

  it("reveals the live end of a reattached herdr alternate screen and scrolls its server history", async () => {
    const terminal = new Terminal({ cols: 80, rows: 24 });
    d.deps.createSession = node => {
      terminal.open(node);
      return Object.assign(terminal, { fit() {}, viewport: terminal });
    };
    // Scratch attach with 9,043 numbered lines. Only the visible rows reach xterm.
    let offset = 9023;
    const moves: number[] = [];
    const paint = () => d.emitBytes(new TextEncoder().encode(
      "\x1b[?1049h\x1b[2J\x1b[24;1H" + (offset ? "scratch line 0022" : "LATEST"),
    ));
    d.deps.termScroll = async (sub, next) => {
      expect(sub).toBe(42);
      if (next !== undefined) {
        moves.push(next);
        offset = next;
        paint();
      }
      return { offset_from_bottom: offset, max_offset_from_bottom: 9023, viewport_rows: 24 };
    };
    const show = (visible: boolean) => act(async () => root.render(
      <div className={visible ? "" : "hidden"} inert={!visible}>
        <TerminalPane project="scratch" agent="codex" interactive={visible} deps={d.deps} />
      </div>,
    ));
    const parsed = () => act(async () => new Promise<void>(resolve => terminal.write("", resolve)));
    await show(false);
    paint();
    await parsed();
    expect(terminal.buffer.active.type).toBe("alternate");
    expect(terminal.buffer.active.baseY).toBe(0);
    expect(moves).toEqual([]);
    await show(true);
    await parsed();
    expect(terminal.buffer.active.getLine(23)?.translateToString(true)).toBe("LATEST");
    const bar = host.querySelector<HTMLElement>('[role="scrollbar"]')!;
    expect(bar.getAttribute("aria-valuemax")).toBe("9023");
    expect(bar.getAttribute("aria-valuenow")).toBe("9023");
    const key = (key: string) => act(async () => {
      bar.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
    await key("Home");
    await parsed();
    await show(false);
    await show(true);
    d.fireResize();
    await flush();
    expect(moves).toEqual([0, 9023]);
    expect(bar.getAttribute("aria-valuenow")).toBe("0");
    await key("End");
    await parsed();
    expect(moves).toEqual([0, 9023, 0]);
    expect(d.written).toEqual([]);
  });

  it("handles late alternate-screen output and coalesces thumb drags while herdr is busy", async () => {
    const terminal = new Terminal();
    d.deps.createSession = node => {
      terminal.open(node);
      return Object.assign(terminal, { fit() {}, viewport: terminal });
    };
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const seeks: number[] = [];
    d.deps.termScroll = async (_, offset) => {
      if (offset !== undefined) seeks.push(offset);
      if (offset === 4500) await delayed;
      return { offset_from_bottom: offset ?? 0, max_offset_from_bottom: 9000, viewport_rows: 24 };
    };
    await render(d);
    expect(seeks).toEqual([]);
    await act(async () => {
      d.emitBytes(new TextEncoder().encode("\x1b[?1049hfirst page"));
      await new Promise<void>(resolve => terminal.write("", resolve));
    });
    expect(seeks).toEqual([0]);
    const bar = host.querySelector<HTMLElement>('[role="scrollbar"]')!;
    const thumb = bar.firstElementChild!;
    bar.getBoundingClientRect = () => new DOMRect(0, 0, 12, 424);
    thumb.getBoundingClientRect = () => new DOMRect(2, 400, 8, 24);
    const pointer = (type: string, clientY: number) => new PointerEvent(type, { bubbles: true, pointerId: 1, clientY });
    await act(async () => {
      thumb.dispatchEvent(pointer("pointerdown", 412));
      bar.dispatchEvent(pointer("pointermove", 212));
      bar.dispatchEvent(pointer("pointermove", 104));
      bar.dispatchEvent(pointer("pointermove", 0));
      bar.dispatchEvent(pointer("pointerup", 0));
    });
    expect(seeks).toEqual([0, 4500]);
    await act(async () => release());
    expect(seeks).toEqual([0, 4500, 9000]);
    expect(bar.getAttribute("aria-valuenow")).toBe("0");
    expect(d.written).toEqual([]);
  });

  it("keeps scrollback when an unattended handoff reopens the same pane while another project is selected", async () => {
    const predecessor = makeTerminalDouble({ surface: "w9:p1G", sub: 42 });
    const successor = makeTerminalDouble({ surface: "w9:p1G", sub: 43 });
    const other = makeTerminalDouble({ surface: "w2:pF" });
    let terminal!: Terminal;
    predecessor.deps.createSession = node => {
      node.dataset.terminal = "first";
      terminal = new Terminal({ cols: 40, rows: 3 });
      return Object.assign(terminal, { fit() {} });
    };
    successor.deps.createSession = predecessor.deps.createSession;
    const show = async (project: string, source: TerminalDouble) => {
      await act(async () => root.render(<TerminalPane key={project} project={project} agent="orchestrator" deps={source.deps} />));
    };
    const output = async (pane: TerminalDouble, text: string) => {
      pane.emitBytes(new TextEncoder().encode(text));
      await new Promise<void>(resolve => terminal.write("", resolve));
      const buffer = terminal.buffer.active;
      return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true));
    };
    await show("first", predecessor);
    expect(await output(predecessor, "predecessor\r\nworking\r\nhandoff\r\n")).toContain("predecessor");
    const node = host.querySelector("[data-terminal=first]");
    expect(node).not.toBeNull();
    await show("other", other);
    expect(host.contains(node)).toBe(false);
    expect(predecessor.detached).toEqual([42]);
    terminal.input("a");
    await show("first", successor);
    const lines = await output(successor, "\x1b[2J\x1b[Hsuccessor");
    expect(lines).toContain("successor");
    expect(lines).toContain("predecessor");
    expect(host.contains(node)).toBe(true);
    expect(await output(predecessor, "late output")).toEqual(lines);
    expect(successor.attached).toEqual(["w9:p1G"]);
    terminal.input("b");
    expect(predecessor.written).toEqual([]);
    expect(successor.written).toEqual([{ sub: 43, data: "b" }]);
  });

  it("isolates orchestrator buffers by project and discards the old buffer when its pane changes", async () => {
    let surface = "w9:p1G";
    d.deps.surfaceFor = async () => ({ surface, machine: null });
    const create = d.deps.createSession;
    const nodes: HTMLElement[] = [];
    d.deps.createSession = (node, context) => { nodes.push(node); return create(node, context); };
    const show = (project: string) => act(async () => root.render(
      <TerminalPane project={project} agent="orchestrator" deps={d.deps} />,
    ));
    await show("one");
    await show("two");
    expect(nodes).toHaveLength(2);
    expect(d.disposed).toBe(false);
    surface = "w9:p2";
    await show("one");
    expect(d.disposed).toBe(true);
    expect(nodes).toHaveLength(3);
    expect(host.contains(nodes[2])).toBe(true);
  });

  it("disposes the oldest xterm after parking four other projects", async () => {
    const panes = Array.from({ length: 6 }, () => makeTerminalDouble());
    for (const [index, pane] of panes.entries()) {
      await act(async () => root.render(
        <TerminalPane project={`parked-${index}`} agent="orchestrator" deps={pane.deps} />,
      ));
    }
    expect(panes.map(pane => pane.disposed)).toEqual([true, false, false, false, false, false]);
  });

  it("changes input permission without replacing its attachment", async () => {
    await render(d);
    await flush();
    await act(async () => root.render(<TerminalPane project="trantor" agent="codex" interactive={false} deps={d.deps} />));
    await act(async () => { d.emitData("x"); });
    expect(d.written).toEqual([]);
    await act(async () => { d.emitBytes([36, 32]); });
    expect(d.writes).toEqual([new Uint8Array([36, 32])]);
    await act(async () => root.render(<TerminalPane project="trantor" agent="codex" interactive deps={d.deps} />));
    d.emitData("y");
    expect(d.written).toEqual([{ sub: 42, data: "y" }]);
    expect(d.attached).toEqual(["pane-1"]);
    expect(d.detached).toEqual([]);
  });

  it("sends xterm input straight to term_write and detaches on unmount", async () => {
    await render(d);
    await flush();

    d.emitData("[A");
    expect(d.written).toEqual([{ sub: 42, data: "[A" }]);

    await flush();
    act(() => root.unmount());
    expect(d.detached).toEqual([42]);
    expect(d.disposed).toBe(true);
  });

  it("waits for the final paste write before detaching the original subscription", async () => {
    let finish!: (chunks: string) => void;
    const held = new Promise<string>(resolve => { finish = resolve; });
    const write = d.deps.termWrite;
    d.deps.termWrite = (sub, data) => { void write(sub, data); return held; };
    await render(d);
    d.emitData("last paste");
    act(() => root.unmount());
    await flush();
    expect(d.written).toEqual([{ sub: 42, data: "\x1b[200~last paste\x1b[201~" }]);
    expect(d.detached).toEqual([]);
    finish("1");
    await flush();
    expect(d.detached).toEqual([42]);
  });

  it("bounds teardown for a lost reply and ignores late completion", async () => {
    vi.useFakeTimers();
    try {
      let finish!: (chunks: string) => void;
      d.deps.termWrite = () => new Promise(resolve => { finish = resolve; });
      await render(d);
      d.emitData("held");
      act(() => root.unmount());
      expect(d.detached).toEqual([]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(d.detached).toEqual([42]);
      finish("1");
      await flush();
      expect(d.detached).toEqual([42]);
    } finally { vi.useRealTimers(); }
  });

  it("keeps grid terminals read-only while still streaming their pane", async () => {
    const grid = makeTerminalDouble();
    await act(async () => root.render(
      <TerminalPane project="trantor" agent="codex" interactive={false} deps={grid.deps} />,
    ));
    await flush();

    expect(grid.attached).toEqual(["pane-1"]);
    expect(grid.attachedMachines).toEqual([null]);
    grid.emitData("x");
    expect(grid.written).toEqual([]);
    expect(host.querySelector("[data-interactive='false']")).not.toBeNull();
  });

  it("attaches remote seats through their resolved machine", async () => {
    const remote = makeTerminalDouble({ surface: "w3:p2", surfaceMachine: "remotehost" });
    await act(async () => root.render(
      <TerminalPane project="trantor" agent="codex" peer={{ online: true, status: "working", machine: "remotehost" }} deps={remote.deps} />,
    ));
    await flush();

    expect(remote.attached).toEqual(["w3:p2"]);
    expect(remote.attachedMachines).toEqual(["remotehost"]);
    remote.emitData("x");
    expect(remote.written).toEqual([{ sub: 42, data: "x" }]);
  });

  it("states when the remote pane record is missing", async () => {
    const missing = makeTerminalDouble({ surface: null, surfaceMachine: "remotehost" });
    await act(async () => root.render(
      <TerminalPane project="trantor" agent="codex" peer={{ online: true, status: "working", machine: "remotehost" }} deps={missing.deps} />,
    ));
    await flush();

    expect(host.textContent).toContain("No herdr pane for codex was found on remotehost");
    expect(missing.attached).toEqual([]);
  });

  it("states SSH lookup errors instead of showing an empty terminal", async () => {
    const failed = makeTerminalDouble({ surface: null, surfaceError: "SSH to remotehost failed: timed out" });
    await act(async () => root.render(
      <TerminalPane project="trantor" agent="codex" peer={{ online: true, status: "working", machine: "remotehost" }} deps={failed.deps} />,
    ));
    await flush();

    expect(host.textContent).toContain("SSH to remotehost is unavailable");
    expect(host.textContent).toContain("timed out");
  });

  it("coalesces a printable multi-char burst into ONE bracketed paste", async () => {
    await render(d);
    await flush();

    d.emitData("hello ");
    d.emitData("world ");
    d.emitData("again");
    expect(d.written).toEqual([]); // buffered, nothing written mid-burst
    await new Promise(resolve => setTimeout(resolve, 45));
    expect(d.written).toEqual([{ sub: 42, data: "\x1b[200~hello world again\x1b[201~" }]);
  });

  it("records keystroke-to-echo latency when streamed bytes return", async () => {
    await render(d);
    await flush();

    d.emitData("x");
    await new Promise(resolve => setTimeout(resolve, 8));
    await act(async () => {
      d.emitBytes([120]);
      await Promise.resolve();
    });

    // #14351: the badge shows only when the echo is slow, so a fast echo is read off the pane's data attribute.
    const measured = Number(host.querySelector("[data-echo-ms]")?.getAttribute("data-echo-ms"));
    expect(host.textContent ?? "").not.toContain("echo ");
    console.log(`terminal_echo_latency_ms=${measured}`);
    expect(measured).toBeGreaterThanOrEqual(0);
    expect(measured).toBeLessThan(100);
  });

  it("parses a live PTY row at its original width until the split settles", async () => {
    let width = 132;
    const term = new Terminal({ cols: width, rows: 37 });
    d.deps.createSession = node => {
      term.open(node);
      return Object.assign(term, { fit: () => term.resize(width, 37) });
    };
    await render(d);
    width = 70;
    d.fireResize();
    const row = "a".repeat(131) + "Z";
    d.emitBytes(new TextEncoder().encode(row));
    await new Promise<void>(resolve => term.write("", resolve));
    const first = term.buffer.active.getLine(0)?.translateToString(true);
    expect({ cols: term.cols, firstRowLength: first?.length, cursorY: term.buffer.active.cursorY })
      .toEqual({ cols: 132, firstRowLength: 132, cursorY: 0 });
    await new Promise(resolve => setTimeout(resolve, 180));
    expect(term.cols).toBe(70);
    expect(d.resized).toEqual([{ sub: 42, cols: 70, rows: 37 }]);
  });

  it("drains queued footer cursor moves on the old grid before changing row count", async () => {
    let rows = 37;
    const term = new Terminal({ cols: 100, rows });
    const parsedRows: number[] = [];
    term.onWriteParsed(() => parsedRows.push(term.rows));
    d.deps.createSession = node => {
      term.open(node);
      return Object.assign(term, {
        drain: () => new Promise<void>(resolve => term.write("", resolve)),
        fit: () => term.resize(100, rows),
      });
    };
    await render(d);
    await new Promise(resolve => setTimeout(resolve, 20));
    parsedRows.length = 0;
    await act(async () => root.render(<TerminalPane project="trantor" agent="codex" interactive={false} deps={d.deps} />));
    rows = 20;
    await act(async () => {
      d.emitBytes(new TextEncoder().encode("\x1b[36;1HTip: continue\r\n? for shortcuts"));
      root.render(<TerminalPane project="trantor" agent="codex" interactive deps={d.deps} />);
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(parsedRows[0]).toBe(37);
    expect(term.rows).toBe(20);
    expect(d.resized).toEqual([{ sub: 42, cols: 100, rows: 20 }]);
  });

  it("waits for a measurable slot, then sends the initial grid with the attach", async () => {
    let measurable = false;
    const create = d.deps.createSession;
    d.deps.createSession = (...args) => {
      const session = create(...args);
      const fit = session.fit;
      session.fit = () => measurable ? fit() : false;
      return session;
    };
    await render(d);
    expect(d.attached).toEqual([]);
    measurable = true;
    d.setSessionSize(132, 37);
    d.fireResize();
    await flush();
    expect(d.attachSizes).toEqual([{ cols: 132, rows: 37 }]);
    expect(d.resized).toEqual([]);
  });

  it("keeps the spawn width until a pending attach finishes, then applies the restored window", async () => {
    let finish!: (sub: number) => void;
    const attached = new Promise<number>(resolve => { finish = resolve; });
    const attach = d.deps.termAttach;
    d.deps.termAttach = async (...args) => {
      await attach(...args);
      return attached;
    };
    await render(d);
    const fits = d.fits;
    d.setSessionSize(142, 38);
    d.fireResize();
    expect(d.fits).toBe(fits);
    expect(d.resized).toEqual([]);
    finish(42);
    await flush();
    expect(d.attachSizes).toEqual([{ cols: 100, rows: 30 }]);
    expect(d.resized).toEqual([{ sub: 42, cols: 142, rows: 38 }]);
  });

  it("refits on Chat to Terminal even without a resize event and keeps one attachment", async () => {
    const face = (interactive: boolean) => act(async () => root.render(
      <div inert={!interactive}><TerminalPane project="trantor" agent="codex" interactive={interactive} deps={d.deps} /></div>,
    ));
    await face(false);
    expect(d.attachSizes).toEqual([{ cols: 100, rows: 30 }]);
    d.setSessionSize(136, 32);
    await face(true);
    expect(d.resized).toEqual([{ sub: 42, cols: 136, rows: 32 }]);
    await face(false);
    await face(true);
    expect(d.attached).toEqual(["pane-1"]);
    expect(d.resized).toHaveLength(1);
  });

  it("collapses a divider-drag burst into ONE fit and pty resize with the settled size", async () => {
    await render(d);
    const initialFits = d.fits;
    for (let cols = 101; cols <= 120; cols++) {
      d.setSessionSize(cols, 30);
      d.fireResize();
    }
    expect(d.fits).toBe(initialFits);
    expect(d.resized).toEqual([]);
    await new Promise(resolve => setTimeout(resolve, 180));
    expect(d.fits).toBe(initialFits + 1);
    expect(d.resized).toEqual([{ sub: 42, cols: 120, rows: 30 }]);
  });

  it("a settled tick that repeats the already-sent size sends nothing", async () => {
    await render(d);
    await flush();
    expect(d.resized).toEqual([]);

    d.fireResize();
    d.fireResize();
    await new Promise(resolve => setTimeout(resolve, 180));
    expect(d.resized).toEqual([]);
  });

  it("an unmount mid-burst never sends the pending resize", async () => {
    await render(d);
    await flush();

    d.setSessionSize(140, 30);
    d.fireResize();
    act(() => root.unmount());
    await new Promise(resolve => setTimeout(resolve, 180));
    expect(d.resized).toEqual([]);
    expect(d.detached).toEqual([42]);
  });

  it("opens a project session when the ORCHESTRATOR has no pane", async () => {
    const empty = makeTerminalDouble({ surface: null });
    await act(async () => root.render(
      <TerminalPane project="trantor" agent="orchestrator" deps={empty.deps} />,
    ));
    await flush();

    expect(empty.attached).toEqual([]);

    await act(async () => {
      host.querySelector("button")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(empty.opened).toEqual(["trantor"]);
    expect(empty.attached).toEqual(["opened-pane"]);
  });

  // "Wake session" starts the OPERATOR's session. Offering it on a seat meant clicking it under
  // kimi opened your own session and rendered it under kimi's name.
  it("never offers to open a session on a SEAT that has no pane", async () => {
    const empty = makeTerminalDouble({ surface: null });
    await render(empty);
    await flush();

    expect(host.querySelector("button")).toBeNull();
    expect(host.textContent).toContain("trantor up codex");
    expect(empty.opened).toEqual([]);
  });

  it("reports an online peer with no local pane as running on its machine", async () => {
    const empty = makeTerminalDouble({ surface: null });
    await act(async () => root.render(
      <TerminalPane project="trantor" agent="codex" peer={{ online: true, status: "working", machine: "remotehost" }} deps={empty.deps} />,
    ));
    await flush();

    expect(host.textContent).toContain("codex is running on remotehost");
    expect(host.textContent).toContain("Live state: working");
    expect(host.textContent).not.toContain("not running");
    expect(host.textContent).not.toContain("trantor up");
    expect(empty.attached).toEqual([]);
  });

  it("reports an online peer without a machine label as running on another machine", async () => {
    const empty = makeTerminalDouble({ surface: null });
    await act(async () => root.render(
      <TerminalPane project="trantor" agent="codex" peer={{ online: true, status: "idle" }} deps={empty.deps} />,
    ));
    await flush();

    expect(host.textContent).toContain("codex is running on another machine");
    expect(host.textContent).toContain("Live state: idle");
  });

  it("keeps the start guidance when a peer without a local pane is offline", async () => {
    const empty = makeTerminalDouble({ surface: null });
    await act(async () => root.render(
      <TerminalPane project="trantor" agent="codex" peer={{ online: false, status: "offline", machine: "remotehost" }} deps={empty.deps} />,
    ));
    await flush();

    expect(host.textContent).toContain("it is not running under this crew");
    expect(host.textContent).toContain("trantor up codex");
  });

  it("attaches a local pane even when the peer also reports a machine", async () => {
    await act(async () => root.render(
      <TerminalPane project="trantor" agent="codex" peer={{ online: true, status: "working", machine: "remotehost" }} deps={d.deps} />,
    ));
    await flush();

    expect(d.attached).toEqual(["pane-1"]);
    expect(host.textContent).not.toContain("running on remotehost");
  });
});

describe("TerminalPane drag-drop (#5949, leak fixed #5949-bounce)", () => {
  let host: HTMLDivElement;
  let root: Root;
  let d: TerminalDouble;
  let sheet: HTMLDivElement | null = null;

  const render = () =>
    act(async () => root.render(<TerminalPane project="trantor" agent="codex" deps={d.deps} />));

  // elementFromPoint decides "over this pane": point it at the pane's own host div, or at a
  // floating sheet ABOVE the pane to reproduce the leak (a rectangle test passed then, too).
  const pointInsidePane = () => {
    document.elementFromPoint = () => document.querySelector('[data-pane] > div');
  };
  const pointAtCoveringSheet = () => {
    sheet = document.createElement("div");
    sheet.setAttribute("data-testid", "sheet");
    document.body.appendChild(sheet);
    document.elementFromPoint = () => sheet;
  };

  beforeEach(() => {
    d = makeTerminalDouble();
    sheet = null;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    clearMocks();
    act(() => root.unmount());
    host.remove();
    sheet?.remove();
    sheet = null;
    document.elementFromPoint = () => null;
  });

  it("traces only the first over and rearms after leave without writing paths (#15451)", async () => {
    const lines: string[] = [];
    mockWindows("main");
    mockIPC((cmd, args) => {
      if (cmd === "plugin:window|scale_factor") return 2;
      if (cmd === "app_log") lines.push(JSON.stringify(args));
      return null;
    });
    await render();
    await flush();
    pointInsidePane();
    await act(async () => {
      d.emitDragDrop({ type: "enter", paths: [], position: { x: 1, y: 2 } });
      for (let x = 0; x < 30; x += 1) d.emitDragDrop({ type: "over", position: { x, y: 3 } });
      d.emitDragDrop({ type: "leave" });
      d.emitDragDrop({ type: "enter", paths: [], position: { x: 1, y: 2 } });
      d.emitDragDrop({ type: "over", position: { x: 4, y: 5 } });
      d.emitDragDrop({ type: "drop", paths: [], position: { x: 6, y: 7 } });
    });
    await flush();
    const lifecycle = lines.filter(line => line.includes("drag #15451 frontend pane(codex)"));
    expect(lifecycle).toHaveLength(6);
    expect(lifecycle.filter(line => line.includes("phase=over"))).toHaveLength(2);
    expect(lifecycle.some(line => line.includes("phase=leave point=29,3 point_source=last"))).toBe(true);
    expect(lifecycle.every(line => line.includes("scale=2"))).toBe(true);
    expect(d.written).toEqual([]);
  });

  it("a dropped file is written shell-quoted with a trailing space, like typed input", async () => {
    await render();
    await act(async () => { await Promise.resolve(); }); // attach resolves
    pointInsidePane();
    act(() => { d.emitDragDrop({ type: "enter", paths: [], position: { x: 10, y: 10 } }); });
    expect(host.querySelector("[data-drag-over]")?.getAttribute("data-drag-over")).toBe("true");
    act(() => { d.emitDragDrop({ type: "drop", paths: ["/Users/me/My Shot.png"], position: { x: 10, y: 10 } }); });
    expect(host.querySelector("[data-drag-over]")?.getAttribute("data-drag-over")).toBe("false");
    const dropped = d.written.slice(d.written.length - 1);
    expect(dropped).toHaveLength(1);
    expect(dropped[0].sub).toBe(42);
    expect(dropped[0].data).toBe("'/Users/me/My Shot.png' ");
  });

  it("several dropped paths arrive space-separated, quotes spelled the POSIX way", async () => {
    await render();
    await act(async () => { await Promise.resolve(); });
    pointInsidePane();
    act(() => { d.emitDragDrop({ type: "drop", paths: ["/a b.png", "/c's d.md"], position: { x: 1, y: 1 } }); });
    expect(d.written[d.written.length - 1]?.data).toBe(quotePaths(["/a b.png", "/c's d.md"]) + " ");
  });

  it("a drop on a sheet covering the pane writes NOTHING — the topmost element decides", async () => {
    await render();
    await act(async () => { await Promise.resolve(); });
    pointAtCoveringSheet();
    const writesBefore = d.written.length;
    act(() => { d.emitDragDrop({ type: "enter", paths: [], position: { x: 10, y: 10 } }); });
    // the ring stays OFF: the topmost element is the sheet, not this pane
    expect(host.querySelector("[data-drag-over]")?.getAttribute("data-drag-over")).toBe("false");
    act(() => { d.emitDragDrop({ type: "drop", paths: ["/Users/me/PRD.md"], position: { x: 10, y: 10 } }); });
    expect(d.written.length).toBe(writesBefore);
  });

  it("a drop with no position is never ours", async () => {
    await render();
    await act(async () => { await Promise.resolve(); });
    const writesBefore = d.written.length;
    act(() => { d.emitDragDrop({ type: "drop", paths: ["/Users/me/x.png"], position: undefined }); });
    expect(d.written.length).toBe(writesBefore);
  });

  it("unicode paths survive byte-for-byte", async () => {
    await render();
    await act(async () => { await Promise.resolve(); });
    pointInsidePane();
    act(() => { d.emitDragDrop({ type: "drop", paths: ["/Users/me/照片.md"], position: { x: 1, y: 1 } }); });
    expect(d.written[d.written.length - 1]?.data).toBe("'/Users/me/照片.md' ");
  });
});

// #14686: @xterm/addon-webgl 0.19 is built for xterm 6. Under xterm 5 its dispose read
// `_core._store`, threw, never reinstalled the DOM renderer and leaked the GL context. WebKit then
// evicted the oldest live context, the parked-and-reattached orchestrator terminal, which went
// blank or lost most of its glyphs. The pair below must stay matched.
describe("xterm WebGL addon pairing (#14686)", () => {
  // happy-dom leaves import.meta.url unusable as a file path; vitest runs from the desktop root.
  const modules = join(process.cwd(), "node_modules");
  const pkgVersion = (name: string) =>
    // SAFETY: every npm package.json carries a string "version"; only that field is read.
    (JSON.parse(readFileSync(join(modules, name, "package.json"), "utf8")) as { version: string }).version;

  it("installs the addon line built for the installed xterm major", () => {
    const xtermMajor = pkgVersion("@xterm/xterm").split(".")[0];
    const webglMinor = pkgVersion("@xterm/addon-webgl").split(".").slice(0, 2).join(".");
    expect({ xtermMajor, webglMinor }).toEqual({ xtermMajor: "5", webglMinor: "0.18" });
  });

  it("ships an addon whose dispose never reaches the xterm 6 internal that threw", () => {
    const bundle = readFileSync(join(modules, "@xterm/addon-webgl/lib/addon-webgl.js"), "utf8");
    expect(bundle.includes("_core._store")).toBe(false);
  });

  it("recovers from a lost context by dropping the addon and repainting every row", () => {
    const calls: string[] = [];
    const term = { rows: 24, refresh: (start: number, end: number) => { calls.push(`refresh ${start}-${end}`); } };
    recoverFromContextLoss(term, { dispose: () => { calls.push("dispose"); } });
    expect(calls).toEqual(["dispose", "refresh 0-23"]);
  });

  it("still repaints when the addon's own dispose throws", () => {
    const calls: string[] = [];
    const term = { rows: 10, refresh: (start: number, end: number) => { calls.push(`refresh ${start}-${end}`); } };
    recoverFromContextLoss(term, { dispose: () => { throw new TypeError("_store is undefined"); } });
    expect(calls).toEqual(["refresh 0-9"]);
  });
});

describe("terminal selection and links (#16429)", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    localStorage.clear();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    clearMocks();
  });

  it("enables Option selection in both terminal surfaces", () => {
    const terminal = new Terminal(TERMINAL_SELECTION_OPTIONS);
    expect(terminal.options.macOptionClickForcesSelection).toBe(true);
    terminal.dispose();
    for (const file of ["TerminalPane.tsx", "../../v2/ui/BottomPanel/xtermShell.ts"]) {
      const source = readFileSync(join(import.meta.dirname, file), "utf8");
      expect(source).toContain("...TERMINAL_SELECTION_OPTIONS");
      expect(source).toContain("attachTerminalInteraction(term,");
      expect(source).toContain("terminalDataAllowed(data)");
      expect(source).toContain("copyTerminalSelection(");
    }
  });

  it("defaults plain drag off, switches live, forces single/double clicks and blocks all mouse protocols", async () => {
    await act(async () => root.render(<TerminalSelectionRow />));
    const toggle = host.querySelector<HTMLButtonElement>("[role=switch]")!;
    expect(toggle.getAttribute("aria-label")).toBe("Select text with a plain drag");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    const ordinary = new MouseEvent("mousedown", { button: 0 });
    forcePlainDrag(ordinary, true);
    expect(ordinary.altKey).toBe(false);
    const reports = ["\x1b[M !!", "\x1b[<0;10;3M", "\x1b[<0;10;3m", "\x1b[32;10;3M"];
    reports.forEach(report => expect(terminalDataAllowed(report)).toBe(true));
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(plainDragEnabled()).toBe(true);
    for (const detail of [1, 2]) {
      const event = new MouseEvent("mousedown", { button: 0, detail });
      forcePlainDrag(event, true, plainDragEnabled(), true);
      expect(event.altKey).toBe(true);
      expect(event.shiftKey).toBe(false);
      expect(event.detail).toBe(detail);
    }
    const linux = new MouseEvent("mousedown", { button: 0 });
    forcePlainDrag(linux, true, true, false);
    expect(linux.shiftKey).toBe(true);
    expect(linux.altKey).toBe(false); // keep ordinary selection, not rectangular selection
    const noTracking = new MouseEvent("mousedown", { button: 0 });
    forcePlainDrag(noTracking, false);
    expect(noTracking.shiftKey).toBe(false);
    reports.forEach(report => expect(terminalDataAllowed(report)).toBe(false));
    for (const data of ["a", "\x03", "\x1b[A", "pasted text", "\x1b[200~paste\x1b[201~"]) expect(terminalDataAllowed(data)).toBe(true);
    await act(async () => toggle.click());
    reports.forEach(report => expect(terminalDataAllowed(report)).toBe(true));
  });

  it("copies a selection on Cmd-C once and leaves Ctrl-C and unselected input alone", async () => {
    const copied: string[] = [];
    const copy = async (text: string) => { copied.push(text); };
    const key = (type: string, metaKey = true, ctrlKey = false) => new KeyboardEvent(type, { key: "c", metaKey, ctrlKey, cancelable: true });
    const down = key("keydown");
    expect(copyTerminalSelection(down, "selected\ntext", copy)).toBe(true);
    expect(down.defaultPrevented).toBe(true);
    expect(copyTerminalSelection(key("keyup"), "selected\ntext", copy)).toBe(true);
    expect(copyTerminalSelection(key("keydown", false, true), "selected", copy)).toBe(false);
    expect(copyTerminalSelection(key("keydown"), "", copy)).toBe(false);
    expect(copied).toEqual(["selected\ntext"]);
  });

  it("offers Add to chat for xterm selection even when input is read-only", async () => {
    const d = makeTerminalDouble();
    const create = d.deps.createSession;
    let selected = "";
    let changed = () => {};
    d.deps.createSession = (node, context) => ({ ...create(node, context), getSelection: () => selected,
      onSelectionChange: callback => { changed = callback; return { dispose() { changed = () => {}; } }; } });
    const drafts: string[] = [];
    const off = watchSelectionDraft("trantor", text => drafts.push(text));
    try {
      await act(async () => root.render(<TerminalPane project="trantor" agent="codex" interactive={false} deps={d.deps} />));
      await act(async () => { selected = "word from terminal"; changed(); });
      const add = [...host.querySelectorAll("button")].find(button => button.textContent === "Add to chat");
      expect(add).toBeDefined();
      await act(async () => add!.click());
      expect(drafts).toEqual(["Terminal codex · pane pane-1\n```\nword from terminal\n```"]);
      d.emitData("x");
      expect(d.written).toEqual([]);
      await act(async () => { selected = ""; changed(); });
      expect(host.textContent).not.toContain("Add to chat");
    } finally { off(); }
  });

  it("dismisses the first-use hint across terminal visits", async () => {
    const d = makeTerminalDouble();
    await act(async () => root.render(<TerminalPane project="hint-a" agent="codex" deps={d.deps} />));
    expect(host.textContent).toMatch(/Hold (Option|Shift) to select/);
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Dismiss terminal selection hint']")!.click());
    await act(async () => root.render(<TerminalPane project="hint-b" agent="codex" deps={d.deps} />));
    expect(host.textContent).not.toMatch(/Hold (Option|Shift) to select/);
  });

  it("finds URLs across wrapped lines and file locations after wide characters", async () => {
    const term = new Terminal({ cols: 24, rows: 8 });
    const opened: Link[] = [];
    try {
      await new Promise<void>(resolve => term.write("界 https://example.com/long/path\r\nsrc/main.ts:12:4", resolve));
      const provider = terminalLinkProvider(term, link => opened.push(link));
      const linksAt = (y: number) => new Promise<ILink[]>(resolve => provider.provideLinks(y, links => resolve(links ?? [])));
      const [url] = await linksAt(1);
      expect(url.text).toBe("https://example.com/long/path");
      expect(url.range).toEqual({ start: { x: 4, y: 1 }, end: { x: 8, y: 2 } });
      expect((await linksAt(2))[0].text).toBe(url.text);
      url.activate(new MouseEvent("click"), url.text);
      expect(opened).toEqual([]);
      url.activate(new MouseEvent("click", { metaKey: true }), url.text);
      const [path] = await linksAt(3);
      path.activate(new MouseEvent("click", { ctrlKey: true }), path.text);
      expect(opened.map(link => [link.kind, link.href, link.line, link.col])).toEqual([
        ["url", "https://example.com/long/path", undefined, undefined], ["path", "src/main.ts", 12, 4],
      ]);
    } finally { term.dispose(); }
  });

  it("opens URLs through Tauri and files through the workspace intent with their seat and location", async () => {
    const urls: unknown[] = [];
    mockIPC((command, args) => {
      if (command === "plugin:opener|open_url") { urls.push(args); return; }
      if (command === "resolve_link_path") return { path: "src/main.ts", dir: false, inside: true };
      throw new Error(`Unexpected command ${command}`);
    });
    await openTerminalLink("trantor", { kind: "url", href: "https://example.com", label: "https://example.com", pending: false });
    expect(urls).toEqual([expect.objectContaining({ url: "https://example.com" })]);
    await openTerminalLink("trantor", { kind: "path", href: "src/main.ts", label: "src/main.ts:12:4", line: 12, col: 4, pending: true }, "codex");
    expect(takeOpenIntent("trantor")).toEqual({ kind: "file", path: "src/main.ts", line: 12, col: 4, seat: "codex" });
  });
});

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
import { Terminal } from "@xterm/xterm";
import { recoverFromContextLoss, TerminalPane } from "./TerminalPane";
import { quotePaths } from "./quotePaths";
import { installResizeObserver, makeTerminalDouble, type TerminalDouble } from "./terminalDouble";

// SAFETY: React reads this flag off the global object to enable act(); it is not in lib.dom's
// typing because it is React's own contract, not a platform API. The assertion only widens
// globalThis by that one boolean and writes it, so nothing else is reinterpreted.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

installResizeObserver();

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

  it("attaches the selected herdr surface and streams bytes into xterm", async () => {
    await render(d);
    await flush();

    expect(d.attached).toEqual(["pane-1"]);
    d.emitBytes([36, 32]);
    expect(d.writes).toEqual([new Uint8Array([36, 32])]);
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
    d.deps.createSession = node => { nodes.push(node); return create(node); };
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

  it("fits and resizes the pty after attach and container resize", async () => {
    await render(d);
    await flush();

    expect(d.resized).toEqual([{ sub: 42, cols: 100, rows: 30 }]);
    d.fireResize();
    expect(d.resized[d.resized.length - 1]).toEqual({ sub: 42, cols: 100, rows: 30 });
  });

  // #10028: every pty resize SIGWINCHes the attached TUI into a full-screen repaint — a divider
  // drag emits dozens of ticks, and the pane's ~4KB frames at every intermediate width arrived
  // interleaved (the doubled columns). The contract: ticks fit xterm every time but the pty
  // resize is debounced to ONE send carrying the FINAL size, after the burst settles.
  it("collapses a divider-drag burst into ONE pty resize with the settled size", async () => {
    await render(d);
    await flush();
    expect(d.resized).toEqual([{ sub: 42, cols: 100, rows: 30 }]);

    for (let cols = 101; cols <= 120; cols++) {
      d.setSessionSize(cols, 30);
      d.fireResize();
    }
    // mid-burst: xterm kept fitting (live reflow), the pty heard nothing
    expect(d.fits).toBeGreaterThanOrEqual(21);
    expect(d.resized).toEqual([{ sub: 42, cols: 100, rows: 30 }]);

    await new Promise(resolve => setTimeout(resolve, 180));
    expect(d.resized).toEqual([
      { sub: 42, cols: 100, rows: 30 },
      { sub: 42, cols: 120, rows: 30 },
    ]);
  });

  it("a settled tick that repeats the already-sent size sends nothing", async () => {
    await render(d);
    await flush();
    expect(d.resized).toEqual([{ sub: 42, cols: 100, rows: 30 }]);

    d.fireResize();
    d.fireResize();
    await new Promise(resolve => setTimeout(resolve, 180));
    expect(d.resized).toEqual([{ sub: 42, cols: 100, rows: 30 }]);
  });

  it("an unmount mid-burst never sends the pending resize", async () => {
    await render(d);
    await flush();

    d.setSessionSize(140, 30);
    d.fireResize();
    act(() => root.unmount());
    await new Promise(resolve => setTimeout(resolve, 180));
    expect(d.resized).toEqual([{ sub: 42, cols: 100, rows: 30 }]);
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

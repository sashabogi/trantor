// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { Terminal } from "@xterm/xterm";
import { flatCells, letterRows, type GlyphReading } from "./glyphProbe";
import { GLYPH_CHECK_MS, ownAtlasFont, watchGlyphs } from "./terminalGlyphs";
import { redrawTerminals } from "./terminalRedraw";
import { installResizeObserver, makeTerminalDouble } from "./terminalDouble";
import { TerminalPane } from "./TerminalPane";

// SAFETY: React's test-only act flag is not part of the standard globalThis type.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
installResizeObserver();

const good: GlyphReading = { read: 40, missing: 0 };
const blank: GlyphReading = { read: 40, missing: 36 };

describe("a terminal whose letters vanished", () => {
  let host: HTMLDivElement;
  let traces: string[];
  let stop: (() => void) | undefined;

  function watch(reading: GlyphReading | null) {
    const state = { reading, reads: 0, atlases: 0, refreshes: 0, loads: 0, disposed: 0, lose: () => {} };
    let render = () => {};
    let font = "";
    const term = {
      rows: 24,
      options: {
        get fontFamily() { return font; },
        // A new family is what makes xterm build a new atlas and draw every row again.
        set fontFamily(next: string) { if (next !== font) { font = next; state.atlases++; render(); } },
      },
      refresh() { state.refreshes++; render(); },
      onRender(run: (rows: { start: number; end: number }) => void) {
        render = () => run({ start: 0, end: 23 });
        return { dispose() { render = () => {}; } };
      },
    };
    const glyphs = watchGlyphs(term, host, {
      load() {
        state.loads++;
        return {
          dispose() { state.disposed++; },
          onContextLoss(run) { state.lose = () => run(); return { dispose() {} }; },
        };
      },
      read() { state.reads++; return state.reading; },
    });
    stop = glyphs.dispose;
    return { state, glyphs };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    traces = [];
    mockIPC((command, payload) => {
      if (command !== "app_log") return null;
      // SAFETY: app_log is invoked with { line }.
      const { line } = payload as { line: string };
      traces.push(line);
      return null;
    });
    host = document.createElement("div");
    document.body.append(host);
  });
  afterEach(() => { stop?.(); stop = undefined; host.remove(); clearMocks(); vi.useRealTimers(); });

  it("gives every terminal an atlas no other terminal shares", () => {
    expect(ownAtlasFont()).not.toBe(ownAtlasFont());
    expect(ownAtlasFont()).toMatch(/^"JetBrains Mono"/);
  });

  it.each([
    ["the window comes to the front", () => window.dispatchEvent(new Event("focus"))],
    ["the page is visible again", () => document.dispatchEvent(new Event("visibilitychange"))],
    ["the menu asks for it", () => redrawTerminals()],
    ["the WebGL context comes back", () => host.dispatchEvent(new Event("webglcontextrestored"))],
  ])("draws from a new atlas when %s", (_, happen) => {
    const { state } = watch(good);
    happen();
    vi.advanceTimersByTime(1);
    expect(state.atlases).toBe(1);
    expect(host.dataset.terminalGlyphs).toBe("ok");
    expect(host.dataset.terminalRepaired).toBeUndefined();
  });

  it("draws again after the Mac slept", () => {
    const { state } = watch(good);
    vi.setSystemTime(Date.now() + 3_600_000);
    vi.advanceTimersByTime(GLYPH_CHECK_MS + 1);
    expect(state.atlases).toBe(1);
  });

  it("reads back once per check, never on other frames, and leaves good letters alone", () => {
    const { state } = watch(good);
    vi.advanceTimersByTime(GLYPH_CHECK_MS);
    expect(state.reads).toBe(1);
    expect(state.atlases).toBe(0);
    vi.advanceTimersByTime(GLYPH_CHECK_MS - 1);
    expect(state.reads).toBe(1);
  });

  it("finds missing letters by itself and draws them again", () => {
    const { state } = watch(blank);
    vi.advanceTimersByTime(GLYPH_CHECK_MS);
    expect(state.reads).toBe(1);
    state.reading = good;
    vi.advanceTimersByTime(1);
    expect(state.atlases).toBe(1);
    expect(state.disposed).toBe(0);
    expect(host.dataset.terminalGlyphs).toBe("ok");
    expect(host.dataset.terminalRepaired).toBe("true");
    expect(traces).toEqual(["terminal glyphs missing (36 of 40 letters read back blank); drawing them again"]);
  });

  it("moves to the DOM renderer when a new atlas does not help, and the menu tries WebGL again", () => {
    const { state } = watch(blank);
    vi.advanceTimersByTime(GLYPH_CHECK_MS + 1);
    expect(state.disposed).toBe(1);
    expect(host.dataset.terminalGlyphs).toBe("dom");
    expect(traces[1]).toContain("falling back to the DOM renderer");
    state.reading = good;
    redrawTerminals();
    vi.advanceTimersByTime(1);
    expect(state.loads).toBe(2);
    expect(host.dataset.terminalGlyphs).toBe("ok");
  });

  it("moves to the DOM renderer when the context stays lost", () => {
    const { state } = watch(good);
    state.lose();
    expect(state.disposed).toBe(1);
    expect(host.dataset.terminalGlyphs).toBe("dom");
  });

  it("does no work while the pane is hidden", () => {
    const { state } = watch(blank);
    host.hidden = true;
    window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(GLYPH_CHECK_MS * 2);
    expect([state.reads, state.atlases, state.refreshes]).toEqual([0, 0, 0]);
  });
});

describe("reading letters back", () => {
  it("samples the rows with the most letters and skips cells that may look empty", async () => {
    const term = new Terminal({ cols: 20, rows: 5, allowProposedApi: true });
    await new Promise<void>(done => term.write("ab\r\nhello world\r\n\x1b[8mhidden\x1b[0m\r\n\x1b[41mfilled\x1b[0m\r\n\x1b[30mdark\x1b[32mgreen", done));
    expect(letterRows(term)).toEqual([
      { row: 1, cols: [0, 1, 2, 3, 4, 6, 7, 8, 9, 10] },
      { row: 4, cols: [4, 5, 6, 7, 8] },
    ]);
    term.dispose();
  });

  it("counts a cell of one flat colour as missing", () => {
    const width = 24, height = 10;
    const pixels = new Uint8Array(width * height * 4).fill(20);
    pixels[(5 * width + 12) * 4] = 200;
    expect(flatCells(pixels, width, height, 8, [0, 1, 2])).toBe(2);
  });
});

it("draws again each time the pane is shown", async () => {
  const double = makeTerminalDouble();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let redraws = 0;
  double.deps.createSession = node => {
    const terminal = new Terminal({ cols: 60, rows: 20 });
    terminal.open(node);
    return Object.assign(terminal, { fit() {}, viewport: terminal, redraw() { redraws++; } });
  };
  const show = (visible: boolean) => act(async () => root.render(
    <div inert={!visible}><TerminalPane project="shown" agent="orchestrator" interactive={visible} deps={double.deps} /></div>,
  ));
  await show(true);
  const first = redraws;
  await show(true);
  expect(redraws).toBe(first);
  await show(false);
  expect(redraws).toBe(first);
  await show(true);
  expect(redraws).toBe(first + 1);
  await act(async () => root.unmount());
  host.remove();
});

// Keeps the terminal's letters visible. WebKit can replace its GPU process under a running app: every
// canvas comes back empty and the WebGL context is restored. The addon then takes a new glyph atlas only
// if no other terminal shares the old one, so a shared atlas stayed empty and its letters never came back.
import { WebglAddon } from "@xterm/addon-webgl";
import type { Terminal } from "@xterm/xterm";
import { invoke } from "@tauri-apps/api/core";
import { readGlyphs, type GlyphReading } from "./glyphProbe";
import { onRedrawTerminals } from "./terminalRedraw";
import { TERMINAL_FONT } from "./terminalTheme";

export const GLYPH_CHECK_MS = 30_000;

type Term = Pick<Terminal, "options" | "refresh" | "rows" | "onRender">;
type Renderer = Pick<WebglAddon, "dispose" | "onContextLoss">;
type Deps = { load(): Renderer; read(): GlyphReading | null };

const trace = (line: string) => { void invoke("app_log", { line: `terminal ${line}` }).catch(() => {}); };

let atlases = 0;
/** xterm shares one atlas between terminals with equal options and builds a new one when they change.
 *  The last family exists nowhere, so it only gives this terminal an atlas of its own. */
export const ownAtlasFont = () => `${TERMINAL_FONT.fontFamily}, "trantor-atlas-${++atlases}"`;

/** Drop the addon (xterm swaps its DOM renderer back in) and repaint every row, since the fallback
 *  renderer starts empty and would otherwise wait for new output. */
export function recoverFromContextLoss(
  term: Pick<Term, "refresh" | "rows">,
  addon: { dispose(): void },
  why = "#14686 webgl context lost",
): void {
  trace(`${why}; falling back to the DOM renderer`);
  try { addon.dispose(); } catch { /* already gone */ }
  try { term.refresh(0, Math.max(0, term.rows - 1)); } catch { /* terminal disposed meanwhile */ }
}

function loadWebgl(term: Terminal) {
  const addon = new WebglAddon();
  term.loadAddon(addon);
  return addon;
}

export function keepGlyphs(term: Terminal, host: HTMLElement) {
  return watchGlyphs(term, host, { load: () => loadWebgl(term), read: () => readGlyphs(term) });
}

export function watchGlyphs(term: Term, host: HTMLElement, deps: Deps) {
  // Only hold an addon that loadAddon accepted: disposing one that never activated throws.
  let webgl: Renderer | null = null;
  let queued: ReturnType<typeof setTimeout> | undefined;
  let due = false;
  let repaired = false;
  let lastTick = Date.now();

  const show = (state: "checking" | "ok" | "empty" | "dom") => { host.dataset.terminalGlyphs = state; };
  const visible = () => document.visibilityState === "visible" && host.isConnected && !host.closest("[hidden], [inert], .hidden");
  const useDom = (addon: Renderer, why?: string) => {
    webgl = null;
    recoverFromContextLoss(term, addon, why);
    show("dom");
  };
  const start = () => {
    try {
      const addon = deps.load();
      // #14686: a lost context must drop the addon, or xterm keeps drawing into a dead surface.
      addon.onContextLoss(() => useDom(addon));
      webgl = addon;
    } catch { show("dom"); }
  };
  // A task, not a frame callback: the new atlas clears the canvas, and the next frame fills it before it shows.
  const redraw = () => {
    if (queued !== undefined) return;
    if (webgl) show("checking");
    queued = setTimeout(() => {
      queued = undefined;
      due = true;
      if (webgl) term.options.fontFamily = ownAtlasFont();
      else term.refresh(0, Math.max(0, term.rows - 1));
    });
  };
  const check = () => {
    if (!due || !webgl || !visible()) return;
    due = false;
    const reading = deps.read();
    if (!reading?.read) return show("empty");
    if (reading.missing <= reading.read / 10) {
      repaired = false;
      return show("ok");
    }
    host.dataset.terminalRepaired = "true";
    const why = `glyphs missing (${reading.missing} of ${reading.read} letters read back blank)`;
    if (repaired) return useDom(webgl, why);
    repaired = true;
    trace(`${why}; drawing them again`);
    redraw();
  };

  const front = () => { if (visible()) redraw(); };
  const restored = () => { trace("webgl context restored; drawing the glyphs again"); redraw(); };
  const tick = () => {
    const now = Date.now();
    const slept = now - lastTick > GLYPH_CHECK_MS * 3;
    lastTick = now;
    if (slept) return front();
    if (!webgl || !visible()) return;
    due = true;
    term.refresh(0, 0);
  };
  start();
  const rendered = term.onRender(check);
  const timer = setInterval(tick, GLYPH_CHECK_MS);
  const offMenu = onRedrawTerminals(() => {
    if (!visible()) return;
    if (!webgl) start();
    repaired = false;
    redraw();
  });
  window.addEventListener("focus", front);
  document.addEventListener("visibilitychange", front);
  host.addEventListener("webglcontextrestored", restored, true);
  return {
    redraw,
    dispose() {
      clearTimeout(queued);
      clearInterval(timer);
      rendered.dispose();
      offMenu();
      window.removeEventListener("focus", front);
      document.removeEventListener("visibilitychange", front);
      host.removeEventListener("webglcontextrestored", restored, true);
      webgl?.dispose();
    },
  };
}

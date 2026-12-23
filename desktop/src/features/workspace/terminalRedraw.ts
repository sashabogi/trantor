const REDRAW = "trantor:redraw-terminal";

/** Draws every terminal on screen again, for the "Redraw terminal" menu entry. */
export function redrawTerminals() {
  window.dispatchEvent(new Event(REDRAW));
}

export function onRedrawTerminals(run: () => void) {
  window.addEventListener(REDRAW, run);
  return () => window.removeEventListener(REDRAW, run);
}

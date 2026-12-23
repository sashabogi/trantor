// Runs `fn` each time this window comes to the front. The Browser tab's native page can hold the
// keyboard, and then the DOM never sees a focus event, so Tauri's own window event decides.
import { getCurrentWindow } from "@tauri-apps/api/window";

export function onAppFront(fn: () => void): () => void {
  let alive = true;
  let stop: (() => void) | undefined;
  const release = (off: () => void) => {
    try { void Promise.resolve(off()).catch(() => {}); } catch { /* the window is already gone */ }
  };
  const useDom = () => {
    if (!alive) return;
    window.addEventListener("focus", fn);
    stop = () => window.removeEventListener("focus", fn);
  };
  try {
    getCurrentWindow().onFocusChanged(({ payload: focused }) => { if (alive && focused) fn(); })
      .then(off => { if (alive) stop = () => release(off); else release(off); })
      .catch(useDom);
  } catch { useDom(); }
  return () => { alive = false; stop?.(); };
}

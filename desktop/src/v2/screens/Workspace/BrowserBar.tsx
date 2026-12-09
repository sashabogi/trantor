import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { BrowserFailurePage } from "./BrowserFailurePage";
import { BrowserToolbar } from "./BrowserToolbar";
import { hostOf } from "./browserModel";
import "../../theme.css";
import { useBrowser } from "./useBrowser";

/** Controls for the native pop-out; page placement belongs to Rust, never this webview. */
export function BrowserBar({ project }: { project: string }) {
  const browser = useBrowser(project);
  const root = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(window.innerWidth < 640);
  const [error, setError] = useState<string | null>(null);
  const page = browser.state.pages.find(p => p.id === browser.state.active_page);
  const failure = page?.error;
  const title = (page ? page.title : browser.state.title) || hostOf(page?.url || browser.state.url || "");

  useEffect(() => {
    void getCurrentWindow().setTitle(`${title} · ${project} browser`).catch(() => {});
  }, [title, project, browser.state.active_page]);

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    let lastHeight = 0;
    const measure = () => {
      setNarrow(window.innerWidth < 640);
      let bottom = el.getBoundingClientRect().bottom;
      for (const child of el.querySelectorAll<HTMLElement>("*")) {
        bottom = Math.max(bottom, child.getBoundingClientRect().bottom);
      }
      const height = Math.min(640, Math.max(72, Math.ceil(bottom)));
      if (height === lastHeight) return;
      lastHeight = height;
      void invoke("browser_bar_resize", { project, height }).catch(() => {});
    };
    const resize = new ResizeObserver(measure);
    const observe = () => {
      resize.disconnect();
      resize.observe(el);
      for (const child of el.querySelectorAll<HTMLElement>("*")) resize.observe(child);
      measure();
    };
    const mutation = new MutationObserver(observe);
    mutation.observe(el, { childList: true, subtree: true, attributes: true, characterData: true });
    window.addEventListener("resize", measure);
    observe();
    return () => {
      resize.disconnect();
      mutation.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [project]);

  const putBack = () => {
    void invoke("browser_put_back", { project }).catch((reason: Error | string) => {
      setError(reason instanceof Error ? reason.message : String(reason));
    });
  };

  return <div ref={root} style={{ height: "auto" }} className="v2-root flex flex-col bg-[var(--v2-panel)] text-[var(--v2-text)]">
    <BrowserToolbar browser={browser} onPutBack={putBack} narrow={narrow} />
    {failure && <BrowserFailurePage failure={failure} onRetry={() => browser.commands.navigate(failure.url)} />}
    {error && <div role="alert" className="px-2 py-1 text-v2-small">Could not put the browser back: {error}</div>}
  </div>;
}

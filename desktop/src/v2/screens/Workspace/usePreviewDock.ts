import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openInBrowserTab } from "../../shell/openInBrowserTab";
import { BROWSER_REVEAL_EVENT, BROWSER_STATE_EVENT, type BrowserState } from "./browserModel";
import { autoPreviewEnabled, usePreviewColumn } from "./chatColumnState";
import { originOf, previewStore, type SeatPreview } from "./previewStore";
import { browserHasPage } from "./tabState";

function pageUrl(state: BrowserState) {
  const page = state.pages?.find(p => p.id === state.active_page);
  return page?.error?.url || state.url || page?.url || "";
}

export function usePreviewDock(project: string, previews: SeatPreview[], onReveal: () => void) {
  const preference = usePreviewColumn();
  const [held, setHeld] = useState({ project, present: false, url: "", error: "" });
  const current = held.project === project;
  const url = current ? held.url : "";
  const present = current && held.present;
  const open = present && preference.open;
  const setOpen = useCallback((value: boolean) => {
    preference.setOpen(value);
    if (value) setHeld(h => ({ ...h, project, present: true }));
  }, [project, preference.setOpen]);
  const reveal = useCallback(() => { setOpen(true); onReveal(); }, [setOpen, onReveal]);
  useEffect(() => {
    let alive = true;
    let changed = false;
    let hadPage = false;
    setHeld({ project, present: false, url: "", error: "" });
    const state = listen<BrowserState>(BROWSER_STATE_EVENT, e => {
      if (!alive || e.payload.project !== project) return;
      changed = true;
      const present = browserHasPage(e.payload);
      const closedLastPage = hadPage && !present;
      hadPage = present;
      setHeld(h => {
        const next = { project, present: present || (!closedLastPage && h.project === project && h.present), url: pageUrl(e.payload), error: "" };
        return h.project === project && h.present === next.present && h.url === next.url && !h.error ? h : next;
      });
    });
    const show = listen<{ project: string }>(BROWSER_REVEAL_EVENT, e => {
      if (alive && e.payload.project === project) { changed = true; reveal(); }
    });
    void invoke<BrowserState>("browser_state", { project }).then(known => {
      if (alive && !changed && browserHasPage(known)) {
        hadPage = true;
        setHeld({ project, present: true, url: pageUrl(known), error: "" });
        if (preference.open) onReveal();
      }
    }).catch(() => {});
    return () => {
      alive = false;
      for (const off of [state, show]) void off.then(stop => stop()).catch(() => {});
    };
  }, [project, reveal]);

  const running = previews.filter(p => p.running && !p.machine);
  const matching = (p: SeatPreview) => !p.machine && URL.canParse(url) && originOf(p.url) === originOf(url);
  const active = running.find(matching) ?? previews.find(matching);
  const choose = useCallback(async (preview: SeatPreview) => {
    if (!preview.running || preview.machine) return;
    try {
      await openInBrowserTab(project, preview.url);
      previewStore.opened(project, preview.seat, preview.url);
    } catch {
      setHeld(h => h.project === project ? { ...h, error: "Could not open preview. Select the server to retry." } : h);
    }
  }, [project]);
  const seen = useRef(new Set<SeatPreview>());
  useEffect(() => {
    const offered = previewStore.read(project).filter(p => p.running && p.offered && !p.machine);
    const fresh = offered.filter(p => !seen.current.has(p));
    seen.current = new Set(offered);
    if (fresh.length && autoPreviewEnabled()) void choose(fresh[fresh.length - 1]);
  }, [project, previews, choose]);
  const follow = (seat: string) => {
    const target = running.filter(p => p.seat === seat).pop();
    if (!target) return;
    if (active === target) reveal();
    else void choose(target);
  };
  return { open, setOpen, present, running, active, choose, follow, error: current ? held.error : "" };
}

export type PreviewDock = ReturnType<typeof usePreviewDock>;

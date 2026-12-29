import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openFoundServer, openInBrowserTab } from "../../shell/openInBrowserTab";
import { BROWSER_REVEAL_EVENT, BROWSER_STATE_EVENT, type BrowserState } from "./browserModel";
import { autoPreviewEnabled, readPreviewOpen, savePreviewOpen, usePreviewColumn } from "./chatColumnState";
import { previewKey, previewStore, serverUrls, servesUrl, type SeatPreview } from "./previewStore";
import { browserHasPage } from "./tabState";

function pageUrl(state: BrowserState) {
  const page = state.pages?.find(p => p.id === state.active_page);
  return page?.error?.url || state.url || page?.url || "";
}

export function usePreviewDock(project: string, previews: SeatPreview[], onReveal: () => void) {
  const preference = usePreviewColumn(project);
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
      const restore = !changed && readPreviewOpen(project);
      changed = true;
      const present = browserHasPage(e.payload);
      const closedLastPage = hadPage && !present;
      hadPage = present;
      if (closedLastPage) preference.setOpen(false);
      setHeld(h => {
        const next = { project, present: present || restore || (!closedLastPage && h.project === project && h.present), url: pageUrl(e.payload), error: "" };
        return h.project === project && h.present === next.present && h.url === next.url && !h.error ? h : next;
      });
      if (restore && !closedLastPage) onReveal();
    });
    const show = listen<{ project: string }>(BROWSER_REVEAL_EVENT, e => {
      if (!alive) return;
      if (e.payload.project === project) { changed = true; reveal(); }
      else savePreviewOpen(e.payload.project, true);
    });
    void invoke<BrowserState>("browser_state", { project }).then(known => {
      if (!alive || changed) return;
      changed = true;
      hadPage = browserHasPage(known);
      const restore = readPreviewOpen(project);
      setHeld({ project, present: hadPage || restore, url: pageUrl(known), error: "" });
      if (restore) onReveal();
    }).catch(() => {});
    return () => {
      alive = false;
      for (const off of [state, show]) void off.then(stop => stop()).catch(() => {});
    };
  }, [project, reveal]);

  const running = previews.filter(p => p.running && !p.machine);
  const matching = (p: SeatPreview) => URL.canParse(url) && servesUrl(p, url);
  // #17675: the browser closes a stopped server's pages nobody used. Only a kept page is explained.
  const asked = useRef(new Set<string>());
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    for (const p of previewStore.read(project)) {
      const key = previewKey(p);
      if (p.running || p.machine || asked.current.has(key)) continue;
      asked.current.add(key);
      void invoke<boolean | null>("browser_server_stopped", { project, urls: serverUrls(p) }).catch(() => true).then(keep => {
        if (keep === false) previewStore.forget(project, p);
        else setKept(held => new Set(held).add(key));
      });
    }
  }, [project, previews]);
  const active = running.find(matching) ?? previews.find(p => kept.has(previewKey(p)) && matching(p));
  // The page the operator typed or opened is a server they vouch for.
  useEffect(() => { if (URL.canParse(url)) previewStore.trust(project, url); }, [project, url]);
  const choose = useCallback(async (preview: SeatPreview) => {
    if (!preview.running || preview.machine) return;
    try {
      await openInBrowserTab(project, preview.url);
      previewStore.opened(project, preview.seat, preview.url);
    } catch {
      setHeld(h => h.project === project ? { ...h, error: "Could not open preview. Select the server to retry." } : h);
    }
  }, [project]);
  const seen = useRef(new Set<string>());
  useEffect(() => {
    const offered = previewStore.read(project).filter(p => p.running && p.offered && !p.machine);
    const fresh = offered.filter(p => !seen.current.has(previewKey(p)));
    seen.current = new Set(offered.map(previewKey));
    if (!fresh.length || !autoPreviewEnabled()) return;
    const found = fresh[fresh.length - 1];
    // It never navigates or covers a page that exists. The offer stays until the operator takes it.
    void openFoundServer(project, found.url).then(opened => {
      if (opened) previewStore.opened(project, found.seat, found.url);
    }).catch(() => {});
  }, [project, previews]);
  const offers = running.filter(p => p.offered && (p !== active || p.returned)).slice(-3);
  const follow = (seat: string) => {
    const target = running.filter(p => p.seat === seat).pop();
    if (!target) return;
    if (active === target) reveal();
    else void choose(target);
  };
  return { open, setOpen, present, running, offers, active, choose, follow, error: current ? held.error : "" };
}

export type PreviewDock = ReturnType<typeof usePreviewDock>;

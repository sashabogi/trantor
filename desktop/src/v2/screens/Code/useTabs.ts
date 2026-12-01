// Open documents of the Workspace centre (#13988, #14619): no permanent tab, so the strip can be
// empty. #14072: tabs carry a dirty mark (the dot on the strip) and a close that asks first when the
// tab holds unsaved text; a confirmed close discards the draft with the tab.
// #14619: the set is kept per project for the app session, so leaving the Workspace keeps it.
import { useCallback, useEffect, useState } from "react";
import { draftDrop } from "./drafts";
import type { CodeTab } from "./TabBar";

const sameTab = (a: CodeTab, b: CodeTab) => a.path === b.path && a.sha === b.sha && a.label === b.label && a.scope === b.scope && a.machine === b.machine;

/** An open tab is refreshed in place (a history tab's picked commit); a new one joins the end. */
export function openTab(tabs: CodeTab[], tab: CodeTab): CodeTab[] {
  const at = tabs.findIndex(t => t.id === tab.id);
  if (at < 0) return [...tabs, tab];
  return sameTab(tabs[at], tab) ? tabs : tabs.map((t, i) => (i === at ? tab : t));
}

export type TabState = { tabs: CodeTab[]; activeId: string | null };

/** Closing the active tab lands on its left neighbour, else the next one, else nothing. */
export function closeTab(tabs: CodeTab[], activeId: string | null, id: string): TabState {
  const at = tabs.findIndex(t => t.id === id);
  if (at < 0) return { tabs, activeId };
  const next = tabs.filter(t => t.id !== id);
  if (activeId !== id) return { tabs: next, activeId };
  return { tabs: next, activeId: next[Math.max(0, at - 1)]?.id ?? null };
}

type Held = TabState & { dirty: ReadonlySet<string> };
const EMPTY: Held = { tabs: [], activeId: null, dirty: new Set() };
const held = new Map<string, Held>();

/** Forgets every project's open documents; tests start from an empty strip. */
export function resetOpenTabs() { held.clear(); }

export function useTabs(project: string) {
  const [state, setState] = useState(() => ({ project, ...(held.get(project) ?? EMPTY) }));
  let current = state;
  if (state.project !== project) {
    current = { project, ...(held.get(project) ?? EMPTY) };
    setState(current);
  }
  useEffect(() => { held.set(state.project, { tabs: state.tabs, activeId: state.activeId, dirty: state.dirty }); }, [state]);
  const { tabs, activeId, dirty } = current;
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const open = useCallback((tab: CodeTab) => setState(s => ({ ...s, tabs: openTab(s.tabs, tab), activeId: tab.id })), []);
  /** Adds the tab without bringing it forward: work arriving must not steal the editor. */
  const ensure = useCallback((tab: CodeTab) => setState(s => ({ ...s, tabs: openTab(s.tabs, tab), activeId: s.activeId ?? tab.id })), []);
  const activate = useCallback((id: string) => setState(s => ({ ...s, activeId: id })), []);
  const markDirty = useCallback((id: string, d: boolean) => {
    setState(s => {
      if (s.dirty.has(id) === d) return s;
      const next = new Set(s.dirty);
      if (d) next.add(id); else next.delete(id);
      return { ...s, dirty: next };
    });
  }, []);
  const close = useCallback((id: string) => {
    const tab = tabs.find(t => t.id === id);
    if (tab?.kind === "file" && tab.path) draftDrop(project, tab.scope, tab.path);
    setConfirmId(null);
    markDirty(id, false);
    setState(s => ({ ...s, ...closeTab(s.tabs, s.activeId, id) }));
  }, [tabs, project, markDirty]);
  /** The strip's X: a dirty tab stops here and the inline row asks; anything else closes now. */
  const requestClose = useCallback((id: string) => {
    if (dirty.has(id)) setConfirmId(id);
    else close(id);
  }, [dirty, close]);
  const confirmClose = useCallback(() => { if (confirmId) close(confirmId); }, [confirmId, close]);
  const cancelClose = useCallback(() => setConfirmId(null), []);
  const active = tabs.find(t => t.id === activeId) ?? null;
  return { tabs, activeId: active ? activeId : null, active, open, ensure, close, requestClose, confirmClose, cancelClose, confirmId, dirty, markDirty, activate };
}

export type Documents = ReturnType<typeof useTabs>;

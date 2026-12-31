// Bottom panel state: mode-aware defaults and per-user choices remembered across app restarts (#14071).
import { useCallback, useState } from "react";
import { useLayoutSizes } from "../../screens/Workspace/layoutState";
import type { Mode } from "../../shell/shellMode";
import { MINIMA, allocateBottom } from "../layoutAllocator";

export type BottomPanelTab = "terminal" | "agent" | "output" | "problems";
export const OPEN_KEY = "trantor.v2.bottomPanel.open";
export const HEIGHT_KEY = "trantor.v2.bottomPanel.height";
export const ACTIVE_TAB_KEY = "trantor.v2.bottomPanel.activeTab";
export const MAXIMISED_KEY = "trantor.v2.bottomPanel.maximised";
export const MIN_HEIGHT = MINIMA.bottom;

export const BOTTOM_PANEL_EVENT = "v2-bottom-panel";
export type BottomPanelAction = "toggle" | "show-terminal" | "show-agent";
/** Asks the mounted bottom panel to act; nothing happens when no panel is mounted. */
export function sendBottomPanel(action: BottomPanelAction) {
  window.dispatchEvent(new CustomEvent<BottomPanelAction>(BOTTOM_PANEL_EVENT, { detail: action }));
}

// #14618: the shared allocator bounds the editor|bottom divider, leaving the pane above its minimum.
export const maxHeight = (column: number, minAbove = MINIMA.editor): number => allocateBottom(column, MIN_HEIGHT, minAbove).max;
export const clampHeight = (height: number, column: number, minAbove = MINIMA.editor): number => allocateBottom(column, height, minAbove).height;

function write(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* storage blocked: the choice lasts the session */ }
}

function readBoolean(key: string, fallback: boolean): boolean {
  try {
    const value = localStorage.getItem(key);
    return value === "true" ? true : value === "false" ? false : fallback;
  } catch { return fallback; }
}

function readActiveTab(): BottomPanelTab {
  try {
    const saved = localStorage.getItem(ACTIVE_TAB_KEY);
    if (saved === "activity") return "agent";
    return saved === "output" || saved === "problems" || saved === "agent" || saved === "terminal" ? saved : "agent";
  } catch { return "agent"; }
}

export function useBottomPanelState(mode: Mode, project: string) {
  const [open, setOpenState] = useState(() => readBoolean(OPEN_KEY, mode === "developer"));
  const geometry = useLayoutSizes(project, mode);
  const height = geometry.sizes.bottom;
  const setHeight = (value: number) => geometry.setLive("bottom", value);
  const commitHeight = (value: number) => geometry.commit("bottom", value);
  const resetHeight = () => geometry.reset("bottom");
  const [activeTab, setActiveTabState] = useState(readActiveTab);
  const [maximised, setMaximisedState] = useState(() => readBoolean(MAXIMISED_KEY, false));
  const setOpen = useCallback((value: boolean) => { setOpenState(value); write(OPEN_KEY, String(value)); }, []);
  const toggleOpen = useCallback(() => setOpenState(value => { write(OPEN_KEY, String(!value)); return !value; }), []);
  const setActiveTab = useCallback((value: BottomPanelTab) => { setActiveTabState(value); write(ACTIVE_TAB_KEY, value); }, []);
  const toggleMaximised = useCallback(() => setMaximisedState(value => { write(MAXIMISED_KEY, String(!value)); return !value; }), []);
  return { open, setOpen, toggleOpen, height, setHeight, commitHeight, resetHeight, activeTab, setActiveTab, maximised, toggleMaximised };
}

// Persisted placement of live machines ("workspace" left panel vs "bar" at bottom) and coordination
// so both surfaces never show machines at the same time (#19203).
import { useEffect, useSyncExternalStore } from "react";

export type MachinesPlacement = "workspace" | "bar";

export const MACHINES_PLACEMENT_KEY = "trantor.v2.machines.placement";
const CHANGED_EVENT = "trantor:machines-placement";

export function readMachinesPlacement(): MachinesPlacement {
  try {
    return localStorage.getItem(MACHINES_PLACEMENT_KEY) === "bar" ? "bar" : "workspace";
  } catch {
    return "workspace";
  }
}

function subscribePlacement(notify: () => void) {
  window.addEventListener(CHANGED_EVENT, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(CHANGED_EVENT, notify);
    window.removeEventListener("storage", notify);
  };
}

export function useMachinesPlacement(): MachinesPlacement {
  return useSyncExternalStore(subscribePlacement, readMachinesPlacement, () => "workspace");
}

export function setMachinesPlacement(next: MachinesPlacement): boolean {
  try {
    localStorage.setItem(MACHINES_PLACEMENT_KEY, next);
    window.dispatchEvent(new Event(CHANGED_EVENT));
    return readMachinesPlacement() === next;
  } catch {
    return false;
  }
}

// Tracks whether a mounted, open workspace left panel is currently showing the Machines block.
let mountedPanelCount = 0;
const panelListeners = new Set<() => void>();
const notifyPanel = () => panelListeners.forEach(fn => fn());

export function useRegisterWorkspaceMachinesPanel(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    mountedPanelCount += 1;
    notifyPanel();
    return () => {
      mountedPanelCount = Math.max(0, mountedPanelCount - 1);
      notifyPanel();
    };
  }, [active]);
}

function subscribePanel(notify: () => void) {
  panelListeners.add(notify);
  return () => { panelListeners.delete(notify); };
}

export function useWorkspaceMachinesVisible(): boolean {
  const placement = useMachinesPlacement();
  const mounted = useSyncExternalStore(subscribePanel, () => mountedPanelCount > 0, () => false);
  return placement === "workspace" && mounted;
}

const popoverListeners = new Set<(machine?: string) => void>();

/** Open the shell's shared MachinesPopover (optionally expanding one machine row). */
export function requestMachinesPopover(machine?: string): void {
  popoverListeners.forEach(handler => handler(machine));
}

export function onMachinesPopoverRequest(handler: (machine?: string) => void): () => void {
  popoverListeners.add(handler);
  return () => { popoverListeners.delete(handler); };
}

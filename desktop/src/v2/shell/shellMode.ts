// The shell's mode: one stored choice every screen reads, and what each mode changes (#14070).
import { createContext, useContext, useSyncExternalStore } from "react";
import type { LensScreen } from "../routes";

export type Mode = "orchestrator" | "mixed" | "developer";
export const ShellModeContext = createContext<Mode | null>(null);
export const MODE_KEY = "trantor.v2.mode";

export type ModeConfig = {
  /** The lens a project opens on. */
  landing: LensScreen;
  /** Lens tabs, left to right. */
  lenses: readonly LensScreen[];
  /** Where this mode remembers an expanded main rail; every mode starts on icons. */
  railKey: string;
  /** Push and discard may act on the operator's own checkout, not only seat worktrees. */
  ownCheckoutMutations: boolean;
  /** Why the mode cannot be picked yet; absent when it can. */
  unavailable?: string;
};

const ORCHESTRATOR: ModeConfig = {
  landing: "workspace",
  lenses: ["workspace", "graph", "board", "feed", "bus"],
  railKey: "trantor.v2.rail.expanded",
  ownCheckoutMutations: false,
};

// #14619: Developer rearranges the Workspace into the IDE layout instead of landing on a Code lens.
const DEVELOPER: ModeConfig = {
  landing: "workspace",
  lenses: ["workspace", "graph", "board", "feed", "bus"],
  railKey: "trantor.v2.rail.expanded.developer",
  ownCheckoutMutations: true,
};

// #14621: Mixed is the Developer layout with the selected seat's changes up for per-hunk review.
// Reviewing is not editing, so it keeps Orchestrator's hands off the operator's own checkout.
const MIXED: ModeConfig = { ...DEVELOPER, railKey: "trantor.v2.rail.expanded.mixed", ownCheckoutMutations: false };

export const MODE_CONFIG = { orchestrator: ORCHESTRATOR, mixed: MIXED, developer: DEVELOPER } satisfies Record<Mode, ModeConfig>;

// Storage blocked: the choice lasts the session.
let sessionMode: Mode = "orchestrator";
const listeners = new Set<() => void>();

/** The stored mode. A mode that cannot be picked reads as Orchestrator. */
export function readMode(): Mode {
  try {
    const stored = localStorage.getItem(MODE_KEY);
    return stored === "developer" || stored === "mixed" ? stored : "orchestrator";
  } catch { return sessionMode; }
}

export function saveMode(m: Mode) {
  if (MODE_CONFIG[m].unavailable) return;
  sessionMode = m;
  try { localStorage.setItem(MODE_KEY, m); } catch { /* kept in sessionMode */ }
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  window.addEventListener("storage", notify);
  return () => { listeners.delete(notify); window.removeEventListener("storage", notify); };
}

/** The mode on screen; every component that calls this follows the top bar's switch. */
export function useShellMode(): Mode {
  const saved = useSyncExternalStore(subscribe, readMode);
  return useContext(ShellModeContext) ?? saved;
}

/** #14618: the layout whose column sizes a mode uses; Mixed shares Developer's regions (#14621). */
export type LayoutName = "orchestrator" | "developer";
export const layoutOf = (m: Mode): LayoutName => (m === "orchestrator" ? "orchestrator" : "developer");

/** The lens a project opens on right now, for click handlers outside the shell. */
export const landingLens = (): LensScreen => MODE_CONFIG[readMode()].landing;

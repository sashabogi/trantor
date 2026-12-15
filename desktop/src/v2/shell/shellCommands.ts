// The commands the shell itself owns: modes, going to a screen, search, the openers and the panel toggles.
import { FLEET_SCREENS, LENS_LABEL, LENS_SCREENS, type FleetScreen, type Navigate, type Screen } from "../routes";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { getCommands, type Command } from "./commands";
import { matchesShortcut } from "./shortcuts";
import { togglePanel } from "./panelSlots";
import type { Mode } from "./shellMode";

export type ShellCommandContext = {
  /** The active project, or "" when none is pinned. */
  project: string;
  screen: Screen;
  mode: Mode;
  onMode: (mode: Mode) => void;
  onNavigate: Navigate;
  onSearch: () => void;
  onQuickOpen: () => void;
  onPalette: () => void;
  onJump?: () => void;
  flipShortcut?: string;
};

const FLEET_TITLE = {
  learning: "Go to Learning", dashboard: "Go to Dashboard", inbox: "Go to Inbox", messages: "Go to Messages", agents: "Go to Agents",
  usage: "Go to Usage and costs", extensions: "Go to Extensions", settings: "Open Settings", projects: "Go to All projects",
} satisfies Record<FleetScreen, string>;

function modeCommands(c: ShellCommandContext): Command[] {
  return [
    { id: "mode.orchestrator", title: "Switch to Orchestrator mode", group: "Mode", when: () => c.mode !== "orchestrator", run: () => c.onMode("orchestrator") },
    { id: "mode.mixed", title: "Switch to Mixed mode", group: "Mode", when: () => c.mode !== "mixed", run: () => c.onMode("mixed") },
    { id: "mode.developer", title: "Switch to Developer mode", group: "Mode", when: () => c.mode !== "developer", run: () => c.onMode("developer") },
  ];
}

function screenCommands(c: ShellCommandContext): Command[] {
  const lenses = LENS_SCREENS.map((lens): Command => ({
    id: `go.${lens}`, title: `Go to ${LENS_LABEL[lens]}`, group: "Go to",
    when: () => !!c.project && c.screen !== lens, run: () => c.onNavigate(lens),
  }));
  const fleet = FLEET_SCREENS.map((screen): Command => ({
    id: `go.${screen}`, title: FLEET_TITLE[screen], group: "Go to",
    shortcut: screen === "settings" ? "Mod+," : undefined,
    when: () => c.screen !== screen, run: () => c.onNavigate(screen),
  }));
  return [...lenses, ...fleet];
}

// #14512: the side columns live on the Workspace; #14619: the bottom panel is the Developer layout's.
const onProjectScreen = (c: ShellCommandContext): boolean =>
  !!c.project && c.screen === "workspace";

function panelCommands(c: ShellCommandContext): Command[] {
  return [
    // The chords run the top-bar cluster's panels through the slot each screen registered.
    { id: "view.panelLeft", title: "Toggle source control column", group: "View", shortcut: "Mod+B",
      unavailableReason: "Open a project Workspace to restore this column.",
      when: () => onProjectScreen(c), run: () => { togglePanel("left"); } },
    { id: "view.panelBottom", title: "Toggle bottom panel", group: "View", shortcut: "Ctrl+`",
      unavailableReason: "Open a project Workspace in Developer mode.",
      when: () => c.screen === "workspace" && c.mode === "developer" && !!c.project, run: () => { togglePanel("bottom"); } },
    { id: "view.panelRight", title: "Toggle chat column", group: "View", shortcut: "Mod+Alt+B",
      unavailableReason: "Open a project Workspace to restore this column.",
      when: () => onProjectScreen(c), run: () => { togglePanel("right"); } },
  ];
}

export const FLIP_COMMAND = "view.flipSession";
export const DEFAULT_FLIP_SHORTCUT = "Mod+Shift+J";
const FLIP_KEY = "trantor.v2.shortcuts.flipSession";
const shortcutListeners = new Set<() => void>();
let fallbackShortcut = DEFAULT_FLIP_SHORTCUT;
type FlipTarget = { run: () => void; priority: () => number };
const flipTargets = new Set<FlipTarget>();
const firstPriority = () => 1;

function sessionFlipTarget(): FlipTarget | undefined {
  return [...flipTargets].filter(target => target.priority() > 0)
    .sort((a, b) => b.priority() - a.priority())[0];
}

export function useSessionFlip(flip: (() => void) | null, priority: () => number = firstPriority): void {
  const latest = useRef({ flip, priority });
  latest.current = { flip, priority };
  const present = flip !== null;
  useEffect(() => {
    if (!present) return;
    const target = { run: () => latest.current.flip?.(), priority: () => latest.current.priority() };
    flipTargets.add(target);
    return () => { flipTargets.delete(target); };
  }, [present]);
}

function readFlipShortcut(): string {
  try { return localStorage.getItem(FLIP_KEY) ?? DEFAULT_FLIP_SHORTCUT; }
  catch { return fallbackShortcut; }
}

function subscribeShortcut(notify: () => void) {
  shortcutListeners.add(notify);
  window.addEventListener("storage", notify);
  return () => { shortcutListeners.delete(notify); window.removeEventListener("storage", notify); };
}

export function useFlipShortcut(): string {
  return useSyncExternalStore(subscribeShortcut, readFlipShortcut);
}

export function saveFlipShortcut(shortcut: string | null): void {
  fallbackShortcut = shortcut ?? DEFAULT_FLIP_SHORTCUT;
  try {
    if (shortcut === null) localStorage.removeItem(FLIP_KEY);
    else localStorage.setItem(FLIP_KEY, shortcut);
  } catch { /* blocked storage: retain the binding for this session */ }
  shortcutListeners.forEach(notify => notify());
}

export function flipShortcutConflict(event: KeyboardEvent): string | undefined {
  const variants = [true, false].map(metaKey => new KeyboardEvent("keydown", {
    key: event.key, code: event.code, shiftKey: event.shiftKey, altKey: event.altKey, metaKey, ctrlKey: !metaKey,
  }));
  const conflict = getCommands().find(c => c.id !== FLIP_COMMAND && c.shortcut && variants.some(e => matchesShortcut(e, c.shortcut!)));
  if (conflict) return `Already used by ${conflict.title}.`;
  // Workspace commands unmount while Settings is open; reserve its New file chord there too.
  if (variants.some(e => matchesShortcut(e, "Mod+N"))) return "Already used by New file….";
  if (["c", "v", "x", "a", "k"].includes(event.key.toLowerCase())) return "This key stays with the terminal. Choose another key.";
  return undefined;
}

function toolCommands(c: ShellCommandContext): Command[] {
  return [
    { id: FLIP_COMMAND, title: "Flip Chat/Terminal", group: "View", shortcut: c.flipShortcut ?? DEFAULT_FLIP_SHORTCUT,
      when: () => onProjectScreen(c) && !!sessionFlipTarget(), run: () => sessionFlipTarget()?.run() },
    { id: "search.everywhere", title: "Search and commands", group: "Search", shortcut: "Mod+K", run: c.onSearch },
    ...(c.onJump ? [{ id: "jump.seats", title: "Jump to seat or session", group: "Go to", shortcut: "Mod+J", ignoreInTextInputs: true, run: c.onJump }] : []),
    { id: "go.file", title: "Go to file", group: "Go to", shortcut: "Mod+P", run: c.onQuickOpen },
    { id: "commands.palette", title: "Search and commands", group: "Commands", shortcut: "Mod+Shift+P", run: c.onPalette },
  ];
}

export const shellCommands = (c: ShellCommandContext): Command[] =>
  [...modeCommands(c), ...screenCommands(c), ...panelCommands(c), ...toolCommands(c)];

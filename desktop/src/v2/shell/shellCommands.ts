// The commands the shell itself owns: modes, going to a screen, search, the openers and the panel toggles.
import { FLEET_SCREENS, LENS_LABEL, LENS_SCREENS, type FleetScreen, type Navigate, type Screen } from "../routes";
import type { Command } from "./commands";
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

function toolCommands(c: ShellCommandContext): Command[] {
  return [
    { id: "search.everywhere", title: "Search and commands", group: "Search", shortcut: "Mod+K", run: c.onSearch },
    ...(c.onJump ? [{ id: "jump.seats", title: "Jump to seat or session", group: "Go to", shortcut: "Mod+J", ignoreInTextInputs: true, run: c.onJump }] : []),
    { id: "go.file", title: "Go to file", group: "Go to", shortcut: "Mod+P", run: c.onQuickOpen },
    { id: "commands.palette", title: "Search and commands", group: "Commands", shortcut: "Mod+Shift+P", run: c.onPalette },
  ];
}

export const shellCommands = (c: ShellCommandContext): Command[] =>
  [...modeCommands(c), ...screenCommands(c), ...panelCommands(c), ...toolCommands(c)];

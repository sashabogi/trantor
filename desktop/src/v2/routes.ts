// What the shell can show, and which screens live inside a project (#v2-F).
import type { HubClient } from "../shared/api/client";
import type { WakeRowState } from "../features/genesis/wakeRow";

export const LENS_SCREENS = ["workspace", "graph", "board", "feed", "bus"] as const;
export type LensScreen = (typeof LENS_SCREENS)[number];

export const FLEET_SCREENS = ["dashboard", "inbox", "messages", "agents", "usage", "learning", "extensions", "settings", "projects"] as const;
export type FleetScreen = (typeof FLEET_SCREENS)[number];

export type Screen = FleetScreen | LensScreen;

/** Go to a screen; a project argument switches the active project first. */
export type Navigate = (screen: Screen, project?: string) => void;

/** The contract every screen component receives from ShellV2. */
export type ScreenProps = {
  client: HubClient;
  /** The active project, or "" when none is pinned yet. */
  project: string;
  onNavigate: Navigate;
  /** Opens the Start a project sheet (#13984). */
  onStartProject?: () => void;
  /** #14271: the shared wake, so a project with no orchestrator can start one from its own screens. */
  wake?: WakeApi;
  orchestratorLive?: boolean;
};

export type WakeApi = { wakes: Map<string, WakeRowState>; start: (project: string) => void; bringIn: (project: string) => void };

export const LENS_LABEL = {
  workspace: "Workspace", graph: "Graph", board: "Board", feed: "Feed", bus: "Bus",
} as const satisfies Record<LensScreen, string>;

export function isLensScreen(s: Screen): s is LensScreen {
  return LENS_SCREENS.some(l => l === s);
}

/** #14619: the Code lens folded into the Workspace; an old "code" name lands there. */
export const LEGACY_CODE_LENS = "code";

/** The screen named, or null when the name is not one the shell can show (#14584: the app
 * socket's app_navigate verb names a screen; the shell checks it before acting). */
export function screenOf(name: string): Screen | null {
  if (name === LEGACY_CODE_LENS) return "workspace";
  return FLEET_SCREENS.find(s => s === name) ?? LENS_SCREENS.find(l => l === name) ?? null;
}

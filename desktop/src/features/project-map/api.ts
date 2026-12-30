// The map comes from the engine on the machine that has the project (#19033), through the same CLI bridge the
// Workspace uses. A project that isn't on this Mac shows the copy the hub keeps.
import { invoke } from "@tauri-apps/api/core";
import { configGet, configSet } from "../../shared/api/config";
import type { JsonValue } from "../../shared/api/client";
import type { ProjectMap } from "./model";

export type MapNamer = "codex" | "claude" | "kimi";
/** The plans in the engine's own words. */
export const PLANS: readonly { value: MapNamer; label: string }[] = [{ value: "codex", label: "ChatGPT plan (Codex)" }, { value: "claude", label: "Claude plan (Claude Code)" }, { value: "kimi", label: "Kimi Code plan" }];
export type MapStatus = {
  state: "none" | "making" | "ready";
  map: ProjectMap | null;
  /** `describes`: how many of `files` get a text, when not all do; `describesByPlan`: with each plan. `byPlan`: what each plan would take. `available`: signed in here; `possible`: installed here. */
  estimate: { files: number; describes?: number | null; tokens: number; with: MapNamer | null; plan: string | null; byPlan?: Partial<Record<MapNamer, number>>; describesByPlan?: Partial<Record<MapNamer, number>>; available?: MapNamer[]; possible?: MapNamer[] } | null;
  /** `phase`: files, parts, summary, flows, finished. `pause` stands while the plan refuses calls. */
  progress: { done: number; total: number; startedAt: string; phase?: string; pause?: { reason: string; retryAt: string | null } | null } | null;
  behind: { commits: number; files: number } | null;
  error: string | null;
  /** What Settings says: a plan, the one with the most left, or null for no agent. The estimate's `with` can be the last run's. */
  saved?: MapNamer | "auto" | null;
  /** False when the project isn't on this Mac, so nothing can be read or made here. */
  here: boolean;
};
export type MapApi = { show: (project: string) => Promise<MapStatus>; make: (project: string, namer?: MapNamer) => Promise<void>; update: (project: string, namer?: MapNamer) => Promise<void> };

const SCHEMA = "trantor/project-map@1";
const EMPTY: MapStatus = { state: "none", map: null, estimate: null, progress: null, behind: null, error: null, here: true };
type Row = { [key: string]: JsonValue };
const isRow = (value: JsonValue | undefined): value is Row => value instanceof Object && !Array.isArray(value);

export class MapTooNew extends Error {}

function readMap(value: JsonValue | undefined): ProjectMap | null {
  if (!isRow(value)) return null;
  if (value.schema !== SCHEMA) throw new MapTooNew("This map was made by a newer Trantor.");
  if (![value.parts, value.files, value.links, value.flows, value.recent, value.missing].every(Array.isArray)) throw new Error("The map could not be read.");
  // SAFETY: the engine owns this schema and its name was compared above; every list the screen walks is a list.
  const map = value as ProjectMap;
  // A big project's map leaves most files without a text; search and rows count on words being there.
  return { ...map, files: map.files.map(f => ({ ...f, name: f.name ?? "", summary: f.summary ?? "" })), parts: map.parts.map(p => ({ ...p, summary: p.summary ?? "" })) };
}
function readStatus(value: JsonValue): MapStatus {
  if (!isRow(value)) throw new Error("The map could not be read.");
  const map = readMap(value.map), state = value.state === "making" ? "making" : map ? "ready" : "none";
  // SAFETY: the small records come from the same versioned command; the screen treats each as optional.
  const read: MapStatus = { ...EMPTY, ...value as Partial<MapStatus>, map, state, here: true };
  // Half an estimate would print a number nobody worked out.
  const whole = read.estimate && Number.isFinite(read.estimate.files) && Number.isFinite(read.estimate.tokens);
  return whole ? read : { ...read, estimate: null };
}

export function createMapApi(base: string): MapApi {
  const run = async (project: string, args: string[]): Promise<JsonValue> => {
    const value: JsonValue = JSON.parse(await invoke<string>("workspace_cli", { project, args: ["map", ...args, "--json"] }));
    if (isRow(value) && value.error && !value.state) throw new Error(String(value.error));
    return value;
  };
  // Whoever presses the button with a plan named beside it says yes to that plan, also for later updates.
  const go = async (what: "make" | "update", project: string, namer?: MapNamer) => {
    if (namer) await configSet(`projects.${project}.map.namer`, namer);
    await run(project, [what, "--yes", "--background"]);
  };
  // Without an answer the map is shown all the same; it is asked for beside the map, so nobody waits longer for it.
  const setting = async (project: string): Promise<MapStatus["saved"]> => {
    try {
      const { value } = await configGet(`projects.${project}.map.namer`);
      return value === "auto" ? value : PLANS.find(p => p.value === value)?.value ?? null;
    } catch { return undefined; }
  };
  const copy = async (project: string): Promise<MapStatus> => {
    const answer = await invoke<{ status: number; body: string }>("hub_request", { base, method: "GET", path: `/project-map?${new URLSearchParams({ project })}`, body: null });
    if (answer.status === 404) return { ...EMPTY, here: false };
    if (answer.status >= 400) throw new Error("The hub did not hand out the map.");
    const value: JsonValue = JSON.parse(answer.body), map = readMap(isRow(value) && value.map ? value.map : value);
    return { ...EMPTY, map, state: map ? "ready" : "none", here: false };
  };
  return {
    show: async project => {
      const saved = setting(project);
      try { return { ...readStatus(await run(project, ["show"])), saved: await saved }; }
      catch (error) {
        if (/No local checkout/.test(String(error))) return copy(project);
        throw error;
      }
    },
    make: (project, namer) => go("make", project, namer),
    update: (project, namer) => go("update", project, namer),
  };
}

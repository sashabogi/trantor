// The map stays where the person left it: opening a file and coming back lands on the same part (#11603, #19034).
import type { CardSize } from "./mapLayout";
export type MapMode = "map" | "flows" | "changes";
export type MapViewState = {
  mode: MapMode; level: string | null; picked: string | null; size: CardSize | null; all: boolean;
  flow: string | null; step: number; change: number | null; query: string;
};
const START: MapViewState = { mode: "map", level: null, picked: null, size: null, all: false, flow: null, step: 0, change: null, query: "" };
const kept = new Map<string, MapViewState>();
export const mapViewState = (project: string): MapViewState => kept.get(project) ?? START;
export const saveMapViewState = (project: string, state: MapViewState) => { kept.set(project, state); };
export const resetMapViewStates = () => kept.clear();

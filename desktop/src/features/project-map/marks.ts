// What a story, a change or a search lights up on the level in sight.
import { searchMap } from "./MapSearch";
import type { MapMark } from "./MapSurface";
import type { MapViewState } from "./mapViewState";
import { onLevel, type MapIndex } from "./model";

export function markOf(index: MapIndex, state: MapViewState, level: string | null): MapMark | null {
  const parts = (ids: Iterable<string>) => new Set([...ids].flatMap(id => onLevel(index, level, id) ?? []));
  if (state.query.trim()) {
    const found = searchMap(index, state.query);
    return { parts: parts([...found.parts.map(p => p.id), ...found.files.map(f => f.part)]) };
  }
  if (state.mode === "flows") {
    const step = index.map.flows.find(f => f.id === state.flow)?.steps[state.step];
    if (!step) return null;
    const from = onLevel(index, level, step.from), to = onLevel(index, level, step.to);
    return { parts: parts([step.from, step.to]), step: from !== null && to !== null ? { from, to } : undefined };
  }
  if (state.mode !== "changes") return null;
  const paths = state.change === null ? index.map.recent.flatMap(c => c.files) : index.map.recent[state.change]?.files ?? [];
  return paths.length ? { parts: parts(paths.flatMap(path => index.file.get(path)?.part ?? [])) } : null;
}

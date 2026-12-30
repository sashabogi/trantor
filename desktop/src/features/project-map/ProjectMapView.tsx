// The Graph tab (#19034): a project's parts as cards, who uses whom, and what is inside, in plain words.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronRight, Maximize2, Minus, Plus } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import { IconButton } from "../../v2/ui/IconButton";
import { Seg } from "../../v2/ui/Seg";
import { MapAsk } from "./MapAsk";
import { ChangePanel } from "./MapChanges";
import { MapFiles } from "./MapFiles";
import { FlowPanel } from "./MapFlows";
import type { CardSize } from "./mapLayout";
import { PartPanel, ProjectPanel } from "./MapPanel";
import { SearchField, SearchPanel } from "./MapSearch";
import { MapSurface } from "./MapSurface";
import { mapViewState, saveMapViewState, type MapMode, type MapViewState } from "./mapViewState";
import { indexMap, NO_SUMMARY, onLevel, trail, type MapIndex, type MapRun, type ProjectMap } from "./model";
import { markOf } from "./marks";
import "./map.css";

const SIZES: readonly CardSize[] = ["small", "medium", "large"];
const MODES: { value: MapMode; label: string }[] = [{ value: "map", label: "The parts" }, { value: "flows", label: "What happens when" }, { value: "changes", label: "What changed" }];

function Zoom({ size, now, resize }: { size: CardSize | null; now: CardSize; resize: (size: CardSize | null) => void }) {
  const step = (by: number) => { const next = SIZES[SIZES.indexOf(now) + by]; if (next) resize(next); };
  return <div className="pmap-zoom" role="group" aria-label="Size of the cards">
    <IconButton label="Smaller cards" title="Smaller cards, more in sight" disabled={now === "small"} onClick={() => step(-1)}><Icon icon={Minus} size={14} /></IconButton>
    <IconButton label="Fit the window" title="Fit the window" aria-pressed={size === null} onClick={() => resize(null)}><Icon icon={Maximize2} size={14} /></IconButton>
    <IconButton label="Larger cards" title="Larger cards" disabled={now === "large"} onClick={() => step(1)}><Icon icon={Plus} size={14} /></IconButton>
  </div>;
}
function Trail({ index, level, enter }: { index: MapIndex; level: string; enter: (id: string | null) => void }) {
  return <nav aria-label="Where you are"><ol><li><button type="button" onClick={() => enter(null)}>{index.map.project}</button></li>
    {trail(index, level).map(p => <li key={p.id}><Icon icon={ChevronRight} size={14} />{p.id === level ? <span aria-current="page">{p.name}</span> : <button type="button" onClick={() => enter(p.id)}>{p.name}</button>}</li>)}</ol></nav>;
}

export function ProjectMapView({ map, run = null, age, notice, retry, openFile, openCommit, ask }: {
  map: ProjectMap; run?: MapRun; age?: ReactNode; notice?: ReactNode; retry?: () => void; openFile: (path: string) => void; openCommit: (sha: string) => void; ask: (text: string) => void;
}) {
  const index = useMemo(() => indexMap(map), [map]), root = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<MapViewState>(() => mapViewState(map.project)), [now, setNow] = useState<CardSize>("medium");
  useEffect(() => saveMapViewState(map.project, state), [map.project, state]);
  const change = useCallback((patch: Partial<MapViewState>) => setState(s => ({ ...s, ...patch })), []);
  // A part that a newer map no longer has must not leave an empty screen.
  const level = state.level !== null && index.part.has(state.level) ? state.level : null;
  const picked = state.mode === "map" && state.picked !== null && index.part.has(state.picked) ? state.picked : null;
  const about = picked ?? level, here = level === null ? null : index.part.get(level), finding = state.query.trim() !== "";
  const inner = index.children.get(level) ?? [], files = level === null ? [] : index.filesOf.get(level) ?? [];
  const changed = useMemo(() => new Set(map.recent.flatMap(c => c.files)), [map]);
  const mark = useMemo(() => markOf(index, state, level), [index, state, level]);

  const pick = useCallback((id: string | null) => change(id === null ? { picked: null } : { picked: id, mode: "map", query: "" }), [change]);
  const enter = useCallback((id: string | null) => {
    change({ mode: "map", level: id, picked: null, all: false, query: "" });
    root.current?.querySelector<HTMLElement>(".pmap-head h2")?.focus();
  }, [change]);
  const open = useCallback((id: string) => { if ((index.children.get(id)?.length ?? 0) + (index.filesOf.get(id)?.length ?? 0) > 0) enter(id); else pick(id); }, [index, enter, pick]);
  const go = (id: string) => change({ mode: "map", level: index.part.get(id)?.parent ?? null, picked: id, query: "" });
  // Escape goes one step back from anywhere on the page, and the focus stays with the card it was about.
  const back = useRef<string | null>(null);
  useEffect(() => {
    if (back.current !== null) root.current?.querySelector<HTMLElement>(`[data-part="${CSS.escape(back.current)}"]`)?.focus();
    back.current = null;
  }, [state]);
  const keys = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || about === null || state.mode !== "map") return;
    event.preventDefault();
    back.current = about;
    change(picked !== null ? { picked: null } : { level: here?.parent ?? null, picked: level, all: false });
  };
  // A story is told where all its parts are in sight: inside one part when it never leaves it.
  const tell = (flow: string | null) => {
    const ids = map.flows.find(f => f.id === flow)?.steps.flatMap(s => [s.from, s.to]) ?? [];
    let stage: string | null = null;
    for (let next = ids.length ? onLevel(index, null, ids[0]) : null; next !== null && ids.every(id => id !== next && onLevel(index, stage, id) === next); next = onLevel(index, stage, ids[0])) stage = next;
    change({ flow, step: 0, level: stage });
  };
  const list = files.length > 0 && <MapFiles key={`files ${level}`} files={files} folded={inner.length > 0} changed={changed} open={openFile} />;
  const asking = <MapAsk key={`ask ${about}`} index={index} about={about} ask={ask} />;

  return <div className="pmap" ref={root} onKeyDown={keys}>
    <header className="pmap-head">
      {level !== null && <Trail index={index} level={level} enter={enter} />}
      <div className="pmap-bar"><h2 tabIndex={-1}>{here?.name ?? map.project}</h2>{age}
        <div className="pmap-tools"><SearchField query={state.query} change={query => change({ query })} />
          <Seg label="What the map shows" options={MODES} value={state.mode} onChange={mode => change({ mode, query: "", picked: null, flow: null, change: null, step: 0, level: mode === "map" ? level : null })} />
          <Zoom size={state.size} now={now} resize={size => change({ size })} /></div></div>
      <p>{here ? here.summary || NO_SUMMARY : map.summary || (run === "making" && "What this project is as a whole is still being written.")}</p>
      {notice}
    </header>
    <div className="pmap-body">
      {inner.length > 0 ? <MapSurface key={`map ${level ?? ""}`} index={index} level={level} picked={picked} mark={mark} size={state.size} all={state.all} below={list || undefined}
        pick={pick} open={open} fitted={setNow} showAll={all => change({ all })} />
        : <div className="pmap-scroll">{list || <p className="pmap-none">There is nothing inside this part.</p>}</div>}
      {finding ? <SearchPanel index={index} query={state.query} go={go} openFile={openFile} />
        : state.mode === "flows" ? <FlowPanel index={index} run={run} flow={state.flow} step={state.step} choose={tell} walk={step => change({ step })} />
        : state.mode === "changes" ? <ChangePanel index={index} open={state.change} choose={at => change({ change: at })} openFile={openFile} openCommit={openCommit} />
        : about === null ? <ProjectPanel index={index} retry={retry}>{asking}</ProjectPanel>
        : <PartPanel key={about} index={index} id={about} opened={about === level} go={go} open={open} openFile={openFile}>{asking}</PartPanel>}
    </div>
  </div>;
}

import { useEffect, useMemo, useRef, type KeyboardEvent, type ReactNode } from "react";
import { layoutMap, routeLinks, type CardSize, type Placed, type Route } from "./mapLayout";
import { MapCard, type CardLook } from "./MapCard";
import { calmLinks, counted, KIND_TITLE, linksOn, mainParts, type Joined, type MapIndex } from "./model";
import { useBox } from "./useBox";

const ARROW = { down: "-4,-7 4,-7", up: "-4,7 4,7" } as const;
/** Parts a story, a change or a search points at; with a step, the way it goes. */
export type MapMark = { parts: ReadonlySet<string>; step?: { from: string; to: string } };

/** The card nearest in the direction of an arrow key. */
function toward(cards: Placed[], from: Placed, key: string): Placed | undefined {
  const across = key === "ArrowLeft" || key === "ArrowRight", sign = key === "ArrowRight" || key === "ArrowDown" ? 1 : -1;
  const ahead = cards.filter(c => across ? c.row === from.row && (c.x - from.x) * sign > 0 : (c.row - from.row) * sign > 0);
  const far = (c: Placed) => across ? Math.abs(c.x - from.x) : Math.abs(c.row - from.row) * 10_000 + Math.abs(c.x - from.x);
  return ahead.sort((a, b) => far(a) - far(b))[0];
}

export function MapSurface({ index, level, picked, mark, size, all, below, pick, open, fitted, showAll }: {
  index: MapIndex; level: string | null; picked: string | null; mark: MapMark | null; size: CardSize | null; all: boolean; below?: ReactNode;
  pick: (id: string | null) => void; open: (id: string) => void; fitted: (size: CardSize) => void; showAll: (all: boolean) => void;
}) {
  const frame = useRef<HTMLDivElement>(null), box = useBox(frame), height = below ? box.h - 56 : box.h;
  const links = useMemo(() => linksOn(index, level), [index, level]);
  const main = useMemo(() => {
    const every = index.children.get(level) ?? [];
    return { ...mainParts(every, links, all, index.changed), more: all && mainParts(every, links, false, index.changed).rest > 0 };
  }, [index, level, links, all]);
  // The cards stay where they are when a pick is among them; only one from the rest makes a new layout.
  const { shown, rest, more } = useMemo(() => {
    const kept = [...mark?.parts ?? [], ...picked === null ? [] : [picked]];
    return main.rest === 0 || kept.every(id => main.shown.some(p => p.id === id)) ? main
      : { ...mainParts(index.children.get(level) ?? [], links, all, index.changed, kept), more: false };
  }, [main, index, level, links, all, mark, picked]);
  const layout = useMemo(() => layoutMap(shown, links, box.w, height, size), [shown, links, box.w, height, size]);
  const step = mark?.step, active = !mark && picked !== null && layout.cards.some(c => c.id === picked);
  const loud = (l: Joined) => step ? l.from === step.from && l.to === step.to : active && (l.from === picked || l.to === picked);
  const drawn = useMemo(() => {
    const calm = calmLinks(links);
    if (step) return step.from === step.to ? calm : [...calm.filter(l => l.from !== step.from || l.to !== step.to), { from: step.from, to: step.to, count: 1, kinds: ["uses"] } satisfies Joined];
    return active ? [...calm.filter(l => l.from !== picked && l.to !== picked), ...links.filter(l => l.from === picked || l.to === picked)] : calm;
  }, [links, step?.from, step?.to, active, picked]);  // eslint-disable-line react-hooks/exhaustive-deps
  const routes = useMemo(() => routeLinks(layout, drawn), [layout, drawn]);
  const linked = useMemo(() => new Set(links.flatMap(l => l.from === picked ? [l.to] : l.to === picked ? [l.from] : [])), [links, picked]);
  const look = (id: string): CardLook => mark ? (mark.parts.has(id) ? "marked" : "aside") : !active ? "calm" : id === picked ? "picked" : linked.has(id) ? "linked" : "aside";
  useEffect(() => fitted(layout.size), [fitted, layout.size]);
  const card = (id: string) => frame.current?.querySelector<HTMLElement>(`[data-part="${CSS.escape(id)}"]`);
  const sight = step?.to ?? picked;
  // A step or a part picked in the panel must be in sight, also on a map taller than its window.
  useEffect(() => { if (sight) card(sight)?.scrollIntoView?.({ block: "nearest", inline: "nearest" }); }, [sight, level]);

  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!(event.target instanceof HTMLElement)) return;
    const id = event.target.dataset.part, from = layout.cards.find(c => c.id === id);
    if (!from) return;
    if (event.key === "Enter" && id === picked) { event.preventDefault(); open(from.id); return; }
    if (!event.key.startsWith("Arrow")) return;
    const next = toward(layout.cards, from, event.key);
    event.preventDefault();
    if (next) card(next.id)?.focus();
  };
  const line = (r: Route) => {
    const on = loud(r.link);
    return <g key={`${r.link.from}>${r.link.to}`} data-loud={on || undefined}>
      <path d={r.d} />{on && <polygon points={`0,0 ${ARROW[r.heading]}`} transform={`translate(${r.end[0]} ${r.end[1]})`} />}
    </g>;
  };

  return <div className="pmap-scroll" ref={frame} onKeyDown={keys}>
    <div className="pmap-plane" role="group" aria-label={`${counted(shown.length, "part")}. Arrow keys move between them, Enter picks one, Enter again opens it.`}
      style={{ width: layout.w, height: layout.h }} onClick={e => { if (e.target === e.currentTarget) pick(null); }}>
      <svg width={layout.w} height={layout.h} aria-hidden data-active={active || Boolean(mark) || undefined}>
        {routes.filter(r => !loud(r.link)).map(line)}{routes.filter(r => loud(r.link)).map(line)}
      </svg>
      {layout.labels.map(l => <span key={l.kind} className="pmap-band" style={{ left: l.x, top: l.y }}>{KIND_TITLE[l.kind]}</span>)}
      {layout.cards.map((at, i) => {
        const part = index.part.get(at.id);
        return part && <MapCard key={at.id} part={part} inner={index.children.get(at.id)?.length ?? 0} changed={index.changed.get(at.id) ?? 0} at={at} size={layout.size}
          look={look(at.id)} first={active ? at.id === picked : i === 0} pick={pick} open={open} />;
      })}
    </div>
    {(rest > 0 || more) && <p className="pmap-rest">
      {rest > 0 ? <>These are the {shown.length} main parts. <button type="button" onClick={() => showAll(true)}>Show the other {rest}</button></>
        : <button type="button" onClick={() => showAll(false)}>Show only the main parts</button>}
    </p>}
    {below}
  </div>;
}

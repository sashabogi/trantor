import type { CSSProperties, ReactNode } from "react";
import type { LiveApi } from "../live/api";
import { LiveThumb } from "../live/LiveThumb";
import { fullestPlans, placeThings, type RoomPlan, type RoomThing, type WorkingProject } from "./roomData";
import { MOST_PARTS } from "./sceneShader";
import { spent, timeSpent } from "./spent";
import type { Known, RoomData } from "./useRoomData";

/** How many of each a window has room for. */
const ROOM_FOR = { usual: { tiles: 4, rows: 3, plans: 5, machines: 3 }, small: { tiles: 2, rows: 2, plans: 3, machines: 2 } } as const;
export type OpenFromRoom = (project: string, thing?: string) => void;
// SAFETY: a custom property is valid CSS that React's style type does not name.
const own = (values: Record<`--${string}`, string | number>) => values as CSSProperties;

/** A panel says when it is still reading, could not read, or has nothing. */
function Said<T>({ known, reading, lost, none, children }: { known: Known<T[]>; reading: string; lost: string; none: string; children: (value: T[]) => ReactNode }) {
  if (known.state === "known" && known.value.length) return <>{children(known.value)}</>;
  return <p className="voice-none">{known.state === "known" ? none : known.state === "lost" ? lost : reading}</p>;
}
/** The heading is the button, and its area is the whole panel. */
const Opens = ({ name, says, onOpen }: { name: string; says: string; onOpen: () => void }) => <h3><button type="button" className="voice-open" aria-label={says} onClick={onOpen}>{name}</button></h3>;

/** A small clock face: 60 minutes make the full circle, more stays full. */
function Minutes({ minutes, color }: { minutes: number | null; color: string }) {
  const time = minutes === null ? null : timeSpent(minutes);
  return <span className="voice-dial" style={own({ "--part": Math.min(1, (minutes ?? 0) / 60), "--hue": color })} aria-hidden="true">{time && <b>{time.value}<small>{time.unit}</small></b>}</span>;
}
function Project({ project, place, onOpen }: { project: WorkingProject; place: number; onOpen: OpenFromRoom }) {
  return <li className="voice-panel voice-project" data-place={place}>
    <Minutes minutes={project.minutes} color={project.color} />
    <div><Opens name={project.name} says={`${project.name}, open its Workspace`} onOpen={() => onOpen(project.name)} />
      <p className="voice-task">{project.task === null ? "Reading its card…" : project.task || "Works without a card"}</p>
      <p className="voice-agents">{project.minutes !== null && <span className="voice-heard">{spent(project.minutes)}. </span>}{project.agents.map(agent => <span key={agent}>{agent}</span>)}</p></div>
  </li>;
}
function Projects({ known, tiles, onOpen }: { known: Known<WorkingProject[]>; tiles: number; onOpen: OpenFromRoom }) {
  return <section className="voice-projects" aria-label="Projects at work">
    <Said known={known} reading="Reading the projects…" lost="The projects could not be read." none="No project is working now.">
      {projects => <><ul>{projects.slice(0, tiles).map((project, place) => <Project key={project.name} project={project} place={tiles === 2 ? place * 3 : place} onOpen={onOpen} />)}</ul>
        {projects.length > tiles && <p className="voice-more">and {projects.length - tiles} more{projects.length <= MOST_PARTS && " on the ring"}</p>}</>}
    </Said>
  </section>;
}
const Progress = ({ progress }: { progress: number }) => <span className="voice-dial" style={own({ "--part": progress, "--hue": "#5fd6e6" })}><b>{Math.round(progress * 100)}%</b></span>;
const Still = ({ thing, api }: { thing: RoomThing; api: LiveApi }) => <LiveThumb api={api} project={thing.project} id={thing.id} entry={thing.entry} poster={thing.poster} kind={thing.item.kind} />;
const About = ({ thing, onOpen }: { thing: RoomThing; onOpen: OpenFromRoom }) => <><Opens name={thing.title} says={`${thing.title}, open in Live`} onOpen={() => onOpen(thing.project, thing.id)} />
  <p>{thing.about}{thing.waits && <b>, waits for you</b>}</p></>;

/** A thing without a picture yet shows how far it is. */
function Large({ thing, api, onOpen }: { thing: RoomThing; api: LiveApi; onOpen: OpenFromRoom }) {
  return <figure className="voice-newest">
    {thing.pictured ? <Still thing={thing} api={api} /> : <div className="voice-panel voice-making">{thing.progress !== null && <Progress progress={thing.progress} />}<p>{thing.step || "Being made"}</p></div>}
    <figcaption><About thing={thing} onOpen={onOpen} /></figcaption>
  </figure>;
}
function Things({ things, rows, api, onOpen }: { things: Known<RoomThing[]>; rows: number; api: LiveApi; onOpen: OpenFromRoom }) {
  const { large, list } = placeThings(things.state === "known" ? things.value : [], rows);
  return <>
    {large && <section className="voice-left" aria-label={large.pictured ? "Newest picture in Live" : "Being made"}><Large thing={large} api={api} onOpen={onOpen} /></section>}
    <section className="voice-panel voice-right" aria-label={large ? "Also in Live" : "In Live"}>
      <h2>In Live</h2>
      <Said known={things.state === "known" ? { ...things, value: list } : things} reading="Reading Live…" lost="Live could not be read." none={large ? "Nothing else yet." : "Nothing in Live yet."}>
        {shown => <ul>{shown.map(thing => <li key={`${thing.project}/${thing.id}`}>
          <Still thing={thing} api={api} /><div><About thing={thing} onOpen={onOpen} /></div>{thing.progress !== null && <Progress progress={thing.progress} />}
        </li>)}</ul>}
      </Said>
    </section>
  </>;
}
function Plan({ plan }: { plan: RoomPlan }) {
  return <li data-full={plan.used !== null && plan.used >= 80}><h3>{plan.label}</h3><b>{plan.value}{plan.used !== null && <span className="voice-heard"> used</span>}</b>
    {plan.used !== null && <i style={own({ "--part": Math.min(1, plan.used / 100) })} aria-hidden="true" />}<p>{plan.reset}</p></li>;
}
function Desk({ data, plans, machines }: { data: RoomData; plans: number; machines: number }) {
  return <><ul className="voice-plans"><Said known={data.plans} reading="Reading the plans…" lost="The plans could not be read." none="No plan says how much is used.">{known => fullestPlans(known, plans).map(plan => <Plan key={plan.key} plan={plan} />)}</Said></ul>
    {data.machines.length > 0 && <ul className="voice-machines">{data.machines.slice(0, machines).map(machine => <li key={machine.name} data-busy={machine.busy}><h3>{machine.name}</h3><p>{machine.busy ? "busy" : "calm"}</p></li>)}</ul>}</>;
}
export const clockTime = (at: number) => new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

/** The flat layers around the ball. The mirror in the floor is the desk once more, for the eye only. */
export function RoomPanels({ data, small, onOpen }: { data: RoomData; small: boolean; onOpen: OpenFromRoom }) {
  const fits = ROOM_FOR[small ? "small" : "usual"];
  return <div className="voice-panels">
    <div className="voice-clock"><p><b>{clockTime(data.clock)}</b> {new Date(data.clock).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}</p>
      <p role="status" className="voice-since">{data.silent && (data.answeredAt === null ? "Nothing could be read from the hub yet." : `The hub isn't answering. All this is from ${clockTime(data.answeredAt)}.`)}</p></div>
    <Projects known={data.projects} tiles={fits.tiles} onOpen={onOpen} />
    <Things things={data.things} rows={fits.rows} api={data.api} onOpen={onOpen} />
    <section className="voice-panel voice-desk" aria-label="Plans in use"><Desk data={data} plans={fits.plans} machines={fits.machines} /></section>
    <div className="voice-panel voice-desk voice-mirror" aria-hidden="true" inert><Desk data={data} plans={fits.plans} machines={fits.machines} /></div>
  </div>;
}

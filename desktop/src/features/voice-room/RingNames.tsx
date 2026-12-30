import { useId } from "react";
import type { WorkingProject } from "./roomData";
import { namePath, shortName } from "./ringLabels";
import { MOST_PARTS } from "./sceneShader";
import { spent } from "./spent";

/** Names and minutes along the outer ring, as text. Each opens its project. */
export function RingNames({ projects, onOpen }: { projects: WorkingProject[]; onOpen: (project: string) => void }) {
  const id = useId(), shown = projects.slice(0, MOST_PARTS);
  if (!shown.length) return null;
  return <svg className="voice-names" viewBox="-2.36 -2.36 4.72 4.72" role="group" aria-label="On the ring">
    {shown.map(({ name, minutes }, index) => {
      const time = minutes === null ? "" : spent(minutes), short = shortName(name, time, index, shown.length);
      return <g key={name} role="button" tabIndex={0} aria-label={`${name}${time && `, ${time}`}, open its Workspace`} onClick={() => onOpen(name)}
        onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpen(name); } }}>
        <title>{name}</title><path id={`${id}${index}`} d={namePath(index, shown.length)} fill="none" />
        {["voice-edge", undefined].map(edge => <text key={edge ?? "letters"} className={edge} aria-hidden="true"><textPath href={`#${id}${index}`} startOffset="50%" textAnchor="middle"><tspan className="voice-name">{short}</tspan>{time && ` ${time}`}</textPath></text>)}</g>;
    })}
  </svg>;
}

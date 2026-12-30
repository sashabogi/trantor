import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "../../v2/ui/Button";
import { Icon } from "../../v2/ui/Icon";
import { counted, type MapIndex, type MapRun } from "./model";

/** "What happens when": pick one thing somebody does, then walk through it on the map. */
export function FlowPanel({ index, run, flow, step, choose, walk }: {
  index: MapIndex; run: MapRun; flow: string | null; step: number; choose: (id: string | null) => void; walk: (step: number) => void;
}) {
  const { flows } = index.map, open = flows.find(f => f.id === flow);
  const name = (id: string) => index.part.get(id)?.name ?? id;
  if (!open) return <aside className="pmap-panel" aria-label="What happens when">
    <h2>What happens when…</h2>
    {flows.length ? <ul className="pmap-picks">{flows.map(f => <li key={f.id}><button type="button" className="pmap-next" onClick={() => choose(f.id)}><span><strong>{f.title}</strong><small>{counted(f.steps.length, "step")}</small></span><Icon icon={ChevronRight} size={14} /></button></li>)}</ul>
      : <p className="pmap-none" role="status">{run === "making" ? "The stories are still being made. They show up here when they are ready; the map itself can be used already."
        : run === "stopped" ? "The stories are not made yet. The last run stopped before it got to them." : "No step by step story could be found out for this project."}</p>}
  </aside>;
  const last = open.steps.length - 1, now = open.steps[step];
  return <aside className="pmap-panel" aria-label={open.title} onKeyDown={e => {
    if (e.key === "ArrowRight" && step < last) { e.preventDefault(); walk(step + 1); }
    if (e.key === "ArrowLeft" && step > 0) { e.preventDefault(); walk(step - 1); }
    if (e.key === "Escape") { e.preventDefault(); choose(null); }
  }}>
    <button type="button" className="pmap-more" onClick={() => choose(null)}><Icon icon={ChevronLeft} size={14} /> All of them</button>
    <h2>{open.title}</h2>
    {now && <div className="pmap-step" aria-live="polite"><small>Step {step + 1} of {open.steps.length}</small><p>{now.text}</p>
      <small>{now.from === now.to ? name(now.from) : `From ${name(now.from)} to ${name(now.to)}`}</small></div>}
    <div className="pmap-walk"><Button icon={<Icon icon={ChevronLeft} size={14} />} disabled={step === 0} onClick={() => walk(step - 1)}>Back</Button>
      <Button variant="primary" onClick={() => walk(step < last ? step + 1 : 0)}>{step < last ? "Next" : "From the start"}</Button></div>
    <ol className="pmap-steps">{open.steps.map((s, i) => <li key={`${i} ${s.text}`}><button type="button" aria-current={i === step ? "step" : undefined} onClick={() => walk(i)}><span>{i + 1}</span>{s.text}</button></li>)}</ol>
  </aside>;
}

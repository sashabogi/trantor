import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { BackToGraph } from "../../../features/code/graph/BackToGraph";
import { questionOnly } from "../../../features/project-map/MapAsk";
import type { Navigate } from "../../routes";
import { takeSavedPrompt, useWaitingPrompt } from "../../shell/savedPromptIntent";
import { useGraphBack } from "../../shell/useGraphBack";
import { Button } from "../../ui/Button";

const HERE = { question: true } as const;

/** Over the chat after a question on the map (#19047): the words while they wait for the orchestrator, and the way back. */
export function MapQuestionBar({ project, live, visible, onNavigate }: { project: string; live: boolean; visible: boolean; onNavigate: Navigate }) {
  const waiting = useWaitingPrompt(project), graph = useGraphBack(project, HERE, onNavigate, visible);
  // Open, the bar lies over what is below it and keeps its folded height in the column, so it can't push the chat box out (#19157).
  const [folded, setFolded] = useState<number | null>(null);
  const expanded = folded !== null, bar = useRef<HTMLDivElement | null>(null);
  const [clipped, setClipped] = useState(false);
  const textRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => { setFolded(null); }, [project, waiting]);
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el || expanded) return;
    const check = () => setClipped(el.scrollHeight > el.clientHeight + 1);
    check();
    const observer = "ResizeObserver" in window ? new ResizeObserver(check) : null;
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [waiting, expanded]);
  if (waiting === null && !graph.origin) return null;
  const toggle = () => setFolded(held => held === null ? bar.current?.offsetHeight ?? 0 : null);
  return <div ref={bar} className="relative shrink-0" style={folded === null ? undefined : { height: folded }}>
  <div data-map-question className={`flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--v2-edge)] px-3 py-1.5 text-v2-body text-[var(--v2-muted)] ${expanded ? "absolute inset-x-0 top-0 z-20 bg-[var(--v2-panel)] shadow-xl" : ""}`}>
    {waiting !== null && <><div role="status" className="min-w-0 grow basis-full" title={waiting}>
      {/* The question has lines of its own: in a narrow column the words before it took them all (#19072). */}
      <p className="m-0 truncate">{live ? "Not sent yet. It goes out as soon as the chat is open:" : "Not sent yet. It goes out when the orchestrator runs:"}</p>
      <button type="button" aria-expanded={expanded} onClick={toggle}
        className="m-0 block w-full basis-full cursor-pointer border-0 bg-transparent p-0 text-left text-inherit">
        {/* Never "block" beside the clamp: it takes the clamp's display away, so nothing folds and nothing is found clipped (#19157). */}
        <span ref={textRef} data-question className={`text-[var(--v2-text)] [overflow-wrap:anywhere] ${expanded ? "block max-h-[40vh] overflow-y-auto whitespace-pre-wrap" : "line-clamp-2"}`}>{questionOnly(waiting)}</span>
      </button></div>
      <Button size="sm" onClick={() => { takeSavedPrompt(project); }}>Don't send</Button>
      {(clipped || expanded) && <Button size="sm" variant="quiet" aria-expanded={expanded} onClick={toggle}>{expanded ? "Show less" : "Show more"}</Button>}</>}
    {graph.origin && <BackToGraph origin={graph.origin} project={project} at={HERE} onBack={graph.back} />}
  </div></div>;
}

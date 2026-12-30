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
  if (waiting === null && !graph.origin) return null;
  return <div data-map-question className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--v2-edge)] px-3 py-1.5 text-v2-body text-[var(--v2-muted)]">
    {waiting !== null && <><div role="status" className="min-w-0 grow basis-full" title={waiting}>
      {/* The question has lines of its own: in a narrow column the words before it took them all (#19072). */}
      <p className="m-0 truncate">{live ? "Not sent yet. It goes out as soon as the chat is open:" : "Not sent yet. It goes out when the orchestrator runs:"}</p>
      <p data-question className="m-0 line-clamp-2 text-[var(--v2-text)] [overflow-wrap:anywhere]">{questionOnly(waiting)}</p></div>
      <Button size="sm" onClick={() => { takeSavedPrompt(project); }}>Don't send</Button></>}
    {graph.origin && <BackToGraph origin={graph.origin} project={project} at={HERE} onBack={graph.back} />}
  </div>;
}

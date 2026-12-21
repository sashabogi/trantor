import { useHandoffState } from "../../../features/workspace/handoffState";
import { useEffect, type ComponentProps } from "react";
import { useReportProvider } from "./liveProvider";
import type { Card } from "../../../shared/api/client";
import type { SessionRow } from "../../../features/code/sessionsApi";
import { ChatHeader } from "./ChatHeader";
import { focusLine, sessionHeaderTitle } from "./sessionTitle";

export function SessionHeader({ project, session, card, state, ...props }: ComponentProps<typeof ChatHeader> & {
  project: string; session: SessionRow | null; card?: Card;
}) {
  const handoff = useHandoffState(project);
  const report = useReportProvider();
  const agent = session ? null : state.agent ?? null;
  useEffect(() => {
    report?.(agent);
    return () => report?.(null);
  }, [report, agent, project]);
  const handoffTask = !session && state.sessionId && handoff?.claimantSessionId === state.sessionId
    && (handoff.state === "CLAIMED" || handoff.state === "RECAPPED") ? handoff.task : null;
  const title = session
    ? focusLine(session.title) ? sessionHeaderTitle({ project, card: { title: session.title } }) : state.title
    : sessionHeaderTitle({ project, card, handoffTask });
  return <ChatHeader {...props} state={{ ...state, title, branch: state.branch || session?.branch || "" }} />;
}

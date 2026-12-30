// The faces of the messages between agents (#18959): a project's tile with the agent's small face, or the round face alone.
import type { CSSProperties } from "react";
import { brandFor } from "../../shared/Avatar";
import { ProjectTile } from "../../v2/ui/ProjectTile";
import { SeatAstronaut } from "../../v2/ui/SeatAstronaut";
import { projectColor } from "../../v2/ui/identity";
import { projectOf } from "./talkItems";
import "./agentTalk.css";

type TalkStyle = CSSProperties & Record<"--talk", string>;
export const talkStyle = (project: string): TalkStyle => ({ "--talk": projectColor(project) });

/** Who a person reads: a seat by its name, a project's own agent by the project. */
export function talkName(session: string): string {
  const seat = session.slice(0, session.indexOf(":"));
  return isSeat(session) ? `${seat} of ${projectOf(session)}` : projectOf(session);
}
/** Seats are named after the agent they run; anything else before the colon is a machine. */
const isSeat = (session: string) => /^(?:claude|codex|gpt|glm|zai|kimi|gemini|agy|deepseek|qwen|openrouter|opencode|minimax|grok)(?:-[^:]*)?:/i.test(session);

/** Whose face it is: what the hub knows about the session, then the seat's name. A project's own agent is Claude unless the hub says otherwise. */
function vendorOf(session: string, agent: string | undefined): string {
  if (agent && brandFor(agent)) return agent;
  if (isSeat(session)) return session.split(/[-:]/)[0].toLowerCase();
  return session.includes(":") ? "claude" : session;
}

export function RoundFace({ session, agent, size = 26 }: { session: string; agent?: string; size?: number }) {
  return <span aria-hidden className="talk-still inline-flex shrink-0 items-center justify-center rounded-full border border-[var(--v2-edge-2)] bg-[var(--v2-bg)]" style={{ width: size, height: size }}>
    <SeatAstronaut vendor={vendorOf(session, agent)} state="ready" size={size - 6} surface="var(--v2-bg)" />
  </span>;
}

export function TalkTile({ session, agent, size = 34 }: { session: string; agent?: string; size?: number }) {
  return <span aria-hidden className="relative mr-1.5 inline-flex shrink-0">
    <ProjectTile name={projectOf(session)} size={size} />
    <span className="talk-face talk-still"><SeatAstronaut vendor={vendorOf(session, agent)} state="ready" size={Math.round(size * 0.44)} surface="var(--v2-bg)" /></span>
  </span>;
}

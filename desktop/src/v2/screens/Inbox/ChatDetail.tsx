import type { ChatItem } from "./model";
import type { Navigate } from "../../routes";
import { Button, ProjectTile } from "../../index";
import { openWorkspaceSeat } from "../../shell/seatIntent";

/** Reuse the existing Chat answer flow, including its live prompt/stale answer checks. */
export function ChatDetail({ item, onNavigate }: { item: ChatItem; onNavigate: Navigate }) {
  return <section aria-label="Chat question" className="flex min-w-0 flex-1 flex-col gap-4 bg-[var(--v2-bg)] p-5">
    <div className="flex items-center gap-2 text-v2-body text-[var(--v2-muted)]"><ProjectTile name={item.project} size={18} />{item.project} · {item.chat.kind === "terminal" ? "Terminal prompt" : "Question"}</div>
    <h2 className="m-0 text-v2-title font-semibold">{item.title}</h2>
    {item.chat.detail.text && item.chat.detail.text !== item.title && <p className="whitespace-pre-wrap text-v2-base">{item.chat.detail.text}</p>}
    <div><Button variant="primary" onClick={() => {
      openWorkspaceSeat(item.project, "__orchestrator__"); onNavigate("workspace", item.project);
    }}>Open in Chat</Button></div>
  </section>;
}

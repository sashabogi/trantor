import { BrandGlyph } from "../../shared/Avatar";
import { modelLabel } from "../chat/modelLabel";
import { sessionAge, type SessionRow } from "./sessionsApi";

export function SessionCard({ session, onOpen }: { session: SessionRow; onOpen: () => void }) {
  const model = modelLabel(session.model);
  return (
    <button type="button"
      onClick={onOpen}
      className="w-full rounded-[10px] border border-tr-edge bg-white/[0.025] px-3 py-2.5 text-left hover:bg-white/[0.05]"
      style={{ contentVisibility: "auto", containIntrinsicSize: "0 62px" }}>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{session.title}</span>
        <span className="tr-mono shrink-0 text-[10px] text-tr-muted">{sessionAge(session.updatedAt)}</span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 tr-mono text-[10px] text-tr-muted">
        <BrandGlyph name={session.harness} size={12} />
        <span className="shrink-0">{session.messageCount.toLocaleString()} msgs</span>
        <span className="shrink-0" title={model.full || "Model unavailable"}>
          {model.short || "model unavailable"}
        </span>
        {session.branch && (
          <span className="ml-auto shrink-0 rounded-[6px] bg-tr-doing/10 px-1.5 py-0.5 text-tr-doing">
            {session.branch}
          </span>
        )}
      </div>
      {session.lastMessage && session.lastMessage !== session.title && (
        <div className="mt-1 truncate text-[10.5px] text-tr-muted/75">{session.lastMessage}</div>
      )}
    </button>
  );
}

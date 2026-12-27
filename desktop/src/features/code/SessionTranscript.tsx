import { useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { Icon as UIIcon } from "../../v2/ui/Icon";
import { foundMessageIndex, harnessLabel, sessionTranscript,
  type HistoryHit, type SessionRow, type TranscriptMessage } from "./sessionsApi";

export function ReadOnlyTranscript({ project, session, hit, onBack }: {
  project: string;
  session: SessionRow;
  hit?: HistoryHit;
  onBack: () => void;
}) {
  const [messages, setMessages] = useState<TranscriptMessage[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setMessages([]);
    setError(null);
    sessionTranscript(project, session)
      .then(rows => { if (alive) setMessages(rows); })
      .catch(reason => { if (alive) setError(String(reason)); });
    return () => { alive = false; };
  }, [project, session.id, session.harness]);
  const found = foundMessageIndex(messages, hit);
  const anchor = useRef<HTMLDivElement>(null);
  useEffect(() => { anchor.current?.scrollIntoView?.({ block: "center" }); }, [messages, found]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-tr-edge px-3 py-2.5">
        <button type="button" onClick={onBack} title="Back to session history"
          className="rounded-[7px] p-1 text-tr-muted hover:bg-white/[0.05] hover:text-tr-text">
          <UIIcon icon={ArrowLeft} size={14}  />
        </button>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12.5px] font-medium">{session.title}</div>
          <div className="tr-mono truncate text-[10.5px] text-tr-muted">
            {harnessLabel(session.harness)} · {session.messageCount.toLocaleString()} msgs · read-only
          </div>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {!messages.length && !error && <div className="py-3 text-[12px] text-tr-muted">Reading transcript…</div>}
        {error && <div className="tr-mono py-3 text-[11px] text-tr-fail">{error}</div>}
        {hit && messages.length > 0 && found < 0 && (
          <div className="py-2 text-[10.5px] text-tr-muted">Opened at the top; the found message could not be matched to this transcript.</div>
        )}
        {messages.map((message, index) => (
          <div ref={index === found ? anchor : undefined} key={`${index}:${message.role}`} className="mb-3" style={{ contentVisibility: "auto", containIntrinsicSize: "0 64px" }}>
            <div className="mb-1 text-[10px] uppercase tracking-wider text-tr-muted">
              {message.role === "user" ? "you" : harnessLabel(session.harness)}
            </div>
            <div className={`whitespace-pre-wrap break-words rounded-lg px-3 py-2 text-[12px] leading-relaxed ${
              message.role === "user" ? "bg-tr-panel" : "bg-black/25"
            }`}>
              {message.text}
            </div>
          </div>
        ))}
      </div>
      <div className="shrink-0 border-t border-tr-edge px-3 py-2 text-[10.5px] text-tr-muted">
        Historical transcript · no messages or commands are sent from this view.
      </div>
    </div>
  );
}

// #17577: an orchestrator's question to the operator (relay_ask to owner or a roster person) is a bus
// message the Inbox could always answer — but the operator was reading Chat, which only printed it.
// This is that question inside the conversation: its quick answers or a reply, sent exactly as the
// Inbox sends it (a reply with `re` set to the ask), so the hub, the Inbox and the phone see one answer.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, MessageCircleQuestion, X } from "lucide-react";
import type { HubClient, Message } from "../../shared/api/client";
import { useTasks } from "../../shared/tasks";
import { ago } from "../../shared/time";
import { markAnswered, markSeen, onSeenChange } from "../../shared/seen";
import type { MessageItem } from "../inbox/needsYou";
import { publishOpenAsks } from "../inbox/openAsks";
import { useProjectClient } from "./useAgentTalk";
import { projectOf } from "./talkItems";
import { talkTime } from "./AgentTalk";
import { talkName, talkStyle, TalkTile } from "./TalkFace";
import { ANSWERED_NOTE_MS, asksWaitingIn, DISMISSED_TEXT, mayBeSettled } from "./operatorAsks";
import { Linked } from "../../v2/chat/Linked";
import { Button } from "../../v2/ui/Button";
import { Icon as UIIcon } from "../../v2/ui/Icon";
import { IconButton } from "../../v2/ui/IconButton";
import { seatLabel } from "../../v2/ui/identity";
import { useInboxData } from "../../v2/screens/Inbox/useInboxData";

function AskCard({ item, settled, onAnswer, onDismiss, onOpened }: {
  item: MessageItem; settled: boolean; onAnswer: (text: string) => Promise<void>; onDismiss: () => Promise<void>;
  onOpened?: (card: HTMLElement) => void;
}) {
  // #17760: folded, an old question keeps no answer button to press by mistake.
  const [unfolded, setUnfolded] = useState(false);
  const opened = useRef<HTMLElement | null>(null);
  // The answers are the reason to press Show, so they must not open behind the message box.
  useLayoutEffect(() => { if (unfolded && opened.current) onOpened?.(opened.current); }, [unfolded, onOpened]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState("");
  const message = item.message;
  // #18959: an agent of another project asks in its own colour. That question never folds.
  const other = message.from.includes(":") && projectOf(message.from).toLowerCase() !== item.project.toLowerCase() ? projectOf(message.from) : null;
  const who = other ? talkName(message.from) : seatLabel(message.from);
  const reply = async (body: string) => {
    const trimmed = body.trim();
    if (!trimmed || busy) return;
    setBusy(true); setSending(body); setError("");
    try { await onAnswer(trimmed); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); setSending(null); }
  };
  const dismiss = async () => {
    if (busy) return;
    setBusy(true); setError("");
    try { await onDismiss(); }
    catch (reason) { setError(`Could not dismiss: ${reason instanceof Error ? reason.message : String(reason)}`); }
    finally { setBusy(false); }
  };
  const close = <IconButton label="Dismiss question" title="Dismiss without answering. It leaves the Inbox and your phone too." size={22}
    onClick={() => void dismiss()}><UIIcon icon={X} size={14} aria-hidden /></IconButton>;
  if (settled && !unfolded && !other) return (
    <section data-testid="operator-ask" data-ask-id={message.id} data-folded aria-label={`Earlier question from ${who}`}
      className="flex flex-col gap-1 rounded-xl border border-[var(--v2-warn)] bg-[var(--v2-warn-panel)] px-3 py-2">
      <div className="flex items-center gap-3">
        <UIIcon icon={MessageCircleQuestion} size={16} aria-hidden className="shrink-0 text-[var(--v2-warn)]" />
        <div className="min-w-0 flex-1" title={message.text}>
          <div className="text-v2-small font-medium text-[var(--v2-warn)]">Still waiting for your answer</div>
          <div className="line-clamp-2 text-v2-base leading-[1.45] text-[var(--v2-text)] [overflow-wrap:anywhere]">{message.text.replace(/^❓\s*ask on #\d+:\s*/, "")}</div>
        </div>
        <Button size="sm" onClick={() => setUnfolded(true)}>Show</Button>
        {close}
      </div>
      {error && <div role="alert" className="text-v2-small text-[var(--v2-bad)]">{error}</div>}
    </section>
  );
  return (
    <section ref={opened} data-testid="operator-ask" data-ask-id={message.id} aria-label={`Question from ${who}`}
      data-other-project={other ?? undefined} style={other ? talkStyle(other) : undefined}
      className={`talk-ask flex flex-col gap-2 rounded-xl px-3 py-2.5 ${other ? "talk-card" : "bg-[var(--v2-panel)]"}`}>
      {other ? <div className="flex min-w-0 items-center gap-2.5">
        <TalkTile session={message.from} />
        <div className="min-w-0 flex-1">
          <div className="talk-name truncate text-v2-base font-semibold">{who}</div>
          <div className="text-v2-small text-[var(--v2-text-2)]">to you · since {talkTime(item.ts)} · ask #{message.id}</div>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-v2-base font-semibold text-[var(--v2-warn)]"><UIIcon icon={MessageCircleQuestion} size={16} aria-hidden />Asks you</span>
        {close}
      </div> : <div className="flex items-center gap-2 text-v2-small text-[var(--v2-muted)]">
        <UIIcon icon={MessageCircleQuestion} size={14} aria-hidden className="shrink-0 text-[var(--v2-warn)]" />
        <span className="truncate">{who} asks · waiting on you</span>
        <span className="flex-1" />
        <span className="v2-mono shrink-0">ask #{message.id}</span>
        <span className="shrink-0">{ago(item.ts)}</span>
        {close}
      </div>}
      <div className="whitespace-pre-wrap text-v2-base leading-[1.55] text-[var(--v2-text)] [overflow-wrap:anywhere]">{other ? message.text : <Linked text={message.text} />}</div>
      {!!message.options?.length && (
        <div role="group" aria-label="Quick answers" className="flex flex-wrap gap-1.5">
          {message.options.map((answer, i) => (
            <Button key={answer} size="sm" variant={other && i === 0 ? "primary" : "secondary"} disabled={busy} busy={sending === answer ? true : undefined} busyLabel="Sending…"
              onClick={() => void reply(answer)}>{answer}</Button>
          ))}
        </div>
      )}
      <form className="flex items-center gap-1.5" onSubmit={e => { e.preventDefault(); void reply(text); }}>
        <input aria-label={`Answer ${who}`} value={text} onChange={e => setText(e.target.value)} disabled={busy}
          placeholder="Or answer in your own words"
          className="v2-control min-w-0 flex-1 rounded-lg border border-[var(--v2-control-edge)] bg-[var(--v2-panel-2)] px-2 py-1 text-v2-base text-[var(--v2-text)] placeholder:text-[var(--v2-muted)] disabled:opacity-50" />
        <Button type="submit" variant="primary" size="sm" disabled={!text.trim() || busy} busy={sending === text ? true : undefined} busyLabel="Sending…">Answer</Button>
      </form>
      {error && <div role="alert" className="text-v2-small text-[var(--v2-bad)]">{error}</div>}
    </section>
  );
}

function OpenAsks({ project, client, className, wroteAt, onOpened }: {
  project: string; client: HubClient; className: string; wroteAt: number | null; onOpened?: (card: HTMLElement) => void;
}) {
  const data = useInboxData(client);
  const cards = useTasks(client);
  // An answer recorded anywhere (the Inbox, another window) drops the ask here at once.
  const [answers, bump] = useState(0);
  useEffect(() => onSeenChange(() => bump(n => n + 1)), []);
  const asks = useMemo(() => asksWaitingIn({ intake: data.intake, filings: data.filings, messages: data.messages,
    proposals: data.proposals, holds: data.holds, peers: data.peers, cards }, project),
  // eslint-disable-next-line react-hooks/exhaustive-deps -- answers re-evaluates a question answered elsewhere
  [data.intake, data.filings, data.messages, data.proposals, data.holds, data.peers, cards, project, answers]);
  useEffect(() => { publishOpenAsks(project, asks.map(item => item.message)); }, [project, asks]);

  const [receipt, setReceipt] = useState<{ project: string; message: Message; text: string } | null>(null);
  useEffect(() => {
    if (!receipt) return;
    const timer = setTimeout(() => setReceipt(null), ANSWERED_NOTE_MS);
    return () => clearTimeout(timer);
  }, [receipt]);
  const reply = async (message: Message, text: string) => {
    await client.send(message.from, text, message.project, message.id);
    markSeen(message.id);
    markAnswered(message.id);
    void client.delivered(message.id);
    setReceipt({ project, message, text });
  };
  // The hub closes it, so the Inbox and the phone drop it too. It never wakes the asker.
  const dismiss = async (message: Message) => {
    await client.send(message.from, DISMISSED_TEXT, message.project, message.id, false);
    markSeen(message.id);
    markAnswered(message.id);
    void client.delivered(message.id);
  };
  const shown = receipt?.project === project ? receipt : null;
  if (asks.length === 0 && !shown) return null;
  return (
    <div data-operator-asks className={`flex flex-col gap-2 ${className}`}>
      {asks.map(item => <AskCard key={item.key} item={item} settled={mayBeSettled(item.ts, wroteAt)}
        onAnswer={text => reply(item.message, text)} onDismiss={() => dismiss(item.message)} onOpened={onOpened} />)}
      {shown && (
        <div role="status" data-testid="operator-ask-answered" className="flex items-start gap-2 text-v2-small text-[var(--v2-muted)]">
          <UIIcon icon={Check} size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--v2-ok)]" />
          <span className="min-w-0 break-words">Answered {seatLabel(shown.message.from)}: {shown.text}</span>
        </div>
      )}
    </div>
  );
}

/** The project's open operator asks, answerable where the operator reads them. `enabled` is false for
 *  a session history or a seat's chat; `className` carries the host's horizontal padding. */
export function OperatorAsk({ project, enabled = true, className = "", wroteAt = null, onOpened }: {
  project: string; enabled?: boolean; className?: string; /** When the operator last wrote in this chat. */ wroteAt?: number | null;
  /** A folded question was opened: the host brings it into view. */ onOpened?: (card: HTMLElement) => void;
}) {
  const client = useProjectClient(enabled ? project : null);
  if (!client) return null;
  return <OpenAsks project={project} client={client} className={className} wroteAt={wroteAt} onOpened={onOpened} />;
}

// #18959: a message between agents in the chat. Another project's agent is a card in that project's colour; a helper
// of this project is a face and its words. The words are other agents' text and stay plain text, without links.
import { memo, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Clock } from "lucide-react";
import { Button } from "../../v2/ui/Button";
import { Icon as UIIcon } from "../../v2/ui/Icon";
import { projectOf, type Said, type TalkCard, type TalkItem } from "./talkItems";
import { saveChatTalk } from "./agentTalkPrefs";
import { RoundFace, talkName, talkStyle, TalkTile } from "./TalkFace";
import "./agentTalk.css";

/** An opened card shows this many first. */
const FIRST = 4;
const CLAMP = 6;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "5:24 PM", with the day once it is no longer today. */
export function talkTime(ts: number, now = Date.now()): string {
  const at = new Date(ts), time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return at.toDateString() === new Date(now).toDateString() ? time : `${at.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}
const Time = ({ ts }: { ts: number }) => <time dateTime={new Date(ts).toISOString()} className="whitespace-nowrap">{talkTime(ts)}</time>;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** Someone's words: the first lines, then all of them with their number. */
export function Words({ text, cut, lines = CLAMP, className = "" }: { text: string; cut?: boolean; lines?: number; className?: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [total, setTotal] = useState(() => text.split("\n").length);
  // Counted as drawn where the page has a layout; by the text's own lines where it has none.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const count = () => {
      const height = parseFloat(getComputedStyle(el).lineHeight);
      setTotal(el.clientHeight > 0 && height > 0 ? Math.round(el.scrollHeight / height) : text.split("\n").length);
    };
    count();
    const Observer = globalThis.ResizeObserver;
    if (!Observer) return;
    const watch = new Observer(count);
    watch.observe(el);
    return () => watch.disconnect();
  }, [text]);
  return <div className="min-w-0">
    <div ref={ref} data-talk-words className={`whitespace-pre-wrap leading-[1.5] [overflow-wrap:anywhere] ${className}`}
      style={open ? undefined : { display: "-webkit-box", WebkitLineClamp: lines, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{text}</div>
    {total > lines && <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}
      className="v2-control mt-1 inline-flex items-center gap-1 rounded-sm border-0 bg-transparent p-0 text-v2-small font-medium text-[var(--v2-text)] underline underline-offset-2">
      {open ? "Show less" : `Show all, ${plural(total, "line")}`}
    </button>}
    {cut && open && <div className="text-v2-small text-[var(--v2-text-2)]">The rest is no longer on the hub.</div>}
  </div>;
}

function Between({ message, me }: { message: Said; me: string }) {
  const [from, to] = message.out ? [projectOf(me), talkName(message.partner)] : [talkName(message.partner), projectOf(me)];
  return <span className="min-w-0 [overflow-wrap:anywhere]"><span className="talk-name font-semibold">{from}</span> to {to}</span>;
}

function Waiting({ message, me }: { message: Said; me: string }) {
  return <span data-talk-waiting className="inline-flex min-w-0 items-center gap-1 text-v2-small text-[var(--v2-text)]">
    <UIIcon icon={Clock} size={12} aria-hidden />
    <span>{message.out ? `Waits for ${talkName(message.partner)}` : `Waits for ${projectOf(me)}`} since <Time ts={message.ts} /></span>
  </span>;
}

export type TalkView = { me: string; agents: ReadonlyMap<string, string>; start: "folded" | "open" };

const CardView = memo(function CardView({ card, me, agent, start, newest }: { card: TalkCard; me: string; agent?: string; start: TalkView["start"]; newest: boolean }) {
  // Until the person says otherwise, the start in Settings holds.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [all, setAll] = useState(false);
  const open = chosen ?? start === "open";
  const { messages, partner } = card, name = talkName(partner), last = messages[messages.length - 1], before = messages[messages.length - 2];
  const count = plural(messages.length, "message");
  const label = `Messages with ${name}, ${count}, last at ${talkTime(last.ts)}`;
  const box = { "data-talk-card": partner, style: talkStyle(card.project), role: "group", "aria-label": label } as const;
  if (!open && !newest) return <div {...box}>
    <button type="button" aria-expanded={false} aria-label={`Open ${count} with ${name}, last at ${talkTime(last.ts)}`} onClick={() => setChosen(true)}
      className="talk-card talk-card-line flex min-h-10 w-full min-w-0 items-center gap-2.5 px-3 py-1.5 text-left text-v2-base text-[var(--v2-text)]">
      <TalkTile session={partner} agent={agent} size={26} />
      <span className="min-w-0 flex-1 truncate"><span className="talk-name font-semibold">{name}</span>, {count}</span>
      {card.waiting && <Waiting message={card.waiting} me={me} />}
      <span className="shrink-0 text-v2-small text-[var(--v2-text-2)]"><Time ts={last.ts} /></span>
      <UIIcon icon={ChevronDown} size={14} aria-hidden className="shrink-0" />
    </button>
  </div>;
  const shown = all ? messages : messages.slice(-FIRST), rest = messages.length - shown.length;
  return <div {...box} className="talk-card flex min-w-0 flex-col gap-2 px-3 py-2.5">
    <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5">
      <TalkTile session={partner} agent={agent} />
      <div className="min-w-0 flex-1 basis-32">
        <div className="talk-name truncate text-v2-base font-semibold">{name}</div>
        <div className="text-v2-small text-[var(--v2-text-2)]">{count} · <Time ts={last.ts} /></div>
      </div>
      {(open || messages.length > 1) && <Button size="sm" aria-expanded={open} aria-label={`${open ? "Fold" : "Show"} the messages with ${name}`}
        icon={<UIIcon icon={open ? ChevronUp : ChevronDown} size={14} aria-hidden />}
        onClick={() => { setChosen(!open); setAll(false); }}>{open ? "Fold" : messages.length === 2 ? "Show both" : "Show more"}</Button>}
    </div>
    {card.waiting && <Waiting message={card.waiting} me={me} />}
    {open ? <>
      {rest > 0 && <button type="button" onClick={() => setAll(true)} className="v2-control self-start rounded-sm border-0 bg-transparent p-0 text-v2-small font-medium text-[var(--v2-text)] underline underline-offset-2">Show {rest} earlier</button>}
      <ol className="m-0 flex list-none flex-col gap-2 p-0">
        {shown.map(message => <li key={message.id} data-talk-message={message.id} className={`talk-said min-w-0 px-3 py-2 ${message.out ? "ml-5" : "mr-5"}`}>
          <div className="flex items-baseline gap-2 text-v2-small text-[var(--v2-text-2)]"><Between message={message} me={me} /><span className="ml-auto shrink-0"><Time ts={message.ts} /></span></div>
          <Words text={message.text} cut={message.cut} className="text-v2-base text-[var(--v2-text)]" />
        </li>)}
      </ol>
    </> : <>
      {before && <div data-talk-before className="truncate text-v2-body text-[var(--v2-text-2)]"><span className="font-semibold">{before.out ? projectOf(me) : name}:</span> {oneLine(before.text.slice(0, 400))}</div>}
      <div data-talk-message={last.id} className="min-w-0">
        <div className="text-v2-small text-[var(--v2-text-2)]"><Between message={last} me={me} /></div>
        <Words text={last.text} cut={last.cut} className="text-v2-base text-[var(--v2-text)]" />
      </div>
    </>}
  </div>;
});

/** A helper of the same project, from the bus or from the agent's own session. */
export const HelperLine = memo(function HelperLine({ session, agent, name, out = false, brief = false, ts, text, cut }: {
  session: string; agent?: string; name: string; /** Written to the helper. */ out?: boolean; /** One line is enough. */ brief?: boolean; ts?: number; text: string; cut?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const known = ts !== undefined && Number.isFinite(ts);
  const who = <span className="font-semibold text-[var(--v2-text)]">{out ? `to ${name}` : name}</span>;
  if (brief && !open) return <div data-talk-helper={name} role="group" aria-label={`${out ? "To" : "From"} ${name}`} className="flex min-w-0 items-center gap-2.5 text-v2-small text-[var(--v2-muted)]">
    <RoundFace session={session} agent={agent} />
    <button type="button" aria-expanded={false} onClick={() => setOpen(true)} className="v2-control flex min-w-0 flex-1 items-center gap-1.5 rounded-sm border-0 bg-transparent p-0 text-left text-v2-small text-[var(--v2-text-2)] hover:text-[var(--v2-text)]">
      <span className="shrink-0">{who}</span><span className="min-w-0 flex-1 truncate">{oneLine(text.slice(0, 400))}</span>
      {known && <span className="shrink-0 text-[var(--v2-muted)]"><Time ts={ts} /></span>}
    </button>
  </div>;
  return <div data-talk-helper={name} role="group" aria-label={`${out ? "To" : "From"} ${name}`} className="flex min-w-0 items-start gap-2.5">
    <RoundFace session={session} agent={agent} />
    <div className="min-w-0 flex-1">
      <div className="text-v2-small text-[var(--v2-muted)]">{who} helper{known && <> · <Time ts={ts} /></>}
        {brief && <button type="button" aria-expanded onClick={() => setOpen(false)} className="v2-control ml-2 border-0 bg-transparent p-0 text-v2-small text-[var(--v2-text-2)] underline underline-offset-2">Fold</button>}
      </div>
      <Words text={text} cut={cut} className="text-v2-body text-[var(--v2-text-2)]" />
    </div>
  </div>;
});

export const TalkItems = memo(function TalkItems({ items, me, agents, start, newest }: TalkView & { items: readonly TalkItem[]; /** The newest card of the chat, when it is one of these. */ newest: string | null }) {
  return <div data-agent-talk className="my-1 flex min-w-0 max-w-[760px] flex-col gap-2">{items.map(item => item.kind === "card"
    ? <CardView key={item.key} card={item} me={me} agent={agents.get(item.partner)} start={start} newest={item.key === newest} />
    : <HelperLine key={item.key} session={item.partner} agent={agents.get(item.partner)} name={item.partner.slice(0, item.partner.indexOf(":"))}
      out={item.message.out} brief={item.message.status || item.message.out} ts={item.message.ts} text={item.message.text} cut={item.message.cut} />)}</div>;
});

/** What hidden messages leave behind: one line with their number. */
export function HiddenTalk({ count, project }: { count: number; project: string }) {
  return <div data-talk-hidden className="my-1 flex items-center gap-2 text-v2-small text-[var(--v2-muted)]">
    <span>{plural(count, "agent message")} hidden</span>
    <Button size="sm" variant="quiet" aria-label="Show the agent messages in this chat" onClick={() => saveChatTalk(project, true)}>Show</Button>
  </div>;
}

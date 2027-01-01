// #19542 — the answer column (direction A): every way to answer stands beside the picture. Per
// picture This one / Not this / words; for all All good / None of these / words; one Send that says
// what goes. When nothing waits: "Nothing for you to decide", notes still possible.
import { useState } from "react";
import { Check, Undo2, X } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import type { LiveEntry, LiveItem, StoredLiveAnswer } from "./model";
import { makerOf } from "./model";
import { draftAny, notePlace, perOf, setAll, setAllWords, setAsk, setPick, setWords, ANSWER_LIMITS, type LiveDraft, type PerPicture } from "./answer";
import type { Answer } from "./LiveAnswer";
import { GoodButton } from "./LiveAnswer";
import type { LiveActions } from "./LivePanel";
import { LiveStop } from "./LiveStop";

type ColumnProps = {
  item: LiveItem;
  ordered: LiveEntry[];
  index: number;
  draft: LiveDraft;
  setDraft: (next: LiveDraft) => void;
  busy: boolean;
  error: string;
  summary: string;
  limit: string | null;
  send: () => void;
  decide: boolean;
  sent: StoredLiveAnswer | null | undefined;
  answer: Answer;
  actions: LiveActions;
};
function Words({ value, onChange, label }: { value: string; onChange: (words: string) => void; label: string }) {
  return <textarea className="live-answer-words" rows={2} maxLength={ANSWER_LIMITS.note} placeholder={label} value={value} onChange={event => onChange(event.target.value)} />;
}
function NoteRow({ index, place, words, onDrop }: { index: number; place?: string; words: string; onDrop?: () => void }) {
  return <div className="live-answer-note">
    <span className="live-answer-pin">{index + 1}</span>
    <p>{place ? <span className="live-answer-place">{place}</span> : null}{words || "See the picture."}</p>
    {onDrop && <button className="live-quiet" aria-label={`Remove note ${index + 1}`} onClick={onDrop}><Icon icon={X} size={14} /></button>}
  </div>;
}
export function LiveAnswerColumn({ item, ordered, index, draft, setDraft, busy, error, summary, limit, send, decide, sent, answer, actions }: ColumnProps) {
  const [adding, setAdding] = useState(false);
  const entry = ordered[Math.min(index, ordered.length - 1)];
  const per: PerPicture = entry ? perOf(draft, entry.id) : { pick: null, words: "", notes: [] };
  const maker = makerOf(item.by);
  const stopped = item.state === "stopped";
  const canSend = !busy && !limit && (Boolean(summary) || draftAny(draft));
  if (sent && !adding) {
    return <div className="live-answer-col">
      <div className="live-answer-what">
        <h3>What you sent</h3>
        {sent.choice && <div className="live-answer-note"><span className="live-answer-tick"><Icon icon={Check} size={14} /></span><p>Picture {sent.choice.picture}, {sent.choice.pick === "this" ? "this one" : "not this"}</p></div>}
        {sent.all && <div className="live-answer-note"><span className="live-answer-tick"><Icon icon={Check} size={14} /></span><p>{sent.all === "all_good" ? "All good" : "None of these"}</p></div>}
        {sent.notes.map((note, i) => <NoteRow key={i} index={i} words={note.words} place={notePlace(note)} />)}
        {sent.text.split("\n").filter((line, i) => i > 0 && line && !/^Note \d+/.test(line) && !/^Picture \d+/.test(line)).map((line, i) => <p key={i} className="live-answer-line">{line}</p>)}
      </div>
      <div className="live-answer-more">
        <button disabled={busy} onClick={() => setAdding(true)}>Add a note</button>
      </div>
    </div>;
  }
  return <div className="live-answer-col">
    {item.ask && <div className="live-answer-ask">
      <h3>{item.ask.text || "Choose one"}</h3>
      <div className="live-answer-choices">{item.ask.choices.map(choice => <button key={choice} aria-pressed={draft.ask === choice} className={draft.ask === choice ? "live-primary" : ""} disabled={busy} onClick={() => setDraft(setAsk(draft, choice))}>{choice}</button>)}</div>
    </div>}
    {decide && entry && <div className="live-answer-sec">
      <h3>Picture {index + 1}</h3>
      <div className="live-answer-two">
        <button aria-pressed={per.pick === "this"} className={per.pick === "this" ? "live-primary" : ""} disabled={busy} onClick={() => setDraft(setPick(draft, entry.id, "this"))}><Icon icon={Check} size={14} /> This one</button>
        <button aria-pressed={per.pick === "not"} disabled={busy} onClick={() => setDraft(setPick(draft, entry.id, "not"))}>Not this</button>
      </div>
      <Words value={per.words} onChange={words => setDraft(setWords(draft, entry.id, words))} label="Say why, if you like" />
    </div>}
    {entry && per.notes.length > 0 && <div className="live-answer-sec">
      <h3>Notes on picture {index + 1}</h3>
      {per.notes.map((note, i) => <NoteRow key={i} index={i} words={note.words} place={notePlace(note)} onDrop={() => setDraft({ ...draft, per: { ...draft.per, [entry.id]: { ...per, notes: per.notes.filter((_, at) => at !== i) } } })} />)}
    </div>}
    {!decide && !sent && item.state === "done" && <div className="live-answer-sec">
      <GoodButton item={item} answer={answer} />
    </div>}
    {!decide && <p className="live-answer-quiet" role="status">{item.state === "done" || item.state === "stopped" ? "Finished. Nothing for you to decide." : "Work in progress. Nothing for you to decide."}</p>}
    {decide && ordered.length > 1 && <div className="live-answer-sec">
      <h3>Or answer for all {ordered.length}</h3>
      <div className="live-answer-two">
        {!item.ask && <button aria-pressed={draft.all.pick === "all_good"} disabled={busy} onClick={() => setDraft(setAll(draft, "all_good"))}>All good</button>}
        <button aria-pressed={draft.all.pick === "none"} className={draft.all.pick === "none" ? "live-primary" : ""} disabled={busy} onClick={() => setDraft(setAll(draft, "none"))}>None of these</button>
      </div>
      <Words value={draft.all.words} onChange={words => setDraft(setAllWords(draft, words))} label="Words for all, if you like" />
    </div>}
    {stopped && item.offers.length > 0 && <div className="live-answer-sec live-answer-offers">
      {item.offers.map(offer => <button className="live-primary" key={offer} disabled={busy} onClick={() => void answer.run(() => actions.send(offer))}>{offer}</button>)}
    </div>}
    <span className="live-grow" />
    <div className="live-answer-foot">
      {item.kind === "job" && item.state === "running" && <LiveStop project={item.project} disabled={busy} stop={() => void answer.run(() => actions.send(`Please stop: ${item.title}`))} />}
      {limit && <p role="alert" className="live-error">{limit}</p>}
      <button className="live-primary live-answer-send" disabled={!canSend} onClick={send}>
        <Icon icon={busy ? Undo2 : Check} size={16} /> {busy ? "Sending…" : summary ? `Send: ${summary}` : "Send"}
      </button>
      <p className="live-answer-maker">{maker} gets it and starts the next round.</p>
      {error && <p role="alert" className="live-error">{error}</p>}
    </div>
  </div>;
}

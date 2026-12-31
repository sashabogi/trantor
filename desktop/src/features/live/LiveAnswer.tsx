import { useState, type ReactNode } from "react";
import { Archive, Check, Images, MessageSquare, Pencil, RotateCcw } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import type { LiveApi } from "./api";
import type { LiveActions } from "./LivePanel";
import { LiveStop } from "./LiveStop";
import { countOf } from "./library";
import { dayTime, makerOf, putAwayReasonText, timeOf, type LiveEntry, type LiveItem } from "./model";

const words = (error: Error | string) => error instanceof Error ? error.message : error;
const plain = (text: string) => /[.!?]$/.test(text) ? text : `${text}.`;
/** "Looks good" is two things, the mark and the message. Each is only done once, and what failed is said by its name. */
export function useAnswer({ item, api, actions, library, reload }: { item: LiveItem; api: LiveApi; actions: LiveActions; library: boolean; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [half, setHalf] = useState({ rev: -1, marked: false, told: false });
  const run = async (action: () => Promise<void>) => { setBusy(true); setError(""); try { await action(); } catch (e) { setError(plain(e instanceof Error ? e.message : String(e))); } finally { setBusy(false); } };
  // An answer about a result is a look at it. The answer itself has gone out, so a failure here stays quiet and the item stays unseen.
  const look = () => { if (item.state !== "running" && !item.seen) void api.seen(item.project, item.id, item.rev).catch(() => {}); };
  const good = () => run(async () => {
    const before = half.rev === item.rev || half.marked ? half : { marked: false, told: false };
    // The mark goes first: sending the message moves the view to the chat.
    const mark = library && !before.marked && item.mark !== "approved" ? await api.mark(item.project, item.id, { mark: "approved" }).then(() => "", words) : "";
    const message = before.told ? "" : await actions.send(`Looks good: ${item.title}`).then(() => "", words);
    if (!message) look();
    if (library && !mark) reload();
    setHalf(mark || message ? { rev: item.rev, marked: !mark, told: !message } : { rev: -1, marked: false, told: false });
    if (mark && message) throw new Error(`Neither worked. Not approved: ${plain(mark)} No message: ${plain(message)}`);
    if (mark) throw new Error(`${makerOf(item.by)} got your message, but it is not marked as approved. ${plain(mark)} Press Looks good again.`);
    if (message) throw new Error(library ? `It is marked as approved, but ${makerOf(item.by)} did not get your message. ${plain(message)}` : message);
  });
  const putAway = () => run(async () => {
    await api.putAway(item.project, item.id, "put_away");
    look();
    reload();
  });
  const bringBack = () => run(async () => {
    await api.bringBack(item.project, item.id);
    reload();
  });
  const [back, setBack] = useState<{ to: number; from: number; marked: boolean } | null>(null);
  const tell = (to: number) => actions.send(`Go back to version ${to}: ${item.title}`).then(() => "", words);
  const unheard = (to: number, why: string) => new Error(`Version ${to} is the current one now, but ${makerOf(item.by)} did not get your message. ${plain(why)}`);
  /** Going back is two things as well: without the message the maker goes on from the wrong version. */
  const goBack = (to: number, from: number, file: string | null) => run(async () => {
    const told = back?.to === to && back.from === from && !back.marked;
    const mark = await api.mark(item.project, item.id, { current: file }).then(() => "", words), message = told ? "" : await tell(to);
    if (!message) look();
    if (!mark) reload();
    setBack(!mark === !message ? null : { to, from, marked: !mark });
    if (mark && message) throw new Error(`Neither worked. Version ${from} is still the current one: ${plain(mark)} No message: ${plain(message)}`);
    if (mark) throw new Error(`${makerOf(item.by)} got your message, but version ${from} is still the current one. ${plain(mark)} Press Go back to this one again.`);
    if (message) throw unheard(to, message);
  });
  const tellAgain = (to: number) => run(async () => { const message = await tell(to); if (message) throw unheard(to, message); look(); setBack(null); });
  return { busy, error, run, look, good, putAway, bringBack, untold: half.marked && !half.told, goBack, tellAgain, backUntold: back?.marked ? back.to : null };
}
export type Answer = ReturnType<typeof useAnswer>;
/** What went wrong, and the message about going back when only that is missing. */
export function AnswerTrouble({ answer }: { answer: Answer }) {
  const { error, backUntold, busy } = answer;
  return <>{error && <p role="alert" className="live-error">{error}</p>}{backUntold !== null && <button disabled={busy} onClick={() => void answer.tellAgain(backUntold)}>Send the message about version {backUntold} again</button>}</>;
}
export function GoodButton({ item, answer }: { item: LiveItem; answer: Answer }) {
  if (item.mark === "approved" && !answer.untold) return <p className="live-approved" role="status"><Icon icon={Check} size={16} /> Approved{item.markAt ? ` ${dayTime(item.markAt)}` : ""}</p>;
  return <button className="live-primary" disabled={answer.busy} onClick={() => void answer.good()}><Icon icon={Check} size={16} /> {answer.untold ? "Send the message again" : "Looks good"}</button>;
}
export function AnswerButtons({ item, entry, answer, actions, children, onSeeNew }: { item: LiveItem; entry?: LiveEntry; answer: Answer; actions: LiveActions; children?: ReactNode; onSeeNew?: () => void }) {
  const { busy, run, look } = answer;
  const tidy = item.putAway !== undefined;
  const sayChange = (label = "Say what to change") => (
    <button disabled={busy} onClick={() => void run(async () => { await actions.draft(item, entry); look(); })}><Icon icon={Pencil} size={14} /> {label}</button>
  );

  if (tidy && !children) {
    const newCount = item.newSinceApproval ?? 0;
    // 1. Settled by an answer in the chat (Drawing 8), unless asked again (mark === "waits").
    if (item.chatAnswer && item.mark !== "waits") {
      return <div className="live-answer live-answer-tidy">
        <div className="live-settled-banner" role="status">
          <strong><Icon icon={MessageSquare} size={16} /> You answered in the chat, {timeOf(item.chatAnswer.at)}</strong>
          <blockquote>“{item.chatAnswer.text}”</blockquote>
          <small>Settled automatically from your chat reply.</small>
        </div>
        <div className="live-answer-row">
          {item.putAway
            ? <button disabled={busy} onClick={() => void answer.bringBack()}><Icon icon={RotateCcw} size={14} /> Bring back</button>
            : <button disabled={busy} onClick={() => void answer.putAway()}><Icon icon={Archive} size={14} /> Put away</button>}
          {sayChange()}
        </div>
        <AnswerTrouble answer={answer} />
      </div>;
    }
    // 2. Approved (Drawing 7: stays done even when new pictures arrive).
    if (item.mark === "approved" && !answer.untold) {
      return <div className="live-answer live-answer-tidy">
        <div className="live-settled-banner live-approved" role="status">
          <strong><Icon icon={Check} size={16} /> {item.putAway ? `Done, you said yes${item.markAt ? ` at ${timeOf(item.markAt)}` : ""}` : `Approved${item.markAt ? ` ${dayTime(item.markAt)}` : ""}`}</strong>
          {newCount > 0 && <small>It stayed done when newer pictures arrived, so it does not wait for you again.</small>}
        </div>
        {newCount > 0 && <div className="live-new-since-yes">
          <span><Icon icon={Images} size={14} /> {countOf(newCount, "new picture")} since your yes</span>
          {onSeeNew && <button className="live-link" onClick={onSeeNew}>See them</button>}
        </div>}
        <div className="live-answer-row">
          {item.putAway
            ? <button disabled={busy} onClick={() => void answer.bringBack()}><Icon icon={RotateCcw} size={14} /> Bring back</button>
            : <button disabled={busy} onClick={() => void answer.putAway()}><Icon icon={Archive} size={14} /> Put away</button>}
          {sayChange()}
        </div>
        <AnswerTrouble answer={answer} />
      </div>;
    }
    // 3. Put away (for any other reason: put_away, card_done, newer_round).
    if (item.putAway) {
      const putAwayNew = item.newSincePutAway ?? 0;
      return <div className="live-answer live-answer-tidy">
        <div className="live-settled-banner" role="status">
          <strong><Icon icon={Archive} size={16} /> {putAwayReasonText(item.putAway.reason, item.putAway.at)}</strong>
          <small>{putAwayNew > 0 ? "It stayed in Done when a newer version arrived, so it does not wait for you again." : "Stored in Done. Nothing is deleted."}</small>
        </div>
        {putAwayNew > 0 && <div className="live-new-since-yes">
          <span><Icon icon={Images} size={14} /> {countOf(putAwayNew, "new version")} since you put it away</span>
          {onSeeNew && <button className="live-link" onClick={onSeeNew}>See them</button>}
        </div>}
        <div className="live-answer-row">
          <button disabled={busy} onClick={() => void answer.bringBack()}><Icon icon={RotateCcw} size={14} /> Bring back</button>
          {sayChange()}
        </div>
        <AnswerTrouble answer={answer} />
      </div>;
    }
    // 4. Waiting item (done, running, or stopped): always show Looks good + Put away.
    if (item.mark === "waits") {
      return <div className="live-answer live-answer-tidy">
        {item.waitReason && <p className="live-wait-reason" role="status">Asked again: {item.waitReason}</p>}
        <div className="live-answer-row">
          <GoodButton item={item} answer={answer} />
          {sayChange()}
        </div>
        {item.state === "stopped" && item.offers.length > 0 && <div className="live-answer-row">
          {item.offers.map(offer => <button className="live-primary" key={offer} disabled={busy} onClick={() => void run(() => actions.send(offer))}>{offer}</button>)}
        </div>}
        <div className="live-put-away-row">
          <button disabled={busy} onClick={() => void answer.putAway()}><Icon icon={Archive} size={14} /> Put away</button>
          <small>Put away clears this quietly. No message is sent and no agent is disturbed.</small>
          {item.kind === "job" && item.state === "running" && <LiveStop project={item.project} disabled={busy} stop={() => void run(() => actions.send(`Please stop: ${item.title}`))} />}
        </div>
        <AnswerTrouble answer={answer} />
      </div>;
    }
    // 5. Unasked finished item (Drawing 4: no "Looks good", only "Put away" + quiet "Write about this").
    if (item.state === "done") {
      return <div className="live-answer live-answer-tidy">
        <div className="live-put-away-row">
          <button disabled={busy} onClick={() => void answer.putAway()}><Icon icon={Archive} size={14} /> Put away</button>
          <small>Moves to Done. Nothing is deleted and no message is sent.</small>
        </div>
        <div className="live-answer-row">{sayChange("Write about this")}</div>
        <AnswerTrouble answer={answer} />
      </div>;
    }
  }

  return <div className="live-answer">
    {children || (item.state === "done" && <GoodButton item={item} answer={answer} />)}
    {item.state === "stopped" && item.offers.map(offer => <button className="live-primary" key={offer} disabled={busy} onClick={() => void run(() => actions.send(offer))}>{offer}</button>)}
    {sayChange()}
    {item.kind === "job" && item.state === "running" && <LiveStop project={item.project} disabled={busy} stop={() => void run(() => actions.send(`Please stop: ${item.title}`))} />}
    <AnswerTrouble answer={answer} /></div>;
}

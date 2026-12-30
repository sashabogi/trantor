import { useState, type ReactNode } from "react";
import { Check, Pencil } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import type { LiveApi } from "./api";
import type { LiveActions } from "./LivePanel";
import { LiveStop } from "./LiveStop";
import { dayTime, makerOf, type LiveEntry, type LiveItem } from "./model";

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
  return { busy, error, run, look, good, untold: half.marked && !half.told, goBack, tellAgain, backUntold: back?.marked ? back.to : null };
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
export function AnswerButtons({ item, entry, answer, actions, children }: { item: LiveItem; entry?: LiveEntry; answer: Answer; actions: LiveActions; children?: ReactNode }) {
  const { busy, run, look } = answer;
  return <div className="live-answer">
    {children || (item.state === "done" && <GoodButton item={item} answer={answer} />)}
    {item.state === "stopped" && item.offers.map(offer => <button className="live-primary" key={offer} disabled={busy} onClick={() => void run(() => actions.send(offer))}>{offer}</button>)}
    <button disabled={busy} onClick={() => void run(async () => { await actions.draft(item, entry); look(); })}><Icon icon={Pencil} size={14} /> Say what to change</button>
    {item.kind === "job" && item.state === "running" && <LiveStop project={item.project} disabled={busy} stop={() => void run(() => actions.send(`Please stop: ${item.title}`))} />}
    <AnswerTrouble answer={answer} /></div>;
}

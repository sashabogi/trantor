import { useEffect, useRef, useState, type ReactNode } from "react";
type AskProps = { question: string; yes: string; no: string; disabled: boolean; act: () => void; children: ReactNode };
/** One click only asks, where the button was. Anything but a clear yes changes nothing. */
export function LiveAsk({ question: words, yes, no, disabled, act, children }: AskProps) {
  const [asking, setAsking] = useState(false);
  const question = useRef<HTMLDivElement>(null), first = useRef<HTMLButtonElement>(null), keep = useRef<HTMLButtonElement>(null);
  const back = useRef(false);
  const close = (focus: boolean) => { back.current = focus; setAsking(false); };
  useEffect(() => {
    if (!asking) { if (back.current) first.current?.focus(); back.current = false; return; }
    keep.current?.focus();
    // The question moves the other buttons, so the second click of a double click could land on any of them. It is no answer.
    const second = (event: MouseEvent) => { if (event.detail < 2) return false; event.preventDefault(); event.stopPropagation(); return true; };
    const outside = (event: MouseEvent) => { if (!second(event) && event.target instanceof Node && !question.current?.contains(event.target)) close(false); };
    // The question takes the Escape, so nothing behind it closes too.
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); } };
    document.addEventListener("mousedown", outside, true); document.addEventListener("click", second, true); document.addEventListener("keydown", escape, true);
    return () => { document.removeEventListener("mousedown", outside, true); document.removeEventListener("click", second, true); document.removeEventListener("keydown", escape, true); };
  }, [asking]);
  if (!asking) return <button ref={first} disabled={disabled} onClick={() => setAsking(true)}>{children}</button>;
  return <div ref={question} className="live-ask" role="group" aria-label={words}><span>{words}</span>
    <button onClick={() => { close(true); act(); }}>{yes}</button>
    <button ref={keep} onClick={() => close(true)}>{no}</button></div>;
}
/** Stopping goes out as the person's own message. */
export function LiveStop({ project, disabled, stop }: { project: string; disabled: boolean; stop: () => void }) {
  return <LiveAsk question={`Ask ${project} to stop this?`} yes="Yes, stop it" no="Keep going" disabled={disabled} act={stop}>Stop it</LiveAsk>;
}

import { useEffect, useRef, useState } from "react";
/** Stopping goes out as the person's own message, so one click only asks. Anything but a clear yes keeps the work going. */
export function LiveStop({ project, disabled, stop }: { project: string; disabled: boolean; stop: () => void }) {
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
  if (!asking) return <button ref={first} disabled={disabled} onClick={() => setAsking(true)}>Stop it</button>;
  return <div ref={question} className="live-ask" role="group" aria-label={`Ask ${project} to stop this?`}><span>Ask {project} to stop this?</span>
    <button onClick={() => { close(true); stop(); }}>Yes, stop it</button>
    <button ref={keep} onClick={() => close(true)}>Keep going</button></div>;
}

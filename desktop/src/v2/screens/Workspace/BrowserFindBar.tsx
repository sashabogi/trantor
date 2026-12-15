import { Icon as UIIcon } from "../../ui/Icon";
// The find bar (artboard F3, #14516): sits under the address bar and pushes the page down. Enter
// steps forward, Shift+Enter back (browser_find); Esc closes (handled by the tab, which also clears
// the find). WebKit reports found or not, never a count.
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { IconButton } from "../../ui/IconButton";

export function BrowserFindBar({ onFind, onClose }: {
  onFind: (text: string, backwards: boolean) => Promise<boolean | null>;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [status, setStatus] = useState<"found" | "none" | "error" | null>(null);
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);

  const change = (value: string): void => {
    request.current++;
    setText(value);
    setStatus(null);
    if (value === "") void onFind("", false);
  };

  const step = async (backwards: boolean): Promise<void> => {
    if (text.trim() === "") return;
    const current = ++request.current;
    const found = await onFind(text, backwards);
    if (current === request.current) setStatus(found === null ? "error" : found ? "found" : "none");
  };
  const key = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "Enter") { e.preventDefault(); void step(e.shiftKey); }
  };

  return (
    <div className="flex h-[34px] shrink-0 items-center gap-1.5 border-b border-[var(--v2-edge)] px-2.5">
      <label className="flex h-6 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-[var(--v2-accent-edge)] bg-[var(--v2-side)] px-2">
        <input autoFocus aria-label="Find in page" placeholder="Find in page" value={text}
          onChange={e => change(e.target.value)} onKeyDown={key}
          className="v2-mono min-w-0 flex-1 border-0 bg-transparent text-v2-small text-[var(--v2-text)] outline-none" />
      </label>
      <span aria-live="polite" className="v2-mono shrink-0 text-v2-small text-[var(--v2-muted)]">
        {status === "found" ? "match found" : status === "none" ? "no match" : status === "error" ? "Find unavailable" : ""}
      </span>
      <IconButton label="Previous match" title="Previous match" size={22} disabled={text.trim() === ""} onClick={() => void step(true)}>
        <UIIcon icon={ChevronUp} size={12} aria-hidden />
      </IconButton>
      <IconButton label="Next match" title="Next match" size={22} disabled={text.trim() === ""} onClick={() => void step(false)}>
        <UIIcon icon={ChevronDown} size={12} aria-hidden />
      </IconButton>
      <IconButton label="Close find" title="Close find (Esc)" size={22} onClick={onClose}><UIIcon icon={X} size={12} aria-hidden /></IconButton>
    </div>
  );
}

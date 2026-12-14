import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import type { DiffFile, DiffHunk, DiffLine } from "./diff";
import { useDiffReview } from "./DiffReview";
import { lineSide, makeAnchor, sideLines, type ReviewAnchor } from "./reviewComments";

type Point = { number: number; side: ReviewAnchor["side"] };
type Selection = { start: Point; end: Point };
type SelectionState = {
  selection: Selection | null; text: string; setText: (text: string) => void;
  select: (point: Point, shift: boolean) => void; cancel: () => void;
  drag: React.RefObject<Point | null>; dragged: React.RefObject<boolean>;
};
const SelectionContext = createContext<SelectionState | null>(null);
export function ReviewHunk({ children }: { children: ReactNode }) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const [text, setText] = useState("");
  const drag = useRef<Point | null>(null), dragged = useRef(false);
  return <SelectionContext.Provider value={{ selection, text, setText, drag, dragged,
    select: (point, shift) => setSelection(previous => ({ start: shift && previous?.start.side === point.side ? previous.start : point, end: point })),
    cancel: () => { setSelection(null); setText(""); drag.current = null; },
  }}>{children}</SelectionContext.Provider>;
}
export function ReviewLine({ file, hunk, line, side, children }: {
  file: DiffFile; hunk: DiffHunk; line: DiffLine | null; side?: ReviewAnchor["side"]; children: ReactNode;
}) {
  const review = useDiffReview();
  const state = useContext(SelectionContext);
  if (!review || !state || !line) return <>{children}</>;
  const which = side ?? lineSide(line);
  const number = which === "old" ? line.oldNo : line.newNo;
  if (number === null) return <>{children}</>;
  const point = { number, side: which };
  const { selection } = state;
  const editing = selection?.end.number === number && selection.end.side === which;
  const selected = selection?.start.side === which && number >= Math.min(selection.start.number, selection.end.number) && number <= Math.max(selection.start.number, selection.end.number);
  const comments = review.comments.filter(c => !c.resolved && !c.outdated && c.path === file.path && c.scope === review.scope && c.anchor.side === which && c.anchor.end === number
    && sideLines(hunk, which).filter(l => l.number >= c.anchor.start && l.number <= c.anchor.end).map(l => l.text).join("\n") === c.anchor.excerpt);
  const save = () => {
    if (!selection || !state.text.trim()) return;
    review.add(file.path, review.scope, makeAnchor(sideLines(hunk, which), selection.start.number, selection.end.number, which), state.text);
    state.cancel();
  };
  return <div className="group min-w-0" data-review-selected={selected || undefined}
    onMouseEnter={e => {
      if (!(e.buttons & 1) || !state.drag.current || state.drag.current.side !== which) return;
      state.dragged.current = true;
      state.select(point, true);
    }}>
    <div className={`flex min-w-0 ${selected ? "ring-1 ring-inset ring-[var(--v2-accent)]" : ""}`} tabIndex={0}
      aria-label={`${file.path}:${number} ${which} line`}
      onKeyDown={e => {
        if (e.key === "c" && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); e.stopPropagation(); state.select(point, e.shiftKey); }
        if (e.key === "Escape") { e.stopPropagation(); state.cancel(); }
      }}>
      <button type="button" aria-label={`Comment on ${file.path}:${number} (${which})`} title="Comment (c); Shift-click or drag for a range"
        className="w-5 shrink-0 self-start text-[var(--v2-accent)] opacity-0 group-hover:opacity-100 focus:opacity-100 group-focus-within:opacity-100"
        onMouseDown={e => { if (e.button === 0) { state.drag.current = point; state.dragged.current = false; if (!e.shiftKey) state.select(point, false); } }}
        onClick={e => { e.stopPropagation(); if (!state.dragged.current) state.select(point, e.shiftKey); state.drag.current = null; state.dragged.current = false; }}>+</button>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
    {comments.map(c => <p key={c.id} className="ml-5 whitespace-pre-wrap border-l-2 border-[var(--v2-accent)] px-2 text-v2-body">{c.text}</p>)}
    {editing && <div className="m-2 min-w-0 rounded border border-[var(--v2-edge)] p-2 text-v2-body" onKeyDown={e => {
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); state.cancel(); }
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) { e.preventDefault(); save(); }
    }}>
      <label>Comment on {file.path}:{Math.min(selection.start.number, number)}-{Math.max(selection.start.number, number)}
        <textarea autoFocus aria-label="Review comment" className="block w-full bg-[var(--v2-panel)] p-2 text-[var(--v2-text)]" value={state.text} onChange={e => state.setText(e.target.value)} />
      </label>
      <button type="button" className="rounded border border-[var(--v2-edge)] px-2 py-1 hover:bg-[var(--v2-raised)] disabled:opacity-40" disabled={!state.text.trim()} onClick={save}>Save comment</button>{" "}
      <button type="button" className="rounded px-2 py-1 hover:bg-[var(--v2-raised)]" onClick={state.cancel}>Cancel</button>
      <span className="ml-2 text-[var(--v2-muted)]">⌘ Enter to save · Escape to cancel</span>
    </div>}
  </div>;
}

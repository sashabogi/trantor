// #19542 — the notes layer: a click on the picture sets a note, a drag draws an arrow. Every place is
// a share of the picture (0 to 1); a film's note also carries the moment as a share of its length.
// Pins are buttons: Tab reaches them, the arrow keys move them, Enter writes, Backspace removes.
import { useRef, useState, type PointerEvent, type ReactNode } from "react";
import type { DraftNote } from "./answer";
import { ANSWER_LIMITS } from "./answer";

export type FilmMoment = { t: number; duration: number } | null;
type NotesProps = {
  notes: DraftNote[];
  onChange(next: DraftNote[]): void;
  /** Read at the moment of a click, so a film's note lands on the frame that is showing. */
  film?: () => FilmMoment;
  readOnly?: boolean;
  children: ReactNode;
};
const clamp01 = (share: number) => Math.max(0, Math.min(1, share));
const spotOf = (event: PointerEvent, box: HTMLElement) => {
  const rect = box.getBoundingClientRect();
  return { x: clamp01((event.clientX - rect.left) / rect.width), y: clamp01((event.clientY - rect.top) / rect.height) };
};/** "M 0.2 0.3 L 0.8 0.7" plus a head, drawn twice the way the design sheet does: dark under, light over. */
function arrowPath(from: { x: number; y: number }, to: { x: number; y: number }): string {
  const angle = Math.atan2(to.y - from.y, to.x - from.x), head = 0.03;
  const wing = (turn: number) => `${to.x + Math.cos(angle + turn) * head} ${to.y + Math.sin(angle + turn) * head}`;
  return `M ${from.x} ${from.y} L ${to.x} ${to.y} M ${wing(2.6)} L ${to.x} ${to.y} L ${wing(-2.6)}`;
}
export function LiveNotes({ notes, onChange, film, readOnly, children }: NotesProps) {
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; from: { x: number; y: number }; moved: boolean } | null>(null);
  const [drawing, setDrawing] = useState<{ x: number; y: number; toX: number; toY: number } | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  // The parent remounts this layer per entry (key), so the open editor follows the picture.
  const put = (note: DraftNote) => {
    if (notes.length >= ANSWER_LIMITS.notes) return; // the column says the count is full
    onChange([...notes, note]); setEditing(notes.length);
  };
  // SAFETY: the pointer handlers sit on the notes layer, which the component itself renders as a div.
  const at = (event: PointerEvent) => spotOf(event, box.current ?? event.currentTarget as HTMLElement);
  const down = (event: PointerEvent<HTMLDivElement>) => {
    // SAFETY: pointer events on this layer carry an Element target inside the document.
    if (readOnly || event.button !== 0 || (event.target as HTMLElement).closest("button, .live-note-edit")) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = { pointer: event.pointerId, from: at(event), moved: false };
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const held = drag.current;
    if (!held || held.pointer !== event.pointerId) return;
    const spot = at(event);
    if (!held.moved && Math.hypot(spot.x - held.from.x, spot.y - held.from.y) * 100 > 2) held.moved = true;
    if (held.moved) setDrawing({ x: held.from.x, y: held.from.y, toX: spot.x, toY: spot.y });
  };
  const up = (event: PointerEvent<HTMLDivElement>) => {
    const held = drag.current;
    drag.current = null;
    setDrawing(null);
    if (!held || readOnly) return;
    const spot = at(event);
    const moment = film?.() ?? null;
    if (held.moved) put({ x: held.from.x, y: held.from.y, toX: spot.x, toY: spot.y, t: moment?.t, words: "" });
    else put({ x: held.from.x, y: held.from.y, t: moment?.t, words: "" });
  };
  const key = (index: number) => (event: React.KeyboardEvent) => {
    const note = notes[index];
    if (!note) return;
    const step = event.shiftKey ? 0.05 : 0.01;
    const moves = [["ArrowLeft", [-step, 0]], ["ArrowRight", [step, 0]], ["ArrowUp", [0, -step]], ["ArrowDown", [0, step]]] as const;
    const moveBy = moves.find(([name]) => name === event.key)?.[1];
    if (moveBy) {
      event.preventDefault();
      const [dx, dy] = moveBy;
      onChange(notes.map((held, i) => {
        if (i !== index) return held;
        const moved: DraftNote = { ...held, x: clamp01(held.x + dx), y: clamp01(held.y + dy) };
        if (held.toX !== undefined && held.toY !== undefined) { moved.toX = clamp01(held.toX + dx); moved.toY = clamp01(held.toY + dy); }
        return moved;
      }));
    } else if (event.key === "Enter") { event.preventDefault(); setEditing(index); }
    else if (event.key === "Backspace" || event.key === "Delete") { event.preventDefault(); onChange(notes.filter((_, i) => i !== index)); setEditing(null); }
  };
  return <div className="live-notes" data-readonly={readOnly || undefined} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { drag.current = null; setDrawing(null); }}>
    <div ref={box} className="live-notes-box">
      {children}
      <svg className="live-notes-svg" viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
        {notes.map((note, index) => note.toX !== undefined && note.toY !== undefined
          ? <g key={index}><path vectorEffect="non-scaling-stroke" d={arrowPath({ x: note.x, y: note.y }, { x: note.toX, y: note.toY })} className="live-notes-arrow-under" /><path vectorEffect="non-scaling-stroke" d={arrowPath({ x: note.x, y: note.y }, { x: note.toX, y: note.toY })} className="live-notes-arrow-over" /></g> : null)}
        {drawing && <g><path vectorEffect="non-scaling-stroke" d={arrowPath({ x: drawing.x, y: drawing.y }, { x: drawing.toX, y: drawing.toY })} className="live-notes-arrow-under" /><path vectorEffect="non-scaling-stroke" d={arrowPath({ x: drawing.x, y: drawing.y }, { x: drawing.toX, y: drawing.toY })} className="live-notes-arrow-over" data-drawing /></g>}
      </svg>
      {notes.map((note, index) => <button key={index} className="live-note-pin" style={{ left: `${note.x * 100}%`, top: `${note.y * 100}%` }}
        aria-label={note.words ? `Note ${index + 1}: ${note.words}` : `Note ${index + 1}, empty`} onKeyDown={key(index)} onClick={event => { event.stopPropagation(); setEditing(editing === index ? null : index); }}>
        {index + 1}
      </button>)}
      {editing !== null && notes[editing] && !readOnly && <NoteEditor key={editing} index={editing} initial={notes[editing]!.words} left={`${Math.min(notes[editing]!.x * 100, 62)}%`} top={`${Math.min(notes[editing]!.y * 100 + 6, 78)}%`}
        onDone={words => commit(words)} onRemove={() => { onChange(notes.filter((_, i) => i !== editing)); setEditing(null); }} />}
    </div>
  </div>;
  function commit(words: string) {
    if (editing === null) return;
    onChange(notes.map((held, i) => i === editing ? { ...held, words } : held));
    setEditing(null);
  }
}
function NoteEditor({ index, initial, left, top, onDone, onRemove }: { index: number; initial: string; left: string; top: string; onDone: (words: string) => void; onRemove: () => void }) {
  const [words, setWords] = useState(initial);
  return <div className="live-note-edit" style={{ left, top }}>
    <textarea autoFocus rows={2} maxLength={ANSWER_LIMITS.note} value={words} aria-label={`Words for note ${index + 1}`} onChange={event => setWords(event.target.value)}
      onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); onDone(words); } if (event.key === "Escape") onDone(words); }} />
    <div className="live-note-edit-row">
      <button className="live-quiet" onClick={onRemove}>Remove</button>
      <button className="live-primary" onClick={() => onDone(words)}>Done</button>
    </div>
  </div>;
}

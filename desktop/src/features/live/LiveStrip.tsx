// #19542 — the strip: every file of the shown version as a small picture, newest first, numbered.
// Only the pictures that fit are drawn; the arrows step through them and name how many wait hidden
// on each side, with no count when nothing is hidden.
import { useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Play, X } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import type { LiveApi } from "./api";
import type { LiveEntry } from "./model";
import { LiveThumb } from "./LiveThumb";

export type StripSign = "chosen" | "refused" | null;
type StripProps = { api: LiveApi; project: string; item: string; entries: LiveEntry[]; index: number; onPick: (index: number) => void; onStep: (by: number) => void; sign: (index: number) => StripSign };
const GAP = 6;
export function LiveStrip({ api, project, item, entries, index, onPick, onStep, sign }: StripProps) {
  const count = entries.length;
  const row = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLDivElement>(null);
  const edge = useRef<HTMLButtonElement>(null);
  const [fit, setFit] = useState(0);
  // With more pictures than room, a window slides so the open one stays visible, near the middle.
  const shown = fit >= count ? count : Math.max(1, Math.min(fit, count));
  const start = fit >= count ? 0 : Math.min(Math.max(index - Math.floor(shown / 2), 0), Math.max(0, count - shown));
  useLayoutEffect(() => {
    const node = row.current;
    if (!node) return;
    const measure = () => {
      const room = node.clientWidth;
      // No layout yet (first paint, tests): everything fits, nothing is hidden.
      if (!room) { setFit(count); return; }
      const thumbW = thumb.current?.getBoundingClientRect().width ?? 72;
      const edgeW = edge.current?.getBoundingClientRect().width ?? 40;
      setFit(Math.max(1, Math.floor((room - 2 * edgeW - GAP + GAP) / (thumbW + GAP))));
    };
    measure();
    // happy-dom has no ResizeObserver; the no-layout fallback above already covered measurement.
    if (!("ResizeObserver" in globalThis)) return;
    const seen = new ResizeObserver(measure);
    seen.observe(node);
    return () => seen.disconnect();
    // The thumb width comes from the container breakpoint, so a second pass corrects the fallback.
  }, [count, start, shown]);
  if (!count) return null;
  const number = Math.min(index + 1, count);
  const hiddenBefore = start;
  const hiddenAfter = count - start - shown;
  const edgeButton = (by: -1 | 1) => {
    const at = index + by;
    const off = at < 0 || at >= count;
    const hidden = by < 0 ? hiddenBefore : hiddenAfter;
    return <button ref={edge} className="live-strip-edge" data-off={off || undefined} aria-label={by < 0 ? "Previous picture" : "Next picture"} disabled={off} onClick={() => onStep(by)}>
      <Icon icon={by < 0 ? ChevronLeft : ChevronRight} size={16} />
      {hidden > 0 && <span>+{hidden}</span>}
    </button>;
  };
  return <div className="live-strip">
    <div className="live-strip-count">
      <strong>{number} of {count}</strong>
      {index === 0 && count > 1 && <span className="live-strip-newest">Newest</span>}
      <span className="live-grow" />
      <span className="live-strip-hint">Newest first{count > 1 ? ". Arrow keys work too" : ""}</span>
    </div>
    <div ref={row} className="live-strip-row" role="group" aria-label="Pictures of this version">
      {edgeButton(-1)}
      {entries.slice(start, start + shown).map((entry, at) => {
        const i = start + at;
        const mark = sign(i);
        return <div key={entry.id} ref={at === 0 ? thumb : undefined} className="live-strip-thumb" data-current={i === index || undefined} data-chosen={mark === "chosen" || undefined}>
          <button aria-label={`Picture ${i + 1}: ${entry.title}`} aria-pressed={i === index} onClick={() => onPick(i)}>
            <LiveThumb api={api} project={project} id={item} entry={entry} eager />
          </button>
          <i>{i + 1}</i>
          {entry.type === "film" && <u className="live-strip-film"><Icon icon={Play} size={12} /></u>}
          {mark && <u className={mark === "chosen" ? "live-strip-chosen" : "live-strip-refused"}><Icon icon={mark === "chosen" ? Check : X} size={12} /></u>}
        </div>;
      })}
      {edgeButton(1)}
    </div>
  </div>;
}

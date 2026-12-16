import { useRef, type PointerEvent } from "react";
import type { PaneSession } from "./TerminalPane";

export type PaneScroll = {
  offset_from_bottom: number;
  max_offset_from_bottom: number;
  viewport_rows: number;
};
export type TermScroll = (sub: number, offset?: number) => Promise<PaneScroll>;

// A parked renderer belongs to the same reader. A fresh renderer must discard
// any offset herdr inherited from a previous app run (#16619).
const revealed = new WeakSet<PaneSession>();

export function trackScrollback(
  session: PaneSession,
  scroll: TermScroll | undefined,
  publish: (position: PaneScroll | null) => void,
) {
  let sub: number | undefined;
  let visible = false;
  let busy = false;
  let pending: { offset?: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last: PaneScroll | undefined;
  const term = session.viewport;
  const active = () => visible && term?.buffer.active.type === "alternate";
  function update(position: PaneScroll) {
    if (position.offset_from_bottom !== last?.offset_from_bottom ||
        position.max_offset_from_bottom !== last.max_offset_from_bottom ||
        position.viewport_rows !== last.viewport_rows) {
      last = position;
      publish(position);
    }
  }

  function local() {
    const buffer = term?.buffer.active;
    if (!visible || buffer?.type !== "normal") return;
    update({
      offset_from_bottom: buffer.baseY - buffer.viewportY,
      max_offset_from_bottom: buffer.baseY,
      viewport_rows: session.rows,
    });
  }

  // Serialize seeks so a slow earlier drag sample cannot overwrite the release.
  async function seek(offset?: number) {
    if (!scroll || sub === undefined || !active()) return;
    if (busy) {
      if (offset !== undefined || !pending) pending = { offset };
      return;
    }
    busy = true;
    try {
      const position = await scroll(sub, offset);
      if (sub === undefined || !active()) return;
      revealed.add(session);
      update(position);
    } catch {
      // Older herdr versions may lack pane.scroll. Keep the PTY usable.
    } finally {
      busy = false;
      if (pending !== undefined) {
        const next = pending;
        pending = undefined;
        void seek(next.offset);
      }
    }
  }

  // A wheel, resize or new output repaints the attached screen. Limit reads
  // during a burst and do no polling when the pane is idle or hidden.
  const rendered = term?.onRender(local);
  const parsed = term?.onWriteParsed(() => {
    if (!active()) return;
    if (!scroll) {
      if (last) {
        last = undefined;
        publish(null);
      }
      return;
    }
    if (sub === undefined || timer !== undefined) return;
    if (!revealed.has(session) && !busy) {
      void seek(0);
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      void seek(revealed.has(session) ? undefined : 0);
    }, 100);
  });

  return {
    attach(id: number) {
      sub = id;
      if (active()) void seek(revealed.has(session) ? undefined : 0);
    },
    show(shown: boolean) {
      if (shown === visible) return;
      visible = shown;
      if (shown) {
        local();
        void seek(revealed.has(session) ? undefined : 0);
      }
    },
    seek,
    dispose() {
      sub = undefined;
      clearTimeout(timer);
      rendered?.dispose();
      parsed?.dispose();
      publish(null);
    },
  };
}

export function TerminalScrollbar({ position, controls, seek }: {
  position: PaneScroll; controls: string; seek: (offset: number) => void;
}) {
  const { max_offset_from_bottom: max, offset_from_bottom: offset, viewport_rows: rows } = position;
  const fraction = max ? 1 - offset / max : 0;
  const thumb = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; grab: number } | null>(null);
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer !== event.pointerId || !thumb.current) return;
    const track = event.currentTarget.getBoundingClientRect();
    const travel = track.height - thumb.current.getBoundingClientRect().height;
    if (travel <= 0) return;
    const top = event.clientY - track.top - drag.current.grab;
    seek(Math.round(max * (1 - Math.min(1, Math.max(0, top / travel)))));
  };

  return <div role="scrollbar" aria-label="Terminal scrollback" aria-controls={controls}
    aria-orientation="vertical" aria-valuemin={0} aria-valuemax={max} aria-valuenow={max - offset}
    tabIndex={max ? 0 : -1}
    className="group absolute inset-y-1 right-0 w-3 touch-none select-none rounded-full bg-white/5"
    onPointerDown={event => {
      if (event.button !== 0 || !max || !thumb.current) return;
      event.preventDefault();
      const rect = thumb.current.getBoundingClientRect();
      const grabbed = event.target === thumb.current;
      const grab = grabbed ? event.clientY - rect.top : rect.height / 2;
      drag.current = { pointer: event.pointerId, grab };
      event.currentTarget.setPointerCapture(event.pointerId);
      if (!grabbed) move(event);
    }}
    onPointerMove={move}
    onPointerUp={() => { drag.current = null; }}
    onLostPointerCapture={() => { drag.current = null; }}
    onKeyDown={event => {
      const next = new Map([
        ["Home", max], ["End", 0], ["ArrowUp", offset + 1], ["ArrowDown", offset - 1],
        ["PageUp", offset + rows], ["PageDown", offset - rows],
      ]).get(event.key);
      if (next === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      seek(Math.min(max, Math.max(0, next)));
    }}>
    <div ref={thumb} className="absolute inset-x-0.5 min-h-6 rounded-full bg-[var(--v2-muted)] opacity-65 group-hover:opacity-100"
      style={{ height: `${100 * rows / (rows + max)}%`, top: `${100 * fraction}%`, transform: `translateY(-${100 * fraction}%)` }} />
  </div>;
}

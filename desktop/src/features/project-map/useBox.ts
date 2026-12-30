import { useLayoutEffect, useState, type RefObject } from "react";
export type Box = { w: number; h: number };
const UNMEASURED: Box = { w: 960, h: 600 };
/** The room an element has; a fixed one where nothing is laid out (tests). */
export function useBox(ref: RefObject<HTMLElement | null>): Box {
  const [box, setBox] = useState(UNMEASURED);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => { const w = el.clientWidth, h = el.clientHeight; if (w && h) setBox(b => b.w === w && b.h === h ? b : { w, h }); };
    read();
    if (!globalThis.ResizeObserver) return;
    const seen = new ResizeObserver(read);
    seen.observe(el);
    return () => seen.disconnect();
  }, [ref]);
  return box;
}

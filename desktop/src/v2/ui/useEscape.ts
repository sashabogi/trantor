import { useEffect, useRef } from "react";

type EscapeLayer = { priority: number; dismiss: () => void };
const layers: EscapeLayer[] = [];
function dismissTop(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
  const top = layers.reduce<EscapeLayer | undefined>((best, layer) => !best || layer.priority >= best.priority ? layer : best, undefined);
  if (!top) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  top.dismiss();
}

/** Inline confirmations outrank their containing dialog; menus outrank both. */
export function useEscape(onEscape: () => void, active = true, priority = 20) {
  const callback = useRef(onEscape);
  callback.current = onEscape;
  useEffect(() => {
    if (!active) return;
    const layer = { priority, dismiss: () => callback.current() };
    layers.push(layer);
    if (layers.length === 1) window.addEventListener("keydown", dismissTop, true);
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      if (!layers.length) window.removeEventListener("keydown", dismissTop, true);
    };
  }, [active, priority]);
}

import { cloneElement, useEffect, useId, useRef, useState, type ReactElement, type HTMLAttributes } from "react";
import { createPortal } from "react-dom";
import "./appearance.css";

export type TooltipProps = {
  content: string;
  shortcut?: string;
  children: ReactElement<HTMLAttributes<HTMLElement>>;
};

/** Clone the target so a tooltip never inserts a layout or tab-stop wrapper. */
export function Tooltip({ content, shortcut, children }: TooltipProps) {
  const id = useId();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const clear = () => { clearTimeout(timer.current); };
  const hide = () => { clear(); setAnchor(null); };
  useEffect(() => clear, []);
  useEffect(() => {
    if (!anchor) return;
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); setAnchor(null); } };
    document.addEventListener("keydown", escape, true);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => { document.removeEventListener("keydown", escape, true); window.removeEventListener("scroll", hide, true); window.removeEventListener("resize", hide); };
  }, [anchor]);
  const rect = anchor?.getBoundingClientRect();
  const props = children.props;
  return <>
    {cloneElement(children, {
      "aria-describedby": [props["aria-describedby"], anchor && content ? id : undefined].filter(Boolean).join(" ") || undefined,
      onPointerEnter: event => { props.onPointerEnter?.(event); if (!content) return; clear(); const target = event.currentTarget; timer.current = setTimeout(() => setAnchor(target), 400); },
      onPointerLeave: event => { props.onPointerLeave?.(event); hide(); },
      onPointerDown: event => { props.onPointerDown?.(event); hide(); },
      onFocus: event => { props.onFocus?.(event); if (!content) return; clear(); setAnchor(event.currentTarget); },
      onBlur: event => { props.onBlur?.(event); hide(); },
    })}
    {rect && content && createPortal(<span id={id} role="tooltip" className="v2-tooltip" style={{
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 288)),
      top: rect.bottom + 48 > window.innerHeight ? undefined : rect.bottom + 4,
      bottom: rect.bottom + 48 > window.innerHeight ? Math.max(8, window.innerHeight - rect.top + 4) : undefined,
    }}>{content}{shortcut && <kbd className="ml-2">{shortcut}</kbd>}</span>, document.body)}
  </>;
}

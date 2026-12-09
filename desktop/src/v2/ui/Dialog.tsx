import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button } from "./Button";
import { useEscape } from "./useEscape";

const DialogDepth = createContext(0);
const inertElements = new Map<HTMLElement, { count: number; previous: boolean }>();
const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';
function focusable(panel: HTMLElement) {
  return [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(element => !element.closest('[hidden], [inert], [aria-hidden="true"]') && element.getAttribute("type") !== "hidden");
}
function makeBackgroundInert(element: HTMLElement) {
  const changed: HTMLElement[] = [];
  let current: HTMLElement | null = element;
  while (current?.parentElement) {
    for (const sibling of current.parentElement.children) {
      if (!(sibling instanceof HTMLElement) || sibling === current) continue;
      const record = inertElements.get(sibling) ?? { count: 0, previous: sibling.inert };
      record.count++;
      inertElements.set(sibling, record);
      sibling.inert = true;
      changed.push(sibling);
    }
    current = current.parentElement;
    if (current === document.body) break;
  }
  return () => changed.forEach(sibling => {
    const record = inertElements.get(sibling);
    if (!record || --record.count) return;
    sibling.inert = record.previous;
    inertElements.delete(sibling);
  });
}

export type DialogProps = {
  [attribute: `data-${string}`]: string | boolean | undefined;
  open?: boolean; onClose: () => void; title: string; description?: ReactNode; children: ReactNode;
  footer?: ReactNode; renderFooter?: (requestClose: () => void) => ReactNode; size?: "small" | "regular" | "wide"; sheet?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>; destructive?: boolean; dirty?: boolean;
  className?: string; "data-testid"?: string;
};

export function Dialog({ open = true, ...props }: DialogProps) {
  return open ? <DialogSurface {...props} /> : null;
}
function DialogSurface({ onClose, title, description, children, footer, renderFooter, size = "regular", sheet = false,
  initialFocusRef, destructive = false, dirty = false, className = "", "data-testid": testId, ...dataAttributes }: Omit<DialogProps, "open">) {
  const depth = useContext(DialogDepth);
  const panel = useRef<HTMLDivElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const restoreTarget = useRef<HTMLElement | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const titleId = useId();
  const descriptionId = useId();
  const requestClose = () => { if (dirty) setConfirmDiscard(true); else onClose(); };
  useEscape(requestClose, true, 10 + depth);
  useLayoutEffect(() => {
    if (!panel.current || !backdrop.current) return;
    const dialog = panel.current;
    restoreTarget.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const restoreBackground = makeBackgroundInert(backdrop.current);
    const fields = focusable(dialog);
    const cancel = fields.find(element => element.hasAttribute("data-dialog-cancel") || element.textContent?.trim() === "Cancel");
    const firstField = fields.find(element => element.matches("input, textarea, select"));
    (destructive ? cancel ?? dialog : initialFocusRef?.current ?? firstField ?? fields[0] ?? dialog).focus();
    const contain = (event: FocusEvent) => {
      if (event.target instanceof Node && !dialog.contains(event.target) && !dialog.closest("[inert]")) (focusable(dialog)[0] ?? dialog).focus();
    };
    document.addEventListener("focusin", contain);
    return () => { document.removeEventListener("focusin", contain); restoreBackground(); };
  }, [destructive, initialFocusRef]);
  // Restore after DOM removal so a closing child cannot refocus its removed parent.
  useEffect(() => {
    const before = restoreTarget.current;
    return () => { if (before?.isConnected) before.focus(); };
  }, []);
  const actions = renderFooter ? renderFooter(requestClose) : footer;
  return <DialogDepth.Provider value={depth + 1}>
    <div ref={backdrop} className={`fixed inset-0 z-50 flex bg-[var(--v2-scrim)] p-4 ${sheet ? "justify-end" : "items-center justify-center"}`}>
      <div {...dataAttributes} ref={panel} role={destructive ? "alertdialog" : "dialog"} aria-modal="true" aria-label={title} aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined} data-testid={testId} tabIndex={-1}
        className={`flex max-h-full min-w-0 flex-col rounded-xl border border-[var(--v2-control-edge)] bg-[var(--v2-surface-overlay)] text-[var(--v2-text)] shadow-[var(--v2-shadow-sheet)] ${className}`}
        style={{ width: { small: 400, regular: 560, wide: 720 }[size], maxWidth: "calc(100vw - 32px)" }}
        onSubmit={() => queueMicrotask(() => panel.current?.querySelector<HTMLElement>('[aria-invalid="true"], :invalid')?.focus())}
        onKeyDown={event => {
          if (event.defaultPrevented) return;
          if (destructive && event.key === "Enter" && !(event.target instanceof HTMLElement && event.target.closest("button"))) event.preventDefault();
          if (event.key !== "Tab" || panel.current?.closest("[inert]")) return;
          const elements = panel.current ? focusable(panel.current) : [];
          const first = elements[0];
          const last = elements[elements.length - 1];
          if (!first) { event.preventDefault(); panel.current?.focus(); }
          else if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { event.preventDefault(); last?.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }}>
        <header className="shrink-0 p-4"><h2 id={titleId} className="m-0 text-v2-title font-semibold">{title}</h2>
          {description && <div id={descriptionId} className="mt-2 text-v2-base text-[var(--v2-muted)]">{description}</div>}</header>
        <div className="relative min-h-0 flex-1 overflow-auto px-4 pb-4">{children}</div>
        {actions && <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-[var(--v2-control-edge)] p-4">{actions}</footer>}
        {confirmDiscard && <Dialog title="Discard unsaved changes?" description="Your changes will be lost." destructive size="small" onClose={() => setConfirmDiscard(false)}
          footer={<><Button data-dialog-cancel onClick={() => setConfirmDiscard(false)}>Keep editing</Button><Button variant="danger-confirm" onClick={onClose}>Discard changes</Button></>}>
          <p className="m-0 text-v2-base">Keep editing to return to your draft.</p>
        </Dialog>}
      </div>
    </div>
  </DialogDepth.Provider>;
}

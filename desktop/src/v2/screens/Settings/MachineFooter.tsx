import type { ReactNode } from "react";
import { createPortal } from "react-dom";

export function MachineFooter({ target, children }: { target?: HTMLElement | null; children: ReactNode }) {
  return target ? createPortal(children, target) : <div className="flex flex-wrap items-center justify-end gap-2">{children}</div>;
}

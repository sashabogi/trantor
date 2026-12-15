import { Icon as UIIcon } from "./Icon";
import type { ReactNode } from "react";
import { Inbox } from "lucide-react";
import { SeatAstronaut } from "./SeatAstronaut";
import { Button } from "./Button";

export type StateAction = { label: string; onClick: () => void };
export function EmptyState({ title, description, icon, action, inline = false }: {
  title: string; description?: string; icon?: ReactNode; action?: StateAction; inline?: boolean;
}) {
  return <div className={`flex flex-col items-center gap-2 text-center ${inline ? "p-4" : "p-6"}`}>
    <span aria-hidden data-motion="off" className="text-[var(--v2-muted)]">{icon ?? (inline ? <UIIcon icon={Inbox} size={20} /> : <SeatAstronaut vendor="" name="" state="idle" size={64} variant="full" />)}</span>
    <p className="m-0 text-v2-base font-medium text-[var(--v2-text)]">{title}</p>
    {description && <p className="m-0 text-v2-base text-[var(--v2-muted)]">{description}</p>}
    {action && <Button variant="primary" onClick={action.onClick}>{action.label}</Button>}
  </div>;
}

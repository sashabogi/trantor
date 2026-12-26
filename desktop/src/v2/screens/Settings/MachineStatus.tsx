import { Check, Circle, LoaderCircle, X } from "lucide-react";
import { Icon } from "../../ui/Icon";

export function MachineStatus({ state }: { state: string }) {
  const icon = state === "ok" ? Check : state === "running" ? LoaderCircle : state === "failed" ? X : Circle;
  const color = state === "ok" ? "text-[var(--v2-ok)] bg-[var(--v2-ok-soft)]" : state === "running" ? "text-[var(--v2-working)] bg-[var(--v2-working-soft)]" : state === "failed" ? "text-[var(--v2-bad)] bg-[var(--v2-bad-soft)]" : "text-[var(--v2-muted)]";
  return <span aria-hidden className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${color}`}><Icon icon={icon} className={`h-4 w-4 ${state === "running" ? "motion-safe:animate-spin" : ""}`} /></span>;
}

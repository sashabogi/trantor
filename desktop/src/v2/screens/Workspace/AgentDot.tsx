import { CircleCheck, LoaderCircle } from "lucide-react";
import { Icon } from "../../ui/Icon";

export function AgentDot({ running }: { running: boolean }) {
  return <span role="img" aria-label={running ? "Running" : "Finished"} data-running={running || undefined}
    className={running ? "v2-agent-pulse text-[var(--v2-ok)]" : "text-[var(--v2-muted)]"}>
    <Icon icon={running ? LoaderCircle : CircleCheck} size={12} />
  </span>;
}

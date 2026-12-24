// One agent an orchestrator runs outside Trantor (#18107): a row under Branches and seats that
// says so at a glance — the agent's name, an "outside Trantor" tag, its folder and running time.
// No branch, commits or usage are recorded for it; the tooltip says that.
import { ListRow } from "../ListRow";
import { ago } from "../../../shared/time";
import type { DirectAgent } from "./useDirectAgents";

const label = (agent: string) => agent.charAt(0).toUpperCase() + agent.slice(1);

export function DirectAgentRow({ agent }: { agent: DirectAgent }) {
  const folder = agent.folder || "folder unread";
  const name = label(agent.agent);
  return (
    <ListRow
      name={<span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate">{name}</span>
        <span data-outside-tag className="shrink-0 rounded-sm border border-[var(--v2-edge)] px-1 text-v2-micro text-[var(--v2-muted)]">
          outside Trantor
        </span>
      </span>}
      meta={<span className="v2-mono" title={folder}>{folder}</span>}
      trailing={<span data-running-for className="v2-mono shrink-0 text-v2-small text-[var(--v2-muted)]">
        {agent.started_ms == null ? "just started" : ago(agent.started_ms)}
      </span>}
      shell={{ "data-direct-agent": agent.agent,
        title: `${name} runs outside a Trantor seat in ${folder} — no branch, commits or usage are recorded for it` }} />
  );
}

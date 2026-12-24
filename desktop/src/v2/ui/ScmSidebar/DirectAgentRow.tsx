// One agent an orchestrator runs outside Trantor (#18107): a row under Branches and seats with
// the agent, its folder and how long it has run.
import { ListRow } from "../ListRow";
import { ago } from "../../../shared/time";
import type { DirectAgent } from "./useDirectAgents";

export function DirectAgentRow({ agent }: { agent: DirectAgent }) {
  const folder = agent.folder || "folder unread";
  return (
    <ListRow
      name={<span className="truncate">{agent.agent}</span>}
      meta={<span className="v2-mono" title={folder}>{folder}</span>}
      trailing={<span data-running-for className="v2-mono shrink-0 text-v2-small text-[var(--v2-muted)]">
        {agent.started_ms == null ? "just started" : ago(agent.started_ms)}
      </span>}
      shell={{ "data-direct-agent": agent.agent, title: `${agent.agent} runs outside a Trantor seat in ${folder}` }} />
  );
}

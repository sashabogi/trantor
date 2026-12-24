// One agent an orchestrator runs outside Trantor (#18107): a row under Branches and seats with
// the agent, its folder and how long it has run. The dot carries the project's directAgents
// policy — block red, warn amber, allow green — so a slipped-through agent says so at a glance.
import { ListRow } from "../ListRow";
import { ago } from "../../../shared/time";
import type { DirectAgent, DirectAgentsLevel } from "./useDirectAgents";

const TONE = {
  block: "var(--v2-bad)",
  warn: "var(--v2-warn)",
  allow: "var(--v2-ok)",
} satisfies Record<DirectAgentsLevel, string>;

const POLICY_WORD = {
  block: "blocked by your direct agents setting",
  warn: "warned about by your direct agents setting",
  allow: "allowed by your direct agents setting",
} satisfies Record<DirectAgentsLevel, string>;

export function DirectAgentRow({ agent, policy }: { agent: DirectAgent; policy: DirectAgentsLevel }) {
  const folder = agent.folder || "folder unread";
  return (
    <ListRow
      name={<span className="flex min-w-0 items-center gap-1.5">
        <span data-policy-dot role="img" aria-label={POLICY_WORD[policy]}
          className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ background: TONE[policy] }} />
        <span className="truncate">{agent.agent}</span>
      </span>}
      meta={<span className="v2-mono" title={folder}>{folder}</span>}
      trailing={<span data-running-for className="v2-mono shrink-0 text-v2-small text-[var(--v2-muted)]">
        {agent.started_ms == null ? "just started" : ago(agent.started_ms)}
      </span>}
      shell={{ "data-direct-agent": agent.agent, title: `${agent.agent} runs outside a Trantor seat in ${folder} · ${POLICY_WORD[policy]}` }} />
  );
}

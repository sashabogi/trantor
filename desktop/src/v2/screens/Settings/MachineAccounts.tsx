// The agents on one machine and their sign-ins (#18436).
import { machineLogins, useMachineLogins } from "../../../features/machines/loginStore";
import { useState } from "react";
import { BrandMark } from "../../../features/fleet/BrandMark";
import { agoText, managed, type MachineShow } from "../../../features/machines/pageModel";
import { AGENT_NAMES, type Agent, type AgentId } from "../../../features/machines/onboardingTypes";
import { Button } from "../../ui/Button";
import { Chip } from "../../ui/Chip";
import { Section } from "../../ui/Section";
import { MachineLogin } from "./MachineLogin";

type Said = { chip: string; ok?: boolean; sub: string; signIn: boolean };
function words(agent: Agent, checked: string, joined: boolean): Said {
  const name = AGENT_NAMES[agent.id];
  if (!joined) {
    const chip = agent.installed === false ? "Not installed" : agent.signedIn === true ? "Signed in" : agent.signedIn === false ? "Not signed in" : "Not confirmed";
    return { chip, ok: agent.signedIn === true && agent.installed !== false, sub: `Checked ${checked}.`, signIn: false };
  }
  if (agent.installed === false) return { chip: "Not installed", sub: `Finish setup to use ${name} on this machine.`, signIn: false };
  if (agent.signedIn === true) return { chip: "Signed in", ok: true, sub: `Checked ${checked}.`, signIn: false };
  if (agent.signedIn === false) return { chip: "Not signed in", sub: `Sign in when you want to use ${name} on this machine.`, signIn: true };
  return { chip: "Not confirmed", sub: `Checked ${checked}. The sign-in could not be read.`, signIn: true };
}

export function MachineAccounts({ show, checking, onCheck }: { show: MachineShow; checking: boolean; onCheck: () => void }) {
  const logins = useMachineLogins();
  const [login, setLogin] = useState<AgentId>();
  const checked = agoText(show.checkedAt) || "just now";
  return <Section title="Agents" flush actions={<Button busy={checking} busyLabel="Checking…" onClick={onCheck}>Check again</Button>}>
    <ul aria-label="Agents on this machine" className="m-0 list-none p-0">
      {show.agents.map(agent => {
        const current = logins.find(row => row.machine === show.label && row.agent === agent.id);
        const said = words(current?.state === "signed-in" ? { ...agent, signedIn: true } : agent, checked, managed(show));
        if (current?.state === "waiting") { said.chip = "Waiting"; said.sub = `Waiting for ${AGENT_NAMES[agent.id]} to confirm`; said.signIn = false; }
        if (current?.state === "failed") { said.sub = current.error || "Sign-in failed."; said.signIn = true; }
        return <li key={agent.id} data-agent={agent.id} className="flex items-center gap-3 border-b border-[var(--v2-edge)] px-[14px] py-2 last:border-0">
          <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel-2)]"><BrandMark icon={agent.id} size={16} /></span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2"><strong className="text-v2-base">{AGENT_NAMES[agent.id]}</strong><Chip tone={said.ok ? "ok" : "neutral"}>{said.chip}</Chip></div>
            <div className="text-v2-body text-[var(--v2-muted)]">{said.sub}</div>
          </div>
          {current?.state === "waiting" && <><Button onClick={() => setLogin(agent.id)}>Open sign-in</Button><Button onClick={() => void machineLogins.cancel(show.label, agent.id)}>Cancel</Button></>}
          {said.signIn && <Button aria-label={`Sign in to ${AGENT_NAMES[agent.id]}`} data-sign-in={agent.id} onClick={() => setLogin(agent.id)}>{current?.state === "failed" ? "Try again" : "Sign in"}</Button>}
        </li>;
      })}
    </ul>
    {login && <MachineLogin machine={show.label} name={show.name} agent={login} onClose={() => { setLogin(undefined); onCheck(); }} />}
  </Section>;
}

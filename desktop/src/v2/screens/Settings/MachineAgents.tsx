import { useState } from "react";
import { AGENT_NAMES, type AgentId, type Flow } from "../../../features/machines/onboardingTypes";
import type { OnboardingStore } from "../../../features/machines/onboardingStore";
import { Button } from "../../ui/Button";
import { Select } from "../../ui/Select";
import { MachineLogin } from "./MachineLogin";

export function MachineAgents({ flow, store }: { flow: Flow; store: OnboardingStore }) {
  const [login, setLogin] = useState<AgentId>();
  const [project, setProject] = useState(flow.projects[0] ?? "");
  const available = flow.agents.filter(row => row.installed === true && row.signedIn !== false);
  const [chosen, setChosen] = useState<AgentId>();
  const agent = available.find(row => row.id === chosen)?.id ?? available[0]?.id;
  return <div className="flex flex-col gap-3">
    <h3 tabIndex={-1} className="m-0 text-v2-title">4. Agents</h3>
    {(["claude", "codex", "kimi"] as const).map(id => {
      const status = flow.agents.find(row => row.id === id);
      return <div key={id} className="flex items-center gap-2 rounded-lg border border-[var(--v2-edge)] p-2">
        <strong className="flex-1">{AGENT_NAMES[id]}</strong><span className="text-v2-body">{status?.installed === false ? "Not installed" : status?.signedIn === true ? "Signed in" : status?.signedIn === false ? "Not signed in" : "Sign-in not confirmed"}</span>
        <Button disabledReason={flow.busy ? "Wait for the current task" : !flow.label ? "Wait for setup" : null} onClick={() => setLogin(id)}>Sign in</Button>
      </div>;
    })}
    <Button variant="quiet" busy={flow.busy && flow.phase === "agents"} disabledReason={flow.busy ? "Wait for the current task" : null} onClick={() => void store.check(flow.device)}>Check sign-ins</Button>
    <Select aria-label="Project for the test" value={project} onChange={event => setProject(event.target.value)}>{flow.projects.map(name => <option key={name} value={name}>{name}</option>)}</Select>
    <Select aria-label="Agent for the test" value={agent ?? ""} onChange={event => { const value = event.target.value; if (value === "claude" || value === "codex" || value === "kimi") setChosen(value); }}>
      {!available.length && <option value="">Sign in to an agent first</option>}{available.map(row => <option key={row.id} value={row.id}>{AGENT_NAMES[row.id]}</option>)}
    </Select>
    <p className="m-0 text-v2-body text-[var(--v2-muted)]">The test starts one agent, asks it to make a commit on its own branch, then stops it. An unconfirmed sign-in can be checked by the test.</p>
    {!flow.projects.length && <p>Include a project in setup before running the test.</p>}
    {flow.phase === "test" && <p role="status">{flow.testState === "stopping" ? "Stopping the test agent…" : flow.testState === "working" ? "The test agent is making a commit…" : "Starting the test agent…"}</p>}
    <Button variant="primary" busy={flow.phase === "test" && flow.busy} disabledReason={flow.busy ? "Wait for the current task" : !project ? "Choose a project" : !agent ? "Sign in to an agent first" : null} onClick={() => { if (agent) void store.test(flow.device, project, agent); }}>Test</Button>
    {login && flow.label && <MachineLogin machine={flow.label} name={flow.name} agent={login} onClose={() => { setLogin(undefined); void store.check(flow.device); }} />}
  </div>;
}

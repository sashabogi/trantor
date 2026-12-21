import { useState } from "react";
import { Toggle } from "../../ui/Toggle";
import { Select } from "../../ui/Select";
import { Button } from "../../ui/Button";
import { useSwitchSettings, type SwitchSettings } from "../../../features/chat/switch/state";

import { modelsForAgent, selectedModel } from "../../../features/chat/switch/choices";
import { useSwitchInventory } from "../../../features/chat/switch/useSwitchInventory";

function Preferences({ project }: { project: string }) {
  const prefs = useSwitchSettings(project);
  const roster = useSwitchInventory(project);
  const [draft, setDraft] = useState<SwitchSettings | null>(null);
  const settings = draft ?? prefs.settings;
  if (!settings) return <p role="status">{prefs.error || "Reading chat settings…"}</p>;
  const save = (next: SwitchSettings) => { setDraft(next); void prefs.save(next); };
  return <div className="flex flex-col gap-4">
    <Toggle label="Switch agents from the composer" on={settings.enabled} disabled={prefs.saving} onToggle={() => save({ ...settings, enabled: !settings.enabled })} />
    <p className="text-v2-body text-[var(--v2-muted)]">Shows other agents in the model menu. Off keeps it to models of the current agent.</p>
    <Toggle label="Ask before switching" on={settings.ask} disabled={prefs.saving} onToggle={() => save({ ...settings, ask: !settings.ask })} />
    <p className="text-v2-body text-[var(--v2-muted)]">Show the confirm card first.</p>
    {roster.inventory?.agents.map(agent => {
      const options = modelsForAgent(agent);
      const selected = selectedModel(agent, settings);
      return <Select key={agent.id} label={`${agent.label} starts with`} value={selected ?? settings.models[agent.id] ?? ""}
        disabled={!options.length || prefs.saving}
        onChange={event => setDraft({ ...settings, models: { ...settings.models, [agent.id]: event.target.value } })}>
        {selected === null && <option value={settings.models[agent.id] ?? ""} disabled>{settings.models[agent.id] ? `${settings.models[agent.id]} (saved; choose a catalog model)` : options.length ? "Choose a catalog model" : "No catalog models configured"}</option>}
        {options.map(model => <option key={model.value} value={model.value}>{model.label}</option>)}
      </Select>;
    })}
    {roster.error && <p role="status">{roster.error}</p>}
    <Button busy={prefs.saving} onClick={() => save(settings)}>Save starting models</Button>
    <p className="text-v2-body text-[var(--v2-muted)]">Saved per project. Models come from the configured catalog. Claude, Codex and Kimi can use their agent default.</p>
    {prefs.error && <p role="alert">{prefs.error}</p>}
  </div>;
}
export function ChatPage({ project, projects }: { project: string; projects: readonly string[] }) {
  const [picked, setPicked] = useState(project || projects[0] || "");
  const options = [...new Set([project, ...projects].filter(Boolean))];
  return <div className="flex flex-col gap-4">
    <Select label="Project" value={picked} onChange={e => setPicked(e.target.value)}>{options.map(p => <option key={p}>{p}</option>)}</Select>
    {picked ? <Preferences key={picked} project={picked} /> : <p>Add a project to configure agent switching.</p>}
  </div>;
}

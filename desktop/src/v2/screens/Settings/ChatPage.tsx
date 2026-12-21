import { useState } from "react";
import { Toggle } from "../../ui/Toggle";
import { Input } from "../../ui/Input";
import { Select } from "../../ui/Select";
import { Button } from "../../ui/Button";
import { useSwitchSettings, type SwitchSettings } from "../../../features/chat/switch/state";

function Preferences({ project }: { project: string }) {
  const prefs = useSwitchSettings(project);
  const [draft, setDraft] = useState<SwitchSettings | null>(null);
  const settings = draft ?? prefs.settings;
  if (!settings) return <p role="status">{prefs.error || "Reading chat settings…"}</p>;
  const save = (next: SwitchSettings) => { setDraft(next); void prefs.save(next); };
  return <div className="flex flex-col gap-4">
    <Toggle label="Switch agents from the composer" on={settings.enabled} disabled={prefs.saving} onToggle={() => save({ ...settings, enabled: !settings.enabled })} />
    <p className="text-v2-body text-[var(--v2-muted)]">Shows other agents in the model menu. Off keeps it to models of the current agent.</p>
    <Toggle label="Ask before switching" on={settings.ask} disabled={prefs.saving} onToggle={() => save({ ...settings, ask: !settings.ask })} />
    <p className="text-v2-body text-[var(--v2-muted)]">Show the confirm card first.</p>
    <Input label="Claude starts with" placeholder="Agent default" value={settings.claude} onChange={e => setDraft({ ...settings, claude: e.target.value })} />
    <Input label="Codex starts with" placeholder="Agent default" value={settings.codex} onChange={e => setDraft({ ...settings, codex: e.target.value })} />
    <Button busy={prefs.saving} onClick={() => save(settings)}>Save starting models</Button>
    <p className="text-v2-body text-[var(--v2-muted)]">Saved per project. Leave a model empty to use the agent’s default.</p>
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

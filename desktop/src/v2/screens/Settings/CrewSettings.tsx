import { useEffect, useState } from "react";
import { machineApi, type Machine } from "../../../features/machines/api";
import { Toggle } from "../../ui/Toggle";
import { Select } from "../../ui/Select";
import { saveCrewPreferences, useCrewPreferences } from "../Workspace/crewPreferences";

export const CREW_SETTINGS_WORDS = "crew controls workspace start stop swap seats default machine computer";
export function CrewSettings() {
  const preferences = useCrewPreferences();
  const [machines, setMachines] = useState<Machine[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    machineApi.list().then(result => { if (alive) setMachines(result.machines); })
      .catch(e => { if (alive) setError(`Machine choices unavailable: ${String(e)}`); });
    return () => { alive = false; };
  }, []);
  const save = (value: typeof preferences) => setError(saveCrewPreferences(value) ? "" : "Could not save crew preferences. Try again.");
  return <fieldset className="border-0 border-b border-[var(--v2-edge)] px-[14px] py-3">
    <legend className="text-v2-base font-medium text-[var(--v2-text)]">Workspace crew controls</legend>
    <div className="flex flex-col gap-3">
      <Toggle label="Show crew controls in Workspace" on={preferences.visible} onToggle={() => save({ ...preferences, visible: !preferences.visible })} />
      <label className="text-v2-body">Default machine for new seats
        <Select aria-label="Default machine for new seats" value={preferences.machine} onChange={event => save({ ...preferences, machine: event.target.value })}>
          <option value="">This machine</option>
          {preferences.machine && !machines.some(m => m.label === preferences.machine) && <option value={preferences.machine}>{preferences.machine} (unavailable)</option>}
          {machines.map(m => <option key={m.label} value={m.label}>{m.name || m.label}</option>)}
        </Select>
      </label>
    </div>
    {error && <p role="alert">{error}</p>}
  </fieldset>;
}

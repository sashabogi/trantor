import { useState } from "react";
import { Toggle } from "../../ui/Toggle";
import { saveCrewPreferences, useCrewPreferences } from "../Workspace/crewPreferences";

export const CREW_SETTINGS_WORDS = "crew controls workspace start stop swap seats";
export function CrewSettings() {
  const preferences = useCrewPreferences();
  const [error, setError] = useState("");
  const save = (value: typeof preferences) => setError(saveCrewPreferences(value) ? "" : "Could not save crew preferences. Try again.");
  return <fieldset className="border-0 border-b border-[var(--v2-edge)] px-[14px] py-3">
    <legend className="text-v2-base font-medium text-[var(--v2-text)]">Workspace crew controls</legend>
    <Toggle label="Show crew controls in Workspace" on={preferences.visible} onToggle={() => save({ ...preferences, visible: !preferences.visible })} />
    {error && <p role="alert">{error}</p>}
  </fieldset>;
}

import { useState } from "react";
import { Toggle } from "../../ui/Toggle";
import { setFleetPreference, useFleetPreferences } from "../../shell/fleetPreferences";

export const FLEET_SETTINGS_WORDS = "fleet navigation top bar project picker mode switch search roster agents all projects default scope windows";

export function FleetSettings() {
  const preferences = useFleetPreferences();
  const [failed, setFailed] = useState(false);
  return <fieldset className="border-0 border-b border-[var(--v2-edge)] px-[14px] py-3">
    <legend className="text-v2-base font-medium text-[var(--v2-text)]">Fleet navigation</legend>
    <div className="flex flex-col gap-3">
      <Toggle label="Open projects in new windows by default" on={preferences.projectsInNewWindows}
        onToggle={() => setFailed(!setFleetPreference("projectsInNewWindows", !preferences.projectsInNewWindows))} />
      <Toggle label="Adapt the top bar to the current screen" on={preferences.adaptTopBar}
        onToggle={() => setFailed(!setFleetPreference("adaptTopBar", !preferences.adaptTopBar))} />
      <p className="m-0 text-v2-body text-[var(--v2-muted)]">Fleet screens search all projects and hide the project picker, mode and source control policy. Project screens keep them.</p>
      <Toggle label="Open Agents on all projects" on={preferences.allProjectsRoster}
        onToggle={() => setFailed(!setFleetPreference("allProjectsRoster", !preferences.allProjectsRoster))} />
      <p className="m-0 text-v2-body text-[var(--v2-muted)]">Sets the initial roster scope when you open Agents. You can still change scope in the roster.</p>
    </div>
    {failed && <p role="alert">Could not save fleet navigation preferences. Try again.</p>}
  </fieldset>;
}

import { useState } from "react";
import { Toggle } from "../../ui/Toggle";
import { SOURCE_KEYS, SOURCE_LABELS, setOmniboxSource, useOmniboxSources } from "../Workspace/omniboxSources";

export function OmniboxSettings() {
  const sources = useOmniboxSources();
  const [failed, setFailed] = useState(false);
  return <fieldset className="v2-settings-row border-0 border-b border-[var(--v2-edge)]">
    <legend className="text-v2-base font-medium leading-[var(--v2-density-leading)] text-[var(--v2-text)]">New tab search sources</legend>
    <p className="text-v2-body leading-[var(--v2-density-leading)] text-[var(--v2-muted)]">Choose what the + tab menu searches.</p>
    <div className="flex flex-wrap gap-4">
      {SOURCE_KEYS.map(source => <Toggle key={source} label={SOURCE_LABELS[source]} on={sources[source]}
        onToggle={() => setFailed(!setOmniboxSource(source, !sources[source]))} />)}
    </div>
    {failed && <p role="alert">Could not save search sources. Try again.</p>}
  </fieldset>;
}

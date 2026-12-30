// Settings, Graph (#19034): who names a project's parts. It belongs to one project.
import { useState } from "react";
import { PLANS } from "../../../features/project-map/api";
import { Select } from "../../ui/Select";
import { ConfigSelect, type SettingsConfigApi } from "./ConfigControls";

const NAMERS = [{ value: "", label: "No agent, folder and file names only" }, { value: "auto", label: "The plan with the most left" }, ...PLANS];

export function GraphPage({ project, projects, api }: { project: string; projects: readonly string[]; api?: SettingsConfigApi }) {
  const all = [...new Set([project, ...projects])].filter(Boolean), [chosen, setChosen] = useState(all[0] ?? "");
  if (!chosen) return <p className="text-v2-body text-[var(--v2-muted)]">Each project has its own map. Start a project first.</p>;
  return <div className="flex flex-col gap-4">
    <Select label="Project" value={chosen} onChange={e => setChosen(e.target.value)}>{all.map(p => <option key={p} value={p}>{p}</option>)}</Select>
    <div key={chosen}>
      <ConfigSelect api={api} setting={`projects.${chosen}.map.namer`} title="Who names the parts" doc="An agent reads the files and writes what each part does. It uses this plan's tokens."
        options={NAMERS} shown={e => String(e.value ?? "")} lost={value => value} />
    </div>
  </div>;
}

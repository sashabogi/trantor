import { useState } from "react";
import type { Machine } from "../../../features/machines/api";
import { HERE, projectSeatMachine, SEAT_MACHINE } from "../../../features/machines/seatMachine";
import type { ConfigEntry } from "../../../shared/api/config";
import { Section } from "../../ui/Section";
import { Select } from "../../ui/Select";
import { useCrewPreferences } from "../Workspace/crewPreferences";
import { ConfigSelect, type SettingsConfigApi } from "./ConfigControls";
import { useKeptRows } from "./sections";
import { settingText } from "./settingPlaces";

export const NEW_AGENT_WORDS = {
  everywhere: `${settingText(SEAT_MACHINE)} new agents start on where agents start computer`,
  project: `${settingText("projects.<project>.seatMachine")} new agents of one project start on where agents start computer`,
};
const SAME = { value: "", label: "Same as every project" };
type Props = { query?: string; api?: SettingsConfigApi; machines: Machine[]; local: string; project: string; projects: string[] };

/** Where an agent starts when nobody names a machine (#18236). */
export function NewAgentMachine({ query = "", api, machines, local, project, projects }: Props) {
  const keep = useKeptRows(query, "Machines", NEW_AGENT_WORDS);
  const olderChoice = useCrewPreferences().machine;
  const [picked, setPicked] = useState("");
  const names = [...new Set([...projects, ...(project ? [project] : [])])];
  const selected = [picked, project, names[0]].find(name => name && names.includes(name)) ?? "";
  const added = machines.filter(row => row.label !== local).map(row => ({ value: row.label, label: row.name || row.label }));
  const valueOf = (entry: ConfigEntry) => {
    const value = String(entry.value || "");
    return value && value === local ? HERE : value;
  };
  return <Section title="New agents" sub="If an agent can't start on the machine you pick, it starts on this machine and tells you why." flush>
    {keep.has("everywhere") && <MachineSelect setting={SEAT_MACHINE} title="New agents start on" doc="For every project without a choice of its own."
      api={api} added={added} shown={entry => valueOf(entry) || olderChoice || HERE} />}
    {keep.has("project") && selected && <MachineSelect key={selected} setting={projectSeatMachine(selected)} title={`New agents of ${selected} start on`}
      doc="Only this project." api={api} added={added} first={SAME} shown={valueOf}>
      <Select aria-label="Project" value={selected} onChange={event => setPicked(event.target.value)}>
        {names.map(name => <option key={name} value={name}>{name}</option>)}
      </Select>
    </MachineSelect>}
  </Section>;
}

type RowProps = Omit<Parameters<typeof ConfigSelect>[0], "options" | "lost"> & { added: { value: string; label: string }[]; first?: { value: string; label: string } };
function MachineSelect({ added, first, ...row }: RowProps) {
  const options = [...(first ? [first] : []), { value: HERE, label: "This machine" }, ...added];
  return <ConfigSelect {...row} options={options} lost={value => `${value} (not added)`} />;
}

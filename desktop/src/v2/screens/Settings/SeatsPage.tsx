import { useState } from "react";
import type { CommitAuthor, ConfigEntry, ConfigValue } from "../../../shared/api/config";
import { Input } from "../../ui/Input";
import { Section } from "../../ui/Section";
import { Select } from "../../ui/Select";
import { ConfigField, NumberSetting, ReadConfig, SaveButtons, StringListSetting, crewConfigApi, type CrewConfigApi } from "./CrewConfigControls";
import { useKeptRows } from "./sections";
import { settingText } from "./settingPlaces";

export const SEAT_WORDS = {
  retirement: `${settingText("seatRetirement.idleHours")} seat retirement idle hours disable`,
  keep: `${settingText("seatRetirement.keep.<project>")} keep seats per project`,
  author: `${settingText("projects.<project>.commitAuthor", "projects.<project>.commitAuthor.name", "projects.<project>.commitAuthor.email")} projects git`,
  env: "per-seat environment files seat-env env read-only",
  limits: "runner limits token budget turn time timeout per machine TRANTOR_CARD_TOKEN_BUDGET TRANTOR_CARD_CONTEXT_CAP TRANTOR_CARD_CAP_MIN_STEPS TRANTOR_CARD_CAP_MAX_HANDOFFS TRANTOR_TURN_MAX_MS TRANTOR_TURN_CEILING_MS TRANTOR_TURN_WATCHDOG_MS",
};
type Props = { query?: string; projects: string[]; project: string; api?: CrewConfigApi };
export function SeatsPage({ query = "", projects, project, api = crewConfigApi }: Props) {
  const [picked, setPicked] = useState(project);
  const selected = projects.includes(picked) ? picked : projects[0] ?? "";
  const keep = useKeptRows(query, "Seats", SEAT_WORDS);
  return <div className="flex flex-col gap-4">
    {keep.has("retirement") && <NumberSetting api={api} setting="seatRetirement.idleHours" title="Retire idle seats after (hours)" min={0}
      description="Retire idle crew seats after this many hours. Set 0 to disable idle retirement." />}
    {(keep.has("keep") || keep.has("author")) && <>
      <Select label="Seat settings project" value={selected} onChange={event => setPicked(event.target.value)} disabled={!projects.length}>
        {!projects.length && <option value="">No known projects</option>}
        {projects.map(name => <option key={name} value={name}>{name}</option>)}
      </Select>
      {!selected && <p>Add a project to configure its kept seats and commit author.</p>}
      {selected && keep.has("keep") && <StringListSetting key={`keep:${selected}`} api={api} setting={`seatRetirement.keep.${selected}`} title="Keep these seats"
        description={`Seats in ${selected} that stay running regardless of idle age.`} />}
      {selected && keep.has("author") && <ConfigField key={`author:${selected}`} api={api} setting={`projects.${selected}.commitAuthor`} title="Commit author"
        description={`Override the name and email on ${selected}'s seat commits. Reset to use the existing author defaults.`}>
        {(entry, busy, write, reset) => <AuthorForm {...{ entry, busy, write, reset }} />}
      </ConfigField>}
    </>}
    {(keep.has("env") || keep.has("limits")) && <ReadConfig load={api.configList} title="seat environment and runner limits">{data => <>
      {keep.has("env") && <Section title="Seat environment files" sub="Read-only file names on this machine. Edit the files to change a seat's environment.">
        <ul className="space-y-2">{data.seatEnvFiles.map(file => <li key={file.path}><span>{file.name}</span><div className="break-all text-v2-small text-[var(--v2-muted)]">{file.path}</div></li>)}</ul>
        {!data.seatEnvFiles.length && <p>No seat environment files found.</p>}
      </Section>}
      {keep.has("limits") && <Section title="Runner limits" sub="These limits apply per machine. Values reflect this machine's CLI environment; running seats may have their own overrides.">
        <dl className="space-y-3">{data.runnerLimits.map(limit => <div key={limit.name}>
          <dt className="break-all font-mono text-v2-body">{limit.name}</dt>
          <dd className="m-0 text-v2-body">{limit.value} · {limit.source} · default {limit.default}</dd>
        </div>)}</dl>
        {!data.runnerLimits.length && <p>No runner limits reported.</p>}
      </Section>}
    </>}</ReadConfig>}
  </div>;
}
function AuthorForm({ entry, busy, write, reset }: { entry: ConfigEntry; busy: boolean; write: (value: ConfigValue) => void; reset: () => void }) {
  // SAFETY: this form reads only projects.<project>.commitAuthor, whose config schema is CommitAuthor with a null default.
  const author = entry.value as CommitAuthor | null;
  const [name, setName] = useState(author?.name ?? "");
  const [email, setEmail] = useState(author?.email ?? "");
  return <form onSubmit={event => { event.preventDefault(); write({ name: name.trim(), email: email.trim() }); }}>
    <fieldset disabled={busy} className="flex flex-col gap-3">
      <Input label="Author name" value={name} required onChange={event => setName(event.target.value)} />
      <Input label="Author email" type="email" value={email} required onChange={event => setEmail(event.target.value)} />
    </fieldset>
    <SaveButtons title="Commit author" busy={busy} configured={entry.configured} reset={reset} />
  </form>;
}

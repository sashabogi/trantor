import { useEffect, useState } from "react";
import type { ConfigEntry } from "../../../shared/api/config";
import {
  isTrantorCliCompatibilityMessage,
  useOnTrantorCliCompatible,
} from "../../../shared/api/trantorCliCompatibility";
import { Button } from "../../ui/Button";
import { Section } from "../../ui/Section";
import { ConfigNumber, ConfigRow, ConfigToggle, GuardianKeep, settingsConfigApi, type SettingsConfigApi } from "./ConfigControls";
import { rowMatches, useKeptRows } from "./sections";
import { settingLabel, settingText, settingsIn } from "./settingPlaces";

const editable = new Set(["resourceGuardian.dryRun", "resourceGuardian.treeBytes", "resourceGuardian.keep"]);
export const GUARDIAN_WORDS = {
  dryRun: `${settingText("resourceGuardian.dryRun")} report only (dry run) stop runaway workers`,
  tree: `${settingText("resourceGuardian.treeBytes")} per tree GiB bytes`,
  keep: `${settingText("resourceGuardian.keep")} executables exemptions`,
  thresholds: `remaining thresholds read only ${settingText(...settingsIn("guardian").filter(key => !editable.has(key)))}`,
};
function thresholdValue(entry: ConfigEntry): string {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: only numeric schema values are formatted as units; malformed external config remains visible verbatim.
  if (typeof entry.value !== "number") return String(entry.value);
  if (entry.key.endsWith("Bytes")) return `${entry.value / 1024 ** 3} GiB`;
  if (entry.key.endsWith("Ms")) return `${entry.value / 1000} seconds`;
  if (entry.key.endsWith("psiSomeAvg10")) return `${entry.value}%`;
  return String(entry.value);
}
function GuardianThresholds({ api, query }: { api: SettingsConfigApi; query: string }) {
  const [entries, setEntries] = useState<ConfigEntry[] | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    api.configList().then(value => { if (active) setEntries(value.settings.filter(entry => entry.key.startsWith("resourceGuardian.") && !editable.has(entry.key))); }, e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [api, attempt]);
  useOnTrantorCliCompatible(isTrantorCliCompatibilityMessage(error), () => {
    setError("");
    if (!entries) setAttempt(value => value + 1);
  });
  const hits = entries?.filter(entry => rowMatches(query, "Resource guardian thresholds read only System", entry.key, settingLabel(entry.key), entry.doc));
  const shown = hits?.length ? hits : entries;
  return <Section title="Remaining thresholds" sub="Read-only here. Values come from this machine’s configuration." flush>
    {!entries && !error && <p role="status" className="p-3">Reading thresholds…</p>}
    {error && <div className="p-3"><p role="alert">{error}</p><Button onClick={() => setAttempt(value => value + 1)}>Retry thresholds</Button></div>}
    {shown?.map(entry => <ConfigRow key={entry.key} configKey={entry.key} title={entry.key.slice("resourceGuardian.".length)} doc={entry.doc}><span>{thresholdValue(entry)}</span></ConfigRow>)}
  </Section>;
}
export function ResourceGuardianPage({ query = "", api = settingsConfigApi }: { query?: string; api?: SettingsConfigApi }) {
  const keep = useKeptRows(query, "Resource guardian System", GUARDIAN_WORDS);
  return <>
    {(keep.has("dryRun") || keep.has("tree") || keep.has("keep")) && <Section title="Resource guardian" sub="Control how this machine handles runaway workers." flush>
      {keep.has("dryRun") && <ConfigToggle api={api} setting="resourceGuardian.dryRun" title="Guardian mode" choices={[{ value: "on", label: "Report only (dry run)" }, { value: "off", label: "Stop runaway workers" }]} />}
      {keep.has("tree") && <ConfigNumber api={api} setting="resourceGuardian.treeBytes" title="Per-tree memory cap (GiB)" scale={1024 ** 3} min={1 / 1024 ** 3} />}
      {keep.has("keep") && <GuardianKeep api={api} />}
    </Section>}
    {keep.has("thresholds") && <GuardianThresholds api={api} query={query} />}
  </>;
}

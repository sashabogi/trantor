import { Section } from "../../ui/Section";
import { ConfigNumber, ConfigReadOnly, ConfigToggle, type SettingsConfigApi } from "./ConfigControls";
import { useKeptRows } from "./sections";

export const ACCOUNT_WORDS = {
  USD: "low balance (USD) threshold prepaid currency USD lowBalance.USD",
  EUR: "low balance (EUR) threshold prepaid currency EUR lowBalance.EUR",
  CNY: "low balance (CNY) threshold prepaid currency CNY lowBalance.CNY",
  quota: "low quota (%) percent percentage remaining lowQuotaPct",
  publish: "publish usage snapshots hubs publishUsage",
};
export function AccountUsageSettings({ query = "", api }: { query?: string; api?: SettingsConfigApi }) {
  const keep = useKeptRows(query, "Accounts and providers", ACCOUNT_WORDS);
  return <Section title="Usage and warnings" flush>
    {(["USD", "EUR", "CNY"] as const).map(currency => keep.has(currency) && <ConfigNumber key={currency} api={api} setting={`lowBalance.${currency}`} title={`Low balance (${currency})`} />)}
    {keep.has("quota") && <ConfigNumber api={api} setting="lowQuotaPct" title="Low quota (%)" max={100} />}
    {keep.has("publish") && <ConfigToggle api={api} setting="publishUsage" title="Publish usage" />}
  </Section>;
}

export const CLI_UPDATE_WORDS = {
  check: "check for CLI updates at session start updateCheck",
  notice: "desktop notice for CLI updates notifications updateDesktopNotify",
};
export function CliUpdateSettings({ query = "", api }: { query?: string; api?: SettingsConfigApi }) {
  const keep = useKeptRows(query, "General Updates", CLI_UPDATE_WORDS);
  return <>
    {keep.has("check") && <ConfigToggle api={api} setting="updateCheck" title="Check for CLI updates at session start" />}
    {keep.has("notice") && <ConfigToggle api={api} setting="updateDesktopNotify" title="Desktop notice for CLI updates" />}
  </>;
}

export const MACHINE_WORDS = { label: "this machine label local hostname machineLabel", heartbeat: "health heartbeat healthHeartbeat publish runner" };
export function LocalMachineSettings({ query = "", api }: { query?: string; api?: SettingsConfigApi }) {
  const keep = useKeptRows(query, "Machines", MACHINE_WORDS);
  return <Section title="This machine" flush>
    {keep.has("label") && <ConfigReadOnly api={api} setting="machineLabel" title="Machine label" />}
    {keep.has("heartbeat") && <ConfigToggle api={api} setting="healthHeartbeat" title="Health heartbeat" />}
  </Section>;
}

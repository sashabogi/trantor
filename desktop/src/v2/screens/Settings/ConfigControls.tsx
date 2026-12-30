import { useEffect, useState, type ReactNode } from "react";
import * as config from "../../../shared/api/config";
import type { ConfigEntry, ConfigValue } from "../../../shared/api/config";
import {
  isTrantorCliCompatibilityMessage,
  useOnTrantorCliCompatible,
} from "../../../shared/api/trantorCliCompatibility";
import { Button } from "../../ui/Button";
import { Input, Textarea } from "../../ui/Input";
import { Select } from "../../ui/Select";
import { DialRow } from "./DialRow";

export type SettingsConfigApi = ReturnType<typeof config.createConfigApi>;
export const settingsConfigApi: SettingsConfigApi = config;

export function ConfigRow({ title, children, doc, configKey }: { title: string; children: ReactNode; doc?: ReactNode; configKey?: string }) {
  return <div data-settings-control={title} data-settings-key={configKey} className="v2-settings-row flex flex-wrap items-center border-b border-[var(--v2-edge)] last:border-b-0">
    <div className="min-w-0 flex-1"><div className="text-v2-base font-medium leading-[var(--v2-density-leading)]">{title}</div>{doc && <div className="mt-0.5 text-v2-body leading-[var(--v2-density-leading)] text-[var(--v2-muted)]">{doc}</div>}</div>
    {children}
  </div>;
}

function useConfigEntry(api: SettingsConfigApi, setting: string) {
  const [entry, setEntry] = useState<ConfigEntry | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setEntry(null); setError("");
    api.configGet(setting).then(value => { if (active) setEntry(value); }, e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [api, setting, attempt]);
  useOnTrantorCliCompatible(isTrantorCliCompatibilityMessage(error), () => {
    setError("");
    if (!entry) setAttempt(n => n + 1);
  });
  /** Without a value the setting goes back to its default. */
  const save = async (value?: ConfigValue) => {
    setBusy(true); setError("");
    try { setEntry(await (value === undefined ? api.configUnset(setting) : api.configSet(setting, value))); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  return { entry, error, busy, save, retry: () => setAttempt(n => n + 1) };
}

function ConfigStatus({ title, state }: { title: string; state: ReturnType<typeof useConfigEntry> }) {
  return <ConfigRow title={title}>{state.error ? <><span role="alert">{state.error}</span><Button onClick={state.retry}>Retry {title}</Button></> : <span role="status">Reading setting…</span>}</ConfigRow>;
}

export function ConfigToggle({ setting, title, api = settingsConfigApi, choices, beside }: { setting: string; title: string; api?: SettingsConfigApi; choices?: { value: string; label: string }[]; beside?: ReactNode }) {
  const state = useConfigEntry(api, setting);
  if (!state.entry) return <ConfigStatus title={title} state={state} />;
  return <><DialRow beside={beside} label={title} why={state.entry.doc} configKey={setting} choices={choices ?? [{ value: "off", label: "Off" }, { value: "on", label: "On" }]}
    value={state.entry.value === true ? "on" : "off"} changed={state.entry.configured} busy={state.busy}
    onPick={value => void state.save(value === "on")} />
    {state.error && <p role="alert" className="px-3 text-[var(--v2-bad)]">{state.error}</p>}</>;
}

type ConfigSelectProps = { setting: string; title: string; doc?: ReactNode; api?: SettingsConfigApi; children?: ReactNode;
  options: readonly { value: string; label: string }[]; shown: (entry: ConfigEntry) => string;
  /** The label of a saved value that is no option any more. */
  lost: (value: string) => string };
/** Picking the option with an empty value removes the setting. */
export function ConfigSelect({ setting, title, doc, api = settingsConfigApi, children, options, shown, lost }: ConfigSelectProps) {
  const state = useConfigEntry(api, setting);
  const [saved, setSaved] = useState(false);
  if (!state.entry) return <ConfigStatus title={title} state={state} />;
  const value = shown(state.entry);
  const all = options.some(option => option.value === value) ? options : [...options, { value, label: lost(value) }];
  const pick = async (next: string) => {
    if (state.busy) return;
    setSaved(false);
    await state.save(next || undefined);
    setSaved(true);
  };
  return <ConfigRow title={title} doc={doc ?? state.entry.doc} configKey={setting}>
    <div className="flex flex-wrap items-center justify-end gap-2">
      {children}
      {/* Never disabled while it saves: that would take the keyboard focus away. */}
      <Select aria-label={title} aria-busy={state.busy} value={value} onChange={event => void pick(event.target.value)}>
        {all.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </Select>
      {state.error ? <span role="alert" className="text-v2-body text-[var(--v2-bad)]">Not saved: {state.error}</span>
        : saved && !state.busy && <span role="status" className="text-v2-body text-[var(--v2-ok)]">Saved.</span>}
    </div>
  </ConfigRow>;
}

export function ConfigNumber({ setting, title, api = settingsConfigApi, scale = 1, min = 0, max }: { setting: string; title: string; api?: SettingsConfigApi; scale?: number; min?: number; max?: number }) {
  const state = useConfigEntry(api, setting);
  const [draft, setDraft] = useState("");
  useEffect(() => {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: config.json is an external boundary; only numeric values can populate this numeric control.
    if (typeof state.entry?.value === "number") setDraft(String(state.entry.value / scale));
  }, [state.entry, scale]);
  if (!state.entry) return <ConfigStatus title={title} state={state} />;
  const value = Number(draft);
  const invalid = !draft.trim() || !Number.isFinite(value) || value < min || (max !== undefined && value > max);
  return <ConfigRow title={title} doc={state.entry.doc} configKey={setting}>
    <form className="flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); if (!invalid && !state.busy) void state.save(value * scale); }}>
      <Input label={title} type="number" step="any" min={min} max={max} value={draft} disabled={state.busy} onChange={event => setDraft(event.target.value)} />
      <Button type="submit" busy={state.busy} disabledReason={invalid ? "Enter a value within the allowed range" : null}>Save {title}</Button>
      {state.error && <span role="alert">{state.error}</span>}
    </form>
  </ConfigRow>;
}

export function ConfigReadOnly({ setting, title, api = settingsConfigApi }: { setting: string; title: string; api?: SettingsConfigApi }) {
  const state = useConfigEntry(api, setting);
  if (!state.entry) return <ConfigStatus title={title} state={state} />;
  return <ConfigRow title={title} doc={state.entry.doc} configKey={setting}><span>{String(state.entry.value || "Not configured · uses this machine’s hostname")}</span></ConfigRow>;
}

export function GuardianKeep({ api = settingsConfigApi }: { api?: SettingsConfigApi }) {
  const state = useConfigEntry(api, "resourceGuardian.keep");
  const [draft, setDraft] = useState("");
  useEffect(() => { if (Array.isArray(state.entry?.value)) setDraft(state.entry.value.join("\n")); }, [state.entry]);
  if (!state.entry) return <ConfigStatus title="Keep list" state={state} />;
  return <ConfigRow title="Keep list" configKey="resourceGuardian.keep" doc="Executable names the guardian must never stop. One name per line. Built-in exemptions always apply, even when removed here.">
    <form className="flex flex-col gap-2" onSubmit={event => { event.preventDefault(); if (!state.busy) void state.save([...new Set(draft.split(/\r?\n/).map(name => name.trim()).filter(Boolean))]); }}>
      <Textarea label="Keep list" value={draft} disabled={state.busy} onChange={event => setDraft(event.target.value)} />
      <Button type="submit" busy={state.busy}>Save keep list</Button>
      {state.error && <span role="alert">{state.error}</span>}
    </form>
  </ConfigRow>;
}

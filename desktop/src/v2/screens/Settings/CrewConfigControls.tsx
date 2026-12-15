import { useEffect, useState, type ReactNode } from "react";
import { createConfigApi, type ConfigEntry, type ConfigValue } from "../../../shared/api/config";
import {
  isTrantorCliCompatibilityMessage,
  useOnTrantorCliCompatible,
} from "../../../shared/api/trantorCliCompatibility";
import { Button } from "../../ui/Button";
import { Checkbox } from "../../ui/Checkbox";
import { Input, Textarea } from "../../ui/Input";
import { Section } from "../../ui/Section";
import { DialRow } from "./DialRow";

export type CrewConfigApi = ReturnType<typeof createConfigApi>;
export const crewConfigApi = createConfigApi();
type Write = (value: ConfigValue) => void;
type Editor = (entry: ConfigEntry, busy: boolean, write: Write, reset: () => void) => ReactNode;
type FieldProps = { api: CrewConfigApi; setting: string; title: string; description: string };

export function ConfigField({ api, setting, title, description, children }: FieldProps & { children: Editor }) {
  const [entry, setEntry] = useState<ConfigEntry | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    setEntry(null); setError(""); setSaved(false);
    api.configGet(setting).then(value => { if (alive) setEntry(value); }, reason => { if (alive) setError(String(reason)); });
    return () => { alive = false; };
  }, [api, setting, attempt]);
  useOnTrantorCliCompatible(isTrantorCliCompatibilityMessage(error), () => {
    setError("");
    if (!entry) setAttempt(n => n + 1);
  });
  const save = async (value: ConfigValue | undefined) => {
    setBusy(true); setError(""); setSaved(false);
    try {
      setEntry(await (value === undefined ? api.configUnset(setting) : api.configSet(setting, value)));
      setSaved(true);
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  };
  return <div data-settings-control={title} data-settings-key={setting}><Section title={title} sub={description}>
    {entry ? <div key={`${setting}:${JSON.stringify(entry.value)}:${entry.configured}`}>
      {children(entry, busy, value => void save(value), () => void save(undefined))}
    </div> : !error && <p role="status">Reading {title.toLowerCase()}…</p>}
    {busy && <p role="status">Saving…</p>}
    {saved && <p role="status">{title} saved.</p>}
    {error && <p role="alert">{error}</p>}
    {!entry && error && <Button onClick={() => setAttempt(n => n + 1)}>Retry {title.toLowerCase()}</Button>}
  </Section></div>;
}

export function SaveButtons({ title, busy, configured, reset }: { title: string; busy: boolean; configured: boolean; reset: () => void }) {
  return <div className="mt-3 flex gap-2">
    <Button type="submit" disabledReason={busy ? "Saving" : null}>Save {title.toLowerCase()}</Button>
    <Button type="button" variant="quiet" onClick={reset} disabledReason={busy ? "Saving" : configured ? null : "Already at default"}>Reset {title.toLowerCase()}</Button>
  </div>;
}

type NumberProps = FieldProps & { min: number; max?: number; integer?: boolean; scale?: number; special?: "auto" | "off" };
export function NumberSetting(props: NumberProps) {
  return <ConfigField {...props}>{(entry, busy, write, reset) => <NumberForm {...props} entry={entry} busy={busy} write={write} reset={reset} />}</ConfigField>;
}
function NumberForm({ title, entry, busy, write, reset, min, max, integer, scale = 1, special }: NumberProps & { entry: ConfigEntry; busy: boolean; write: Write; reset: () => void }) {
  const initial = special && (entry.value === 0 || (special === "off" && !entry.configured)) ? special : String(Number((Number(entry.value) * scale).toFixed(6)));
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState("");
  return <form onSubmit={event => {
    event.preventDefault(); setError("");
    if (special && draft.trim().toLowerCase() === special) { if (special === "off") reset(); else write(0); return; }
    const value = Number(draft);
    if (!draft.trim() || !Number.isFinite(value) || value < min || (max !== undefined && value > max) || (integer && !Number.isInteger(value))) {
      setError(`Enter ${integer ? "a whole number" : "a number"} of at least ${min}${max === undefined ? "" : ` and at most ${max}`}${special ? `, or ${special}` : ""}.`); return;
    }
    write(value / scale);
  }}>
    <Input label={title} value={draft} type={special ? "text" : "number"} min={min} max={max} step={integer ? 1 : "any"}
      disabled={busy} error={error} onChange={event => { setDraft(event.target.value); setError(""); }} />
    <SaveButtons {...{ title, busy, reset }} configured={entry.configured} />
  </form>;
}

export function ToggleSetting(props: FieldProps) {
  return <ConfigField {...props}>{(entry, busy, write, reset) => <>
    <DialRow label={props.title} why={props.description} configKey={props.setting} choices={[{ value: "off", label: "Off" }, { value: "on", label: "On" }]}
      value={entry.value === true ? "on" : "off"} changed={entry.configured} busy={busy} onPick={value => write(value === "on")} />
    {entry.configured && <Button variant="quiet" onClick={reset} disabledReason={busy ? "Saving" : null}>Reset {props.title.toLowerCase()}</Button>}
  </>}</ConfigField>;
}

export function StringListSetting(props: FieldProps & { projects?: string[] }) {
  return <ConfigField {...props}>{(entry, busy, write, reset) => <ListForm {...props} entry={entry} busy={busy} write={write} reset={reset} />}</ConfigField>;
}
function ListForm({ title, entry, busy, write, reset, projects }: FieldProps & { projects?: string[]; entry: ConfigEntry; busy: boolean; write: Write; reset: () => void }) {
  const values = Array.isArray(entry.value) ? entry.value : [];
  const [draft, setDraft] = useState(values.join("\n"));
  const selected = draft.split("\n").map(value => value.trim()).filter(Boolean);
  const options = [...new Set([...(projects ?? []), ...values])];
  return <form onSubmit={event => { event.preventDefault(); write([...new Set(selected)]); }}>
    {projects ? <fieldset disabled={busy} className="flex flex-col gap-2">
      <legend className="mb-2 text-v2-body">{title}</legend>
      {options.map(project => <Checkbox key={project} label={project} checked={selected.includes(project)}
        onChange={event => setDraft((event.target.checked ? [...selected, project] : selected.filter(value => value !== project)).join("\n"))} />)}
      {!options.length && <p>No known projects yet.</p>}
    </fieldset> : <Textarea label={title} description="One name per line. Clear the list to remove all entries." rows={3} value={draft} disabled={busy} onChange={event => setDraft(event.target.value)} />}
    <SaveButtons {...{ title, busy, reset }} configured={entry.configured} />
  </form>;
}

export function ReadConfig<T>({ load, title, children }: { load: () => Promise<T>; title: string; children: (value: T) => ReactNode }) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    setValue(null); setError("");
    load().then(next => { if (alive) setValue(next); }, reason => { if (alive) setError(String(reason)); });
    return () => { alive = false; };
  }, [load, attempt]);
  useOnTrantorCliCompatible(isTrantorCliCompatibilityMessage(error), () => {
    setError("");
    if (value === null) setAttempt(n => n + 1);
  });
  return <>
    {value !== null && children(value)}
    {value === null && !error && <p role="status">Reading {title}…</p>}
    {error && <div role="alert">{error} <Button onClick={() => setAttempt(n => n + 1)}>Retry {title}</Button></div>}
  </>;
}

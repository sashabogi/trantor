import { useEffect, useState } from "react";
import type { DenyList } from "../../../shared/api/config";
import {
  isTrantorCliCompatibilityMessage,
  useOnTrantorCliCompatible,
} from "../../../shared/api/trantorCliCompatibility";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Input";
import { Section } from "../../ui/Section";
import { Toggle } from "../../ui/Toggle";
import { settingsConfigApi, type SettingsConfigApi } from "./ConfigControls";
import { rowMatches } from "./sections";

export const PRIVACY_WORDS = "privacy leak deny list names blocked from commits name to block masking reveal add remove leak-deny.txt";
export function PrivacyPage({ query = "", api = settingsConfigApi }: { query?: string; api?: SettingsConfigApi }) {
  const [list, setList] = useState<DenyList | null>(null);
  const [reveal, setReveal] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setBusy(true); setError("");
    api.denyList(reveal).then(value => { if (active) setList(value); }, e => { if (active) setError(String(e)); }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [api, reveal, attempt]);
  useOnTrantorCliCompatible(isTrantorCliCompatibilityMessage(error), () => {
    setError("");
    if (!list) setAttempt(value => value + 1);
  });
  const change = async (id?: string) => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const next = id ? await api.denyRemove(id) : await api.denyAdd(draft);
      setList(next);
      if (!id) setDraft("");
      if (reveal) setList(await api.denyList(true));
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  if (!rowMatches(query, PRIVACY_WORDS, "System")) return null;
  return <Section title="Leak deny list" sub="Blocks these names from commits on every machine. The list is copied to other machines when seats start there. It never goes to the hub.">
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-3"><span role="status">{list ? `${list.count} ${list.count === 1 ? "entry" : "entries"}` : "Reading deny list…"}</span>
        <Toggle label="Reveal entries" on={reveal} disabledReason={busy ? "Updating deny list" : undefined} onToggle={() => { setList(current => current ? { ...current, entries: current.entries.map(({ id, masked }) => ({ id, masked })) } : null); setReveal(value => !value); }} />
      </div>
      {list?.entries.map((entry, index) => <div key={entry.id} className="flex items-center justify-between gap-3 rounded-lg border border-[var(--v2-edge)] p-2">
        <span className="v2-mono">{reveal ? entry.value ?? entry.masked : entry.masked}</span>
        <Button disabledReason={busy ? "Updating deny list" : null} onClick={() => void change(entry.id)}>Remove entry {index + 1}</Button>
      </div>)}
      <form className="flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); if (draft.trim()) void change(); }}>
        <Input label="Name to block" type={reveal ? "text" : "password"} autoComplete="off" value={draft} disabled={busy} onChange={event => setDraft(event.target.value)} />
        <Button type="submit" busy={busy} disabledReason={!draft.trim() ? "Enter a name" : null}>Add name</Button>
      </form>
      {error && <div><p role="alert">{error}</p><Button disabledReason={busy ? "Updating deny list" : null} onClick={() => setAttempt(value => value + 1)}>Reload deny list</Button></div>}
    </div>
  </Section>;
}

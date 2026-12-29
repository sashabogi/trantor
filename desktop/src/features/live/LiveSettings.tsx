import { useState } from "react";
import "./live.css";
export type LivePreferences = { enabled: boolean; autoOpen: boolean; keepDays: 7 | 30 | null; phone: boolean };
export const DEFAULT_LIVE_PREFERENCES: LivePreferences = { enabled: true, autoOpen: true, keepDays: 30, phone: true };
export function LiveSettings({ value, save, count, browse, canManage = true }: { value: LivePreferences; save: (value: LivePreferences) => Promise<void>; count?: number; canManage?: boolean; browse: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const change = async (patch: Partial<LivePreferences>) => { setBusy(true); setError(""); try { await save({ ...value, ...patch }); } catch { setError("The setting could not be saved. Try again."); } finally { setBusy(false); } };
  return <div className="live-settings">{!canManage && <p>Only the hub owner can change these settings. Opening Live is your choice on this Mac.</p>}<div className="live-settings-card">
    <Setting title="Live" detail="Models, long jobs, films, sounds, pictures and web pages. Off means agents still make them, you just see the result at the end."><button className="live-toggle" role="switch" aria-label="Live enabled" aria-checked={value.enabled} disabled={busy || !canManage} onClick={() => void change({ enabled: !value.enabled })}><span className="live-toggle-track" aria-hidden><i /></span>{value.enabled ? "On" : "Off"}</button></Setting>
    <Setting title="When something starts in the project in front" detail="By itself opens Live beside the chat. Your typing stays where it is. Other projects only ever show the sign."><button aria-pressed={value.autoOpen} disabled={busy} onClick={() => void change({ autoOpen: true })}>Open by itself</button><button aria-pressed={!value.autoOpen} disabled={busy} onClick={() => void change({ autoOpen: false })}>Only the sign</button></Setting>
    <Setting title="Keep finished things for" detail="After that they leave Live. The files themselves stay in the project.">{([7, 30, null] as const).map((days, i) => <button key={String(days)} aria-pressed={value.keepDays === days} disabled={busy || !canManage} onClick={() => void change({ keepDays: days })}>{["1 week", "1 month", "Until I remove them"][i]}</button>)}</Setting>
    <Setting title="Show it on the phone" detail="The sign on Home, and Live in every project. Pictures only, nothing runs on the phone."><button className="live-toggle" role="switch" aria-label="Show Live on the phone" aria-checked={value.phone} disabled={busy || !canManage} onClick={() => void change({ phone: !value.phone })}><span className="live-toggle-track" aria-hidden><i /></span>{value.phone ? "On" : "Off"}</button></Setting>
  </div>{error && <p role="alert">{error}</p>}<div className="live-settings-browse"><span>{count === undefined ? "Finished things" : `Finished things kept now: ${count}`}</span><button onClick={browse}>Look through them</button></div></div>;
}
function Setting({ title, detail, children }: { title: string; detail: string; children: React.ReactNode }) {
  return <div className="live-setting"><div><strong>{title}</strong><p>{detail}</p></div><div className="live-setting-controls">{children}</div></div>;
}

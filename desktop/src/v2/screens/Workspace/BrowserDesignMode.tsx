import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { HubClient } from "../../../shared/api/client";
import { Button } from "../../ui/Button";
import { attachmentInfo } from "../../../shared/api/client";
import { loadDesignSettings, saveDesignSettings, makeDesignCard, type DesignCapture } from "./browserDesign";

export function BrowserDesignMode({ client, project, page, url, loading, available, renderToolbar, onDraft, onCardCreated, onEnabled }: {
  onDraft?: (capture: DesignCapture, note: string) => void;
  onCardCreated?: (id: number, title: string) => void;
  onEnabled?: () => void;
  renderToolbar?: (toggle: ReactNode) => ReactNode;
  client: HubClient; project: string; page: string; url: string | null; loading: boolean; available: boolean;
}) {
  const [settings, setSettings] = useState(() => loadDesignSettings(project));
  const [note, setNote] = useState("");
  const [capture, setCapture] = useState<DesignCapture | null>(null);
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setThumbnail(null);
    if (capture) void attachmentInfo(capture.path).then(info => { if (alive) setThumbnail(info?.thumb ?? null); });
    return () => { alive = false; };
  }, [capture]);
  const [notice, setNotice] = useState("");
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const update = (change: Partial<typeof settings>) => {
    const next = { ...settings, ...change };
    setSettings(next);
    try { saveDesignSettings(project, next); }
    catch { setNotice("Design settings are kept for this session; storage is unavailable."); }
  };
  useEffect(() => {
    if (!settings.enabled || !page || !url || loading || !available || capture) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const command = (action: string) => invoke<DesignCapture | null>("browser_design_mode", { project, page, action });
    const poll = async () => {
      try {
        const result = await command("capture");
        if (!alive) return;
        if (result) { setCapture(result); setNotice("Element captured. Describe what you want to change."); }
        else timer = setTimeout(poll, 300);
      } catch (e) { if (alive) setNotice(`Capture failed: ${String(e)}. Toggle Design Mode to retry.`); }
    };
    void command("start").then(() => { if (alive) timer = setTimeout(poll, 300); else void command("stop").catch(() => {}); })
      .catch(e => { if (alive) setNotice(`Design Mode could not start: ${String(e)}`); });
    return () => { alive = false; clearTimeout(timer); void command("stop").catch(() => {}); };
  }, [settings.enabled, project, page, url, loading, available, capture]);
  useEffect(() => { setNotice(""); }, [page, url]);
  const makeCard = async () => {
    if (!capture || !note.trim() || busy.current) return;
    busy.current = true; setSending(true);
    try {
      const card = await makeDesignCard(client, project, capture, note);
      onCardCreated?.(card.id, card.title);
      setCapture(null); setNote(""); setNotice(`Card #${card.id} filed. The orchestrator will route it.`);
    } catch (e) { setNotice(`Card not created: ${String(e)}`); }
    finally { busy.current = false; setSending(false); }
  };
  const toggle = <Button size="sm" variant={settings.enabled ? "primary" : "secondary"} className="shrink-0 whitespace-nowrap" aria-pressed={settings.enabled} onClick={() => { setNotice(""); if (!settings.enabled) onEnabled?.(); update({ enabled: !settings.enabled }); }}>Design Mode</Button>;
  return <>
    {renderToolbar ? renderToolbar(toggle) : toggle}
    {(settings.enabled || notice) && <div role="status" className="shrink-0 truncate border-b border-[var(--v2-edge)] px-2 py-1 text-v2-small">{notice || "Hover an element, then click to capture."}</div>}
    {capture && <section aria-label="Browser design capture" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--v2-edge)] px-2 py-1.5 text-v2-small">
      {thumbnail && <img src={thumbnail} alt="Captured element" className="max-h-20 max-w-36 rounded border border-[var(--v2-edge)]" />}
      <textarea aria-label="Describe the change" placeholder="What should change?" value={note} onChange={e => setNote(e.target.value)} className="min-w-0 flex-1 rounded border border-[var(--v2-edge)] bg-[var(--v2-side)] p-2 text-v2-body" />
      <Button size="sm" disabled={!onDraft || sending} onClick={() => { onDraft?.(capture, note); setCapture(null); setNote(""); setNotice("Added to chat draft. Review it before sending."); }}>Send to chat</Button>
      <Button size="sm" disabled={!note.trim() || sending} onClick={() => void makeCard()}>{sending ? "Creating…" : "Make a card"}</Button>
      <Button size="sm" disabled={sending} onClick={() => { setCapture(null); setNotice(""); }}>Discard capture</Button>
      <span>Source: {capture.source ? `${capture.source.file}:${capture.source.line}` : "none"}</span>
    </section>}
  </>;
}

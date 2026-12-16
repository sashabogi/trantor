import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { HubClient, Peer } from "../../../shared/api/client";
import { Button } from "../../ui/Button";
import { Select } from "../../ui/Select";
import { isHostSession, seatLabel } from "../../ui/identity";
import { useOwnMachineId } from "../../ui/useMachineId";
import { loadDesignSettings, saveDesignSettings, sendDesignCapture, type DesignCapture } from "./browserDesign";

export function BrowserDesignMode({ client, project, page, url, loading, available, header }: {
  header?: ReactNode;
  client: HubClient; project: string; page: string; url: string | null; loading: boolean; available: boolean;
}) {
  const [settings, setSettings] = useState(() => loadDesignSettings(project));
  const [peers, setPeers] = useState<Peer[]>([]);
  const [capture, setCapture] = useState<DesignCapture | null>(null);
  const [notice, setNotice] = useState("");
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const machine = useOwnMachineId();
  useEffect(() => {
    let alive = true;
    const refresh = () => client.peers().then(rows => {
      if (alive) setPeers(rows.filter(p => p.kind !== "tool" && (p.project === project || p.session.endsWith(`:${project}`))));
    }).catch(e => { if (alive) setNotice(`Cannot load recipients: ${String(e)}`); });
    void refresh();
    const timer = setInterval(refresh, 15000);
    return () => { alive = false; clearInterval(timer); };
  }, [client, project]);
  const recipient = settings.recipient || peers.find(p => isHostSession(p.session, machine))?.session || peers[0]?.session || "";
  const validRecipient = peers.some(p => p.session === recipient);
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
        if (result) { setCapture(result); setNotice("Element captured. Send it to the selected recipient."); }
        else timer = setTimeout(poll, 300);
      } catch (e) { if (alive) setNotice(`Capture failed: ${String(e)}. Toggle Design Mode to retry.`); }
    };
    void command("start").then(() => { if (alive) timer = setTimeout(poll, 300); else void command("stop").catch(() => {}); })
      .catch(e => { if (alive) setNotice(`Design Mode could not start: ${String(e)}`); });
    return () => { alive = false; clearTimeout(timer); void command("stop").catch(() => {}); };
  }, [settings.enabled, project, page, url, loading, available, capture]);
  const send = async () => {
    if (!capture || !validRecipient || busy.current) return;
    busy.current = true; setSending(true);
    try { await sendDesignCapture(client, project, recipient, capture); setCapture(null); setNotice("Capture sent."); }
    catch (e) { setNotice(`Capture not sent: ${String(e)}`); }
    finally { busy.current = false; setSending(false); }
  };
  return <section aria-label="Browser design settings" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--v2-edge)] px-2 py-1.5 text-v2-small">
    {header}
    <Button size="sm" aria-pressed={settings.enabled} onClick={() => update({ enabled: !settings.enabled })}>Design Mode</Button>
    {(!header || settings.enabled || capture) && <Select aria-label="Default design recipient" value={recipient} onChange={e => update({ recipient: e.target.value })}>
      {!validRecipient && <option value={recipient}>{recipient ? `${seatLabel(recipient)} (unavailable)` : "No agent available"}</option>}
      {peers.map(p => <option key={p.session} value={p.session}>{isHostSession(p.session, machine) ? "Orchestrator chat" : seatLabel(p.session)}</option>)}
    </Select>}
    {capture ? <>
      <Button size="sm" disabled={!validRecipient || sending} onClick={() => void send()}>{sending ? "Sending…" : "Send to agent"}</Button>
      <Button size="sm" disabled={sending} onClick={() => { setCapture(null); setNotice(""); }}>Discard capture</Button>
      <span>Source: {capture.source ? `${capture.source.file}:${capture.source.line}` : "none"}</span>
    </> : settings.enabled && <span>Hover an element, then click to capture.</span>}
    {notice && <span role="status">{notice}</span>}
  </section>;
}

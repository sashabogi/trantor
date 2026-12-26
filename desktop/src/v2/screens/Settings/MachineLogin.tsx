import { useEffect, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { AGENT_NAMES, type AgentId } from "../../../features/machines/onboardingTypes";
import { Dialog } from "../../ui/Dialog";
import { Button } from "../../ui/Button";
import { ErrorState } from "../../ui/ErrorState";
import "@xterm/xterm/css/xterm.css";

export function MachineLogin({ machine, name, agent, onClose }: { machine: string; name: string; agent: AgentId; onClose: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  const [ended, setEnded] = useState(false);
  useEffect(() => {
    let disposed = false;
    let sub: number | undefined;
    let cleanup = () => {};
    const exited = new Set<number>();
    const open = async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
      if (disposed || !host.current) return;
      const style = getComputedStyle(host.current);
      const term = new Terminal({ screenReaderMode: true, cursorBlink: true, fontSize: 13, theme: { background: style.getPropertyValue("--v2-panel").trim(), foreground: style.getPropertyValue("--v2-text").trim() } });
      const fit = new FitAddon(); term.loadAddon(fit); term.open(host.current); fit.fit(); term.focus();
      const data = term.onData(data => { if (sub !== undefined) void invoke("term_write", { sub, data }).catch(() => setError("The terminal stopped answering. Close it and sign in again.")); });
      const resize = new ResizeObserver(() => { fit.fit(); if (sub !== undefined) void invoke("term_resize", { sub, cols: term.cols, rows: term.rows }).catch(() => {}); });
      resize.observe(host.current);
      cleanup = () => { resize.disconnect(); data.dispose(); term.dispose(); };
      const unlisten = await listen<{ sub: number; code: number | null }>("machine-login-exit", event => { exited.add(event.payload.sub); if (event.payload.sub === sub) setEnded(true); });
      const previous = cleanup; cleanup = () => { unlisten(); previous(); };
      if (disposed) { cleanup(); return; }
      sub = await invoke<number>("machine_login_open", { machine, agent, onBytes: new Channel<number[] | Uint8Array>(bytes => { if (!disposed) term.write(Uint8Array.from(bytes)); }) });
      if (disposed) { await invoke("term_detach", { sub }); return; }
      if (exited.has(sub)) setEnded(true);
      await invoke("term_resize", { sub, cols: term.cols, rows: term.rows });
    };
    void open().catch(() => { if (!disposed) setError("Could not open the sign-in terminal. Check the machine's connection and try again."); });
    return () => { disposed = true; cleanup(); if (sub !== undefined) void invoke("term_detach", { sub }).catch(() => {}); };
  }, [machine, agent]);
  return <Dialog size="wide" title={`Sign in to ${AGENT_NAMES[agent]} on ${name}`} description="Follow the sign-in instructions in this terminal. Closing it ends this sign-in command." onClose={onClose}
    footer={<Button onClick={onClose}>Close terminal and check</Button>}>
    <div ref={host} aria-label={`${AGENT_NAMES[agent]} sign-in terminal`} className="h-80 bg-[var(--v2-panel)] text-[var(--v2-text)]" />
    {ended && <p role="status">The sign-in command ended. Close this terminal to check the result.</p>}
    {error && <ErrorState title="Sign-in needs attention" detail={error} />}
  </Dialog>;
}

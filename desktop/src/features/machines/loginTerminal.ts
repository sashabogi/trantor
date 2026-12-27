import { invoke } from "@tauri-apps/api/core";
import type { MachineLogins } from "./loginStore";
import type { AgentId } from "./onboardingTypes";

export type LoginTerminal = (host: HTMLElement, store: MachineLogins, machine: string, agent: AgentId, error: (message: string) => void) => Promise<() => void>;
export const attachLoginTerminal: LoginTerminal = async (host, store, machine, agent, error) => {
  const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
  if (!host.isConnected) return () => {};
  const style = getComputedStyle(host);
  const term = new Terminal({ screenReaderMode: true, cursorBlink: true, fontSize: 13, theme: { background: style.getPropertyValue("--v2-panel").trim(), foreground: style.getPropertyValue("--v2-text").trim() } });
  const fit = new FitAddon(); term.loadAddon(fit); term.open(host); fit.fit(); term.focus();
  let output = "", disposed = false;
  const render = () => {
    const next = store.get(machine, agent)?.output ?? "";
    if (next.startsWith(output)) term.write(next.slice(output.length));
    else { term.reset(); term.write(next); }
    output = next;
  };
  const unsubscribe = store.subscribe(render); render();
  const data = term.onData(data => {
    const current = store.get(machine, agent);
    if (current?.sub !== undefined && current.state === "waiting") void invoke("term_write", { sub: current.sub, data }).catch(() => { if (!disposed) error("The terminal stopped answering. Cancel and try again."); });
  });
  const resize = new ResizeObserver(() => { fit.fit(); const sub = store.get(machine, agent)?.sub; if (sub !== undefined) void invoke("term_resize", { sub, cols: term.cols, rows: term.rows }).catch(() => {}); });
  resize.observe(host);
  return () => { disposed = true; unsubscribe(); resize.disconnect(); data.dispose(); term.dispose(); };
};

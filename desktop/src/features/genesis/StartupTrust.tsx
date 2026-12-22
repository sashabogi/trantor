import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Button } from "../../v2/ui/Button";

export type TrustPrompt = { project: string; folder: string; id: number; title?: string; text?: string; options?: string[] };
type TrustEvent = { project: string; prompt: TrustPrompt | null };

export type TrustListen = <T>(event: string, callback: (event: { payload: T }) => void) => Promise<() => void>;

/** Folder trust is the startup question; every other Claude Code dialog carries its own choices. */
export const isChoiceDialog = (prompt: TrustPrompt) => !!prompt.title && prompt.title !== "Trust this folder?";

export function useStartupTrust(project: string, invokeFn = invoke, listenFn: TrustListen = listen) {
  const [prompt, setPrompt] = useState<TrustPrompt | null>(null);
  useEffect(() => {
    let alive = true;
    let changed = false;
    setPrompt(null);
    const off = listenFn<TrustEvent>("startup-trust", e => {
      if (!alive || e.payload.project !== project) return;
      changed = true;
      setPrompt(e.payload.prompt);
    });
    void off.then(() => invokeFn<TrustPrompt | null>("startup_trust_prompt", { project }))
      .then(p => { if (alive && !changed) setPrompt(p ?? null); }).catch(() => {});
    return () => { alive = false; void off.then(stop => stop()).catch(() => {}); };
  }, [project, invokeFn, listenFn]);
  return prompt;
}

export function StartupTrust({ prompt, invokeFn = invoke }: { prompt: TrustPrompt; invokeFn?: typeof invoke }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [answered, setAnswered] = useState<boolean | null>(null);
  const model = isChoiceDialog(prompt);
  const kind = prompt.title === "Switch model?" ? "Switch model" : "Permission";
  async function answer(trust: boolean, choice?: number) {
    if (busy || answered !== null) return;
    setBusy(true);
    setError("");
    try {
      await invokeFn("startup_trust_answer", { project: prompt.project, id: prompt.id, ...(model ? { choice } : { trust }) });
      setAnswered(trust);
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }
  return <div role="group" aria-label={!model ? "Folder trust" : kind === "Permission" ? "Tool permission" : "Model switch"} className="flex flex-wrap items-center gap-2 p-3 text-v2-body">
    <span>{prompt.title ?? "Trust this folder?"} {!model && <strong className="break-all">{prompt.folder}</strong>}</span>
    {model && prompt.text && <pre className="m-0 w-full whitespace-pre-wrap break-words text-v2-small">{prompt.text}</pre>}
    {model ? prompt.options?.map((label, choice) => <Button key={choice} aria-label={`${kind}: ${label}`} onClick={() => void answer(true, choice)}
      disabledReason={busy || answered !== null ? "Waiting for Claude Code" : null}>{label}</Button>) : <>
    <Button onClick={() => void answer(true)} disabledReason={busy || answered !== null ? "Waiting for Claude Code" : null}>Trust this folder</Button>
    <Button onClick={() => void answer(false)} disabledReason={busy || answered !== null ? "Waiting for Claude Code" : null}>Don't trust</Button></>}
    {answered !== null && <span role="status">{model ? "Choice sent. Waiting for Claude Code…" : answered ? "Trust sent. Waiting for Claude Code…" : "Folder not trusted. Orchestrator start cancelled."}</span>}
    {error && <span role="alert">{error}</span>}
  </div>;
}

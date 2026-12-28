import { useState } from "react";
import type { TryRow } from "../../../shared/api/needsYou";
import { Avatar, Button, Chip, ProjectTile, seatLabel } from "../../index";
import { ErrorState } from "../../ui/ErrorState";
import { useEscape } from "../../ui/useEscape";
import { ago } from "../../../shared/time";

const ACTIONS = "flex flex-col justify-end gap-2 @min-[22rem]:flex-row [&_button]:whitespace-nowrap";

export function TryDetail({ row, onAnswer, onDefer }: {
  row: TryRow; onAnswer: (row: TryRow, ok: boolean, text: string) => Promise<void>; onDefer: (row: TryRow, undo?: boolean) => Promise<void>;
}) {
  const [wrong, setWrong] = useState(false), [text, setText] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEscape(() => setWrong(false), wrong && !busy);
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError("");
    try { await action(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return <section aria-label="Try detail" className="@container flex min-w-0 flex-1 flex-col bg-[var(--v2-bg)]">
    <header className="flex flex-col gap-2.5 border-b border-[var(--v2-edge)] px-5 pt-4 pb-3">
      <div className="flex items-center gap-2 text-v2-body text-[var(--v2-muted)]"><ProjectTile name={row.project} size={18} />{row.project} · To try · ready {ago(row.ts)}</div>
      <h2 className="m-0 text-v2-title font-semibold leading-[1.35]">{row.detail.what}</h2>
      <div className="flex items-center gap-2 text-v2-body text-[var(--v2-muted)]"><Avatar name={row.from} size={20} />{seatLabel(row.from)}</div>
    </header>
    <div className="flex flex-col gap-4 overflow-y-auto p-3 @min-[22rem]:p-5">
      <div><h3 className="v2-section-label mb-1.5">What to look for</h3><p className="m-0 whitespace-pre-wrap text-v2-base text-[var(--v2-text-2)]">{row.detail.lookFor}</p></div>
      <div><h3 className="v2-section-label mb-1.5">Where</h3><Chip>{row.detail.build || "No location supplied"}</Chip></div>
      <p className="m-0 text-v2-small text-[var(--v2-muted)]">No agent waits for this. After your answer the next one opens.</p>
      {row.deferredUntil ? <div className="flex items-center justify-end gap-3 text-v2-body"><span>Kept for later</span><Button busy={busy} onClick={() => void run(() => onDefer(row, true))}>Undo</Button></div>
        : wrong ? <form onSubmit={e => { e.preventDefault(); if (text.trim()) void run(() => onAnswer(row, false, text.trim())); }} className="flex flex-col gap-2">
          <label htmlFor="try-feedback" className="text-v2-body">What is wrong?</label>
          <textarea id="try-feedback" aria-label="What is wrong?" autoFocus rows={3} value={text} onChange={e => setText(e.target.value)} disabled={busy}
            className="rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel-2)] p-3 text-v2-base" />
          <div className={ACTIONS}><Button disabled={busy} onClick={() => setWrong(false)}>Cancel</Button><Button type="submit" variant="primary" busy={busy} disabled={!text.trim()}>Send feedback</Button></div>
        </form> : <div className={ACTIONS}>
          <Button variant="quiet" disabled={busy} onClick={() => void run(() => onDefer(row))}>Not now</Button>
          <Button disabled={busy} onClick={() => setWrong(true)}>Not right</Button>
          <Button variant="primary" busy={busy} onClick={() => void run(() => onAnswer(row, true, ""))}>It works</Button>
        </div>}
      {error && <ErrorState title="Answer could not be saved" detail={error} />}
    </div>
  </section>;
}

// #14675 (Dispatcher B8): the operator's kill switches and budget-ask decisions. The hub routes
// (POST /dispatcher/control, POST /dispatch/:attemptId/top-ups/:askId/decision) arrive in B6;
// until a ControlClient is supplied every button renders disabled and says why.
import { useState } from "react";

/** B0 PolicySchema.kill. */
export type KillState = { fleet: boolean; projects: string[] };
export type AskCharge = {
  accountId: string; windowId: string; unit: "quotaMillionths" | "usdMicros";
  observedS: number; currentE: number; requestedTotalE: number;
};
/** TDD §5.5 budget_asks row, the fields this surface shows or echoes back as CAS. */
export type BudgetAsk = {
  id: string; project: string; attemptId: string; leaseRevision: number; generation: number;
  accountBindingRevision: string; policyVersion: string; spendEvidenceHash: string;
  charges: AskCharge[]; createdAtMs: number; expiresAtMs: number;
  state: "stopping" | "pending" | "approved" | "stopped" | "expired" | "superseded";
};
export type KillRequest = { scope: "fleet" } | { scope: "project"; project: string };

/** The seam B6 implements. A rejection's message is shown to the operator as is. */
export interface ControlClient {
  setKill(target: KillRequest, on: boolean, reason: string): Promise<void>;
  decideAsk(ask: BudgetAsk, action: "approve" | "stop"): Promise<void>;
}

export const INERT_REASON = "Kill and ask act once the hub's dispatcher routes ship (B6).";

function amount(unit: AskCharge["unit"], v: number): string {
  return unit === "usdMicros" ? `$${(v / 1_000_000).toFixed(2)}` : `${(v / 10_000).toFixed(1)}%`;
}

function minutesLeft(ask: BudgetAsk, nowMs: number): string {
  const m = Math.max(0, Math.ceil((ask.expiresAtMs - nowMs) / 60_000));
  return m === 1 ? "1 min left" : `${m} min left`;
}

type Props = { project: string; kill: KillState; asks: BudgetAsk[]; nowMs: number; client?: ControlClient };

export function DispatchControls({ project, kill, asks, nowMs, client }: Props) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const run = async (key: string, act: (c: ControlClient) => Promise<void>) => {
    if (!client) return;
    setBusy(key); setError("");
    try { await act(client); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(""); }
  };
  const projectKilled = kill.projects.includes(project);
  const inert = !client;
  const btn = "rounded-md border border-[var(--v2-edge)] px-1.5 py-0.5 text-v2-small font-semibold disabled:cursor-not-allowed disabled:opacity-50";
  const pending = asks.filter(a => a.state === "pending" || a.state === "stopping");
  return (
    <section aria-label="Dispatch controls" className="flex flex-col gap-1.5 px-2 py-1.5 text-v2-small">
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className={`${btn} text-[var(--v2-bad)]`} disabled={inert || busy !== ""} title={inert ? INERT_REASON : undefined}
          onClick={() => void run("fleet", c => c.setKill({ scope: "fleet" }, !kill.fleet, "operator toggled fleet kill"))}>
          {kill.fleet ? "Resume fleet admissions" : "Kill fleet"}
        </button>
        {project && (
          <button type="button" className={`${btn} text-[var(--v2-warn)]`} disabled={inert || busy !== ""} title={inert ? INERT_REASON : undefined}
            onClick={() => void run("project", c => c.setKill({ scope: "project", project }, !projectKilled, `operator toggled kill for ${project}`))}>
            {projectKilled ? `Resume ${project}` : `Kill ${project}`}
          </button>
        )}
      </div>
      {(kill.fleet || projectKilled) && (
        <p className="m-0 text-[var(--v2-bad)]">New admissions blocked{kill.fleet ? " fleet-wide" : ` for ${project}`}. Running attempts are stopping; their leases stay held.</p>
      )}
      {pending.length === 0 ? <p className="m-0 text-[var(--v2-muted)]">No budget asks waiting.</p> : pending.map(ask => (
        <div key={ask.id} aria-label={`Budget ask ${ask.id}`} className="rounded-md border border-[var(--v2-edge)] px-1.5 py-1">
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate font-medium text-[var(--v2-text)]">{ask.project} · {ask.attemptId}</span>
            <span className="v2-mono text-[var(--v2-muted)]">{minutesLeft(ask, nowMs)}</span>
          </div>
          {ask.charges.map(c => (
            <div key={`${c.accountId}:${c.windowId}`} className="v2-mono truncate text-[var(--v2-muted)]">
              {c.accountId}: spent {amount(c.unit, c.observedS)}, asks {amount(c.unit, c.currentE)} → {amount(c.unit, c.requestedTotalE)}
            </div>
          ))}
          <div className="mt-1 flex gap-1.5">
            <button type="button" className={`${btn} text-[var(--v2-ok)]`} disabled={inert || busy !== "" || ask.state !== "pending"}
              title={inert ? INERT_REASON : ask.state === "stopping" ? "Waiting for the stop to be proved" : undefined}
              onClick={() => void run(ask.id, c => c.decideAsk(ask, "approve"))}>Approve</button>
            <button type="button" className={btn} disabled={inert || busy !== "" || ask.state !== "pending"} title={inert ? INERT_REASON : undefined}
              onClick={() => void run(ask.id, c => c.decideAsk(ask, "stop"))}>Stop</button>
          </div>
        </div>
      ))}
      {inert && <p className="m-0 text-[var(--v2-muted)]">{INERT_REASON}</p>}
      {error && <p role="alert" className="m-0 text-[var(--v2-bad)]">{error}</p>}
    </section>
  );
}

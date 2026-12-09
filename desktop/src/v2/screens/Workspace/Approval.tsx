// A seat's pending file-edit decision, answerable in place; the same hub holds the Inbox lists (#13987).
// S8 (#14916): the inline approval card on board 35, with S5's shared Open / No-go / Go actions.
import { useState } from "react";
import type { FileHold, HubClient } from "../../../shared/api/client";
import { setOpenIntent } from "../../shell/openIntent";
import { DecisionActions } from "../../ui/DecisionActions";
import { StatusGlyph } from "../../ui/StatusGlyph";

export function Approval({ client, holds, seatName, onDecided }: {
  client: HubClient; holds: FileHold[]; seatName: string; onDecided: () => void;
}) {
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState("");
  if (!holds.length) return null;
  const decide = async (hold: FileHold, status: "go" | "nogo") => {
    setBusy(hold.id);
    setError("");
    try { await client.decideHold(hold, status); onDecided(); }
    catch { setError("The decision could not be saved. Try again."); }
    finally { setBusy(null); }
  };
  return (
    <div className="mx-3 mb-3 flex flex-col gap-2">
      {holds.map(h => (
        <div key={h.id} role="group" aria-label={`${seatName} needs a decision on ${h.file}`} data-approval
          className="flex flex-wrap items-start gap-2.5 rounded-lg border-0 border-l-[3px] border-[var(--v2-warn)] bg-[var(--v2-warn-panel)] px-3 py-[11px]">
          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--v2-warn-soft)]">
            <StatusGlyph status="needs" size={16} />
          </span>
          <div className="min-w-0 flex-[1_1_260px]">
            <div className="font-medium text-[var(--v2-text)]">Allow {seatName} to edit <span className="v2-mono break-all">{h.file}</span>?</div>
            <div className="text-v2-body text-[var(--v2-text-2)]">{h.other}'s claim holds it.</div>
          </div>
          <div className="ml-auto">
            <DecisionActions kind="hold" busy={busy === h.id} disabledReason={busy !== null && busy !== h.id ? "Saving another decision" : null}
              onOpen={() => setOpenIntent(h.project, { kind: "file", path: h.file })}
              onDecline={() => decide(h, "nogo")} onAffirm={() => decide(h, "go")} />
          </div>
        </div>
      ))}
      {error && <div role="alert" className="text-v2-body text-[var(--v2-bad)]">{error}</div>}
    </div>
  );
}

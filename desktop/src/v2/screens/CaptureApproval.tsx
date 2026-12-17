import { useState } from "react";
import type { Card, HubClient } from "../../shared/api/client";
import { refreshTasks } from "../../shared/tasks";
import { captureReleased } from "../shell/capture";
import { Button } from "../ui/Button";

export function CaptureApproval({ client, cards, onApproved }: {
  client: HubClient; cards: Card[]; onApproved?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const approve = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      for (const card of cards) {
        const result = await client.approveCapture(card.id);
        if (!result.already) captureReleased(client, result.project, result.card);
      }
      onApproved?.();
    } catch (reason) { setError(String(reason)); }
    finally {
      setBusy(false);
      void refreshTasks(client).catch(() => {});
    }
  };
  return <>
    <Button variant="primary" busy={busy} busyLabel="Approving…" onClick={() => void approve()}
      title={`Approve ${cards.map(card => "#" + card.id).join(", ")}`}>Approve</Button>
    {error && <p role="alert" className="text-v2-body text-[var(--v2-bad)]">{error}</p>}
  </>;
}

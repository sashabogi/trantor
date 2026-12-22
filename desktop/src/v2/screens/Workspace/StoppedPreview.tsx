import { useState } from "react";
import { RotateCw } from "lucide-react";
import type { HubClient } from "../../../shared/api/client";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/Icon";
import { previewName, previewPort, type SeatPreview } from "./previewStore";
import type { SeatView } from "./seatModel";

export function StoppedPreview({ project, client, preview, owner, message, onRetry }: {
  project: string; client: HubClient; preview: SeatPreview; owner?: SeatView; message?: string; onRetry?: () => void;
}) {
  const [logOpen, setLogOpen] = useState(false);
  const [request, setRequest] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  const port = previewPort(preview);
  const restart = async () => {
    if (!owner || request === "sending" || request === "sent") return;
    setRequest("sending");
    try {
      // Ask the original project session. Never run text recovered from terminal output.
      const peers = (await client.peers()).filter(p => p.session === owner.session);
      if (owner.machine || peers.length !== 1 || !peers[0].online || peers[0].kind === "tool" ||
        peers[0].machine !== owner.target.machine || (peers[0].project && peers[0].project !== project) ||
        !owner.session.endsWith(":" + project) || owner.agent !== preview.seat) {
        setRequest("failed");
        return;
      }
      const result = await client.send(owner.session, `Please restart the dev server you were running on port ${port} and announce its local URL when ready.`, project);
      setRequest(result.ok ? "sent" : "failed");
    } catch { setRequest("failed"); }
  };
  return <section aria-label="Server stopped" className="flex min-h-0 flex-1 flex-col items-center overflow-auto p-4">
    <div className="my-auto flex w-full max-w-sm flex-col gap-3 rounded-xl border border-[var(--v2-edge-2)] bg-[var(--v2-panel)] p-4">
      <h2 className="m-0 text-v2-title font-semibold">Server stopped</h2>
      <p className="m-0 text-v2-body text-[var(--v2-text-2)]">
        {message ?? `The server at ${new URL(preview.url).host} was stopped.`}{preview.exitCode === undefined ? "" : ` It exited with code ${preview.exitCode}.`}
      </p>
      {!message && <span className="v2-mono text-v2-small text-[var(--v2-muted)]">{previewName(preview)} :{port}</span>}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" icon={<Icon icon={RotateCw} size={14} aria-hidden />} title="Ask the owning seat to restart this server"
          busy={request === "sending"} disabled={request === "sent"} disabledReason={!owner ? "The owning session is unavailable." : null}
          onClick={() => void restart()}>Restart</Button>
        {onRetry && <Button onClick={onRetry}>Try again</Button>}
        {!message && <Button aria-expanded={logOpen} onClick={() => setLogOpen(v => !v)}>{logOpen ? "Hide log" : "Show log"}</Button>}
      </div>
      {request === "sent" && <span role="status">Restart requested from {owner?.label}. Waiting for the server.</span>}
      {request === "failed" && <span role="alert">Could not send the restart request. Check the seat and try again.</span>}
      {logOpen && <pre aria-label="Preview log" className="v2-mono m-0 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--v2-sunken)] p-2 text-v2-small">{preview.log || "No terminal output was captured for this server."}</pre>}
    </div>
  </section>;
}

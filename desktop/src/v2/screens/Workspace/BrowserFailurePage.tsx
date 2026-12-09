import { useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Button } from "../../ui/Button";
import { hostOf, type BrowserFailure } from "./browserModel";


export function BrowserFailurePage({ failure, onRetry }: { failure: BrowserFailure; onRetry: () => void }) {
  const [openError, setOpenError] = useState<string | null>(null);
  const open = () => {
    setOpenError(null);
    void openUrl(failure.url).catch((error: Error | string) => setOpenError(error instanceof Error ? error.message : String(error)));
  };
  return <div role="alert" className="flex min-h-64 flex-1 flex-col items-center justify-center gap-3 p-7 text-[var(--v2-text)]">
    <h2 className="m-0 text-v2-title">Can't find {hostOf(failure.url)}</h2>
    <p className="m-0 text-v2-body text-[var(--v2-muted)]">{failure.reason}</p>
    <div className="flex gap-2">
      <Button variant="secondary" onClick={open}>Open in default browser</Button>
      <Button variant="primary" onClick={onRetry}>Retry</Button>
    </div>
    {openError && <p className="m-0 text-v2-body">Could not open the default browser: {openError}</p>}
  </div>;
}

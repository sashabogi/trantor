import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

type RelayPreviewApi = {
  get: () => Promise<boolean>;
  set: (on: boolean) => Promise<boolean>;
};
const relayPreviewApi: RelayPreviewApi = {
  get: () => invoke<boolean>("relay_preview_get"),
  set: on => invoke<boolean>("relay_preview_set", { on }),
};

export function RelayPreview({ api = relayPreviewApi }: { api?: RelayPreviewApi }) {
  const [on, setOn] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    api.get().then(value => { if (alive) setOn(value); })
      .catch(reason => { if (alive) setError(String(reason)); });
    return () => { alive = false; };
  }, [api]);
  const change = async () => {
    setSaving(true);
    setError("");
    try { setOn(await api.set(!on)); }
    catch (reason) { setError(String(reason)); }
    finally { setSaving(false); }
  };
  return (
    <div className="tr-card mt-3 flex items-center gap-4 p-4">
      <div className="min-w-0 flex-1">
        <div id="relay-preview-label" className="text-[13px] font-medium">Share previews and changes with my phone</div>
        <p className="mt-0.5 text-[12px] text-[var(--color-tr-muted)]">
          Share local dev server snapshots and project checkout changes while this app is open. Diff comments use the chat relay.
        </p>
        {error && <p role="alert" className="mt-2 text-[12px] text-[var(--color-tr-fail)]">{error}</p>}
      </div>
      <button type="button" role="switch" aria-labelledby="relay-preview-label" aria-checked={on === true}
        disabled={on === null || saving} onClick={() => void change()}
        className="tr-input shrink-0 disabled:opacity-60">
        {saving ? "Saving…" : on === null ? "Loading…" : on ? "On" : "Off"}
      </button>
    </div>
  );
}

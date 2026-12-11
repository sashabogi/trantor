import { useEffect, useRef, useState } from "react";
import { trantorCliCompatibility, trantorCliUpdate, type TrantorCliCompatibility } from "../../shared/api/client";
import { Button } from "../ui/Button";

const defaultApi = { compatibility: trantorCliCompatibility, update: trantorCliUpdate };

export function TrantorCliBanner({ api = defaultApi }: { api?: typeof defaultApi }) {
  const [compat, setCompat] = useState<TrantorCliCompatibility | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const running = useRef(false);
  useEffect(() => {
    let alive = true;
    void api.compatibility().then(c => { if (alive) setCompat(c); }).catch(() => {});
    return () => { alive = false; };
  }, [api]);
  async function update() {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setOutcome(null);
    try {
      const result = await api.update();
      setCompat(result.compatibility);
      setOutcome({ ok: result.ok, text: result.output });
    } catch (e) {
      setOutcome({ ok: false, text: String(e) });
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  if (!compat || (compat.compatible && !outcome)) return null;
  return (
    <div role={outcome?.ok ? "status" : "alert"} data-trantor-cli-banner
      className="shrink-0 border-b border-[var(--v2-warn-edge)] bg-[var(--v2-warn-soft)] px-4 py-2 text-v2-body">
      <div className="flex items-center gap-3">
        <p className={`m-0 flex-1 ${outcome?.ok ? "text-[var(--v2-ok)]" : "text-[var(--v2-warn)]"}`}>
          {outcome?.ok ? `Trantor CLI ${compat.installed} and plugin updated. Compatibility check passed.` : compat.reason ?? "Trantor plugin update needs attention."}
        </p>
        {!outcome?.ok && <Button onClick={() => void update()} busy={busy} busyLabel="Updating"
          title={`Installs trantor@${compat.minimum}, then updates the Trantor marketplace and plugin`}>
          Update CLI
        </Button>}
        {outcome?.ok && <Button variant="secondary" onClick={() => setOutcome(null)}>Dismiss</Button>}
      </div>
      {outcome && !outcome.ok && <pre className="m-0 mt-1 whitespace-pre-wrap text-[var(--v2-bad)]">{outcome.text}</pre>}
    </div>
  );
}

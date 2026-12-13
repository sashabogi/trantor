import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { trantorCliCompatibility, trantorCliUpdate, type TrantorCliCompatibility } from "../../shared/api/client";
import {
  onTrantorCliCompatibility,
  onTrantorCliCompatibilityFailure,
  publishTrantorCliCompatibility,
  TRANTOR_CLI_RECHECK_INTERVAL_MS,
} from "../../shared/api/trantorCliCompatibility";
import { Button } from "../ui/Button";

export { TRANTOR_CLI_RECHECK_INTERVAL_MS };

const defaultApi = { compatibility: trantorCliCompatibility, update: trantorCliUpdate };

export function TrantorCliBanner({ api = defaultApi }: { api?: typeof defaultApi }) {
  const [compat, setCompat] = useState<TrantorCliCompatibility | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const compatRef = useRef<TrantorCliCompatibility | null>(null);
  const running = useRef(false);

  const applyCompat = useCallback((next: TrantorCliCompatibility) => {
    const prev = compatRef.current;
    compatRef.current = next;
    setCompat(next);
    if (!next.compatible) {
      setOutcome(cur => (cur?.ok ? null : cur));
    } else if (prev && !prev.compatible) {
      setOutcome(cur => (cur?.ok === false ? null : cur));
    }
  }, []);

  useEffect(() => {
    let alive = true;
    let inFlight = false;
    let stopWindowFocus: (() => void) | undefined;

    const unlisten = (stop: () => void) => {
      try {
        void Promise.resolve(stop()).catch(() => {});
      } catch {}
    };

    const check = () => {
      if (!alive || running.current || inFlight) return;
      inFlight = true;
      void (async () => {
        let next: TrantorCliCompatibility | null = null;
        try {
          next = await api.compatibility();
        } catch {
          return;
        } finally {
          inFlight = false;
        }
        if (!alive || !next || running.current) return;
        applyCompat(next);
        if (api.compatibility !== trantorCliCompatibility) publishTrantorCliCompatibility(next);
      })();
    };

    const onReturn = () => {
      if (document.visibilityState === "hidden") return;
      check();
    };

    check();
    const timer = setInterval(check, TRANTOR_CLI_RECHECK_INTERVAL_MS);
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    try {
      void getCurrentWindow().onFocusChanged(({ payload: focused }) => {
        if (focused) check();
      }).then(stop => {
        if (!alive) unlisten(stop);
        else stopWindowFocus = stop;
      }).catch(() => {});
    } catch {}
    const stopCompat = onTrantorCliCompatibility(next => {
      if (alive && !running.current) applyCompat(next);
    });
    const stopFailure = onTrantorCliCompatibilityFailure(check);

    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
      if (stopWindowFocus) unlisten(stopWindowFocus);
      stopCompat();
      stopFailure();
    };
  }, [api, applyCompat]);

  async function update() {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setOutcome(null);
    try {
      const result = await api.update();
      compatRef.current = result.compatibility;
      setCompat(result.compatibility);
      setOutcome({ ok: result.ok, text: result.output });
      if (api.update !== trantorCliUpdate) publishTrantorCliCompatibility(result.compatibility);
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

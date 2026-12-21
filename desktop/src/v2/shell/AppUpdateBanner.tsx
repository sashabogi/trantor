// #14797: a newer Trantor release shows as ONE banner under the title row instead of only a row in
// Settings > General. It reads the shell's one release check (useAppUpdate via useShellData) and
// installs through the same appUpdateInstall the Settings row uses. "Later" hides it for that
// version until the next launch; a newer version brings it back once (monitoring doctrine: no nag).
import { useState } from "react";
import { appUpdateInstall, type AppUpdate } from "../../shared/api/client";
import { Button } from "../ui/Button";
import { WhatsNewSheet } from "./WhatsNew";

const LATER_KEY = "tr.appUpdate.later";

function versionParts(v: string): number[] {
  return v.replace(/^v/, "").split(/[.+-]/).slice(0, 3).map(n => Number.parseInt(n, 10) || 0);
}

/** Is `latest` a strictly newer release than `current`? Compares major.minor.patch numerically. */
export function isNewerVersion(latest: string, current: string): boolean {
  const a = versionParts(latest);
  const b = versionParts(current);
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

/** Is a newer app release waiting? The banner and the Settings dot share this one test. */
export function updatePending(update: AppUpdate | null): update is AppUpdate {
  return !!update?.updateAvailable && isNewerVersion(update.latest, update.current);
}

// Session storage lives as long as the app process, so "Later" lasts until the next launch.
function laterVersion(): string | null {
  try { return sessionStorage.getItem(LATER_KEY); } catch { return null; }
}

function rememberLater(version: string): void {
  try { sessionStorage.setItem(LATER_KEY, version); } catch { /* storage blocked: the state below still hides it */ }
}

export function AppUpdateBanner({ update }: { update: AppUpdate | null }) {
  const [later, setLater] = useState<string | null>(laterVersion);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState("");
  const [notesOpen, setNotesOpen] = useState(false); // #14809: the release's GitHub notes, before installing
  if (!updatePending(update) || later === update.latest) return null;
  const install = () => {
    if (installing) return;
    setInstalling(true);
    setError("");
    // On success the app relaunches and this promise never settles; it only ever rejects.
    appUpdateInstall(update).catch(e => {
      setError(e instanceof Error && e.message ? e.message : String(e));
      setInstalling(false);
    });
  };
  const dismiss = () => { rememberLater(update.latest); setLater(update.latest); };
  return (
    <>
    <div role="status" data-app-update-banner={update.latest}
      className="flex shrink-0 items-center gap-3 border-b border-[var(--v2-accent-edge)] bg-[var(--v2-accent-soft)] px-4 py-2">
      <p className="m-0 min-w-0 flex-1 text-v2-base text-[var(--v2-text)]">
        {installing
          ? `Downloading and installing Trantor v${update.latest}; the app will relaunch from /Applications/Trantor.app.`
          : `Trantor v${update.latest} is available. You have v${update.current}. Installs to /Applications/Trantor.app and relaunches it.`}
        {error && <span role="alert" className="text-[var(--v2-bad)]"> The update did not install: {error}</span>}
      </p>
      {update.notes?.trim() && <Button variant="quiet" onClick={() => setNotesOpen(true)}>What's new</Button>}
      <Button variant="primary" onClick={install} disabledReason={installing ? "Installing" : null} aria-busy={installing || undefined}>
        {installing ? "Installing…" : "Update now"}
      </Button>
      <Button variant="secondary" onClick={dismiss} disabledReason={installing ? "Installing" : null}>Later</Button>
    </div>
    {notesOpen && <WhatsNewSheet title={`What's new in Trantor ${update.latest}`} md={update.notes ?? ""} onClose={() => setNotesOpen(false)} />}
    </>
  );
}

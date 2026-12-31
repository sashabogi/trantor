import type { HubClient } from "../../shared/api/client";
import { LiveSettings } from "./LiveSettings";
import { useLivePreferences } from "./preferences";
import { revealLive } from "./LiveSigns";
export function LiveSettingsPage({ project, browse, client }: { client: HubClient; project: string; browse: () => void }) {
  const prefs = useLivePreferences(client);
  if (!prefs.loaded) return <p>Reading Live settings…</p>;
  if (prefs.error) return <p role="alert">{prefs.error}</p>;
  if (!prefs.supported) return <p>This hub does not have Live yet.</p>;
  return <LiveSettings canManage={prefs.canManage} showAutoPutAway={prefs.autoPutAwaySupported} value={prefs.value} save={prefs.save} browse={() => { revealLive(project); browse(); }} />;
}

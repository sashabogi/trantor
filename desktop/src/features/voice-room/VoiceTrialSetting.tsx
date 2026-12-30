import { ConfigToggle, settingsConfigApi, type SettingsConfigApi } from "../../v2/screens/Settings/ConfigControls";
import { settingLabel } from "../../v2/screens/Settings/settingPlaces";
import { Button } from "../../v2/ui/Button";
import { openRoom, useVoiceTrial, voiceTrialChanged } from "./useVoiceTrial";

/** The side rail and the command search have the room at once, without a restart. */
const api: SettingsConfigApi = { ...settingsConfigApi, configSet: async (key, value) => { const entry = await settingsConfigApi.configSet(key, value); voiceTrialChanged(); return entry; } };
export function VoiceTrialSetting() {
  const on = useVoiceTrial();
  return <ConfigToggle setting="voice.trial" title={settingLabel("voice.trial")} api={api} beside={on && <Button size="sm" onClick={openRoom}>Open the room</Button>} />;
}

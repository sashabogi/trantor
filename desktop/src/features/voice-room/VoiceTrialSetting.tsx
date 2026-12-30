import { ConfigToggle, settingsConfigApi, type SettingsConfigApi } from "../../v2/screens/Settings/ConfigControls";
import { settingLabel } from "../../v2/screens/Settings/settingPlaces";
import { voiceTrialChanged } from "./useVoiceTrial";

/** The command search has the room at once, without a restart. */
const api: SettingsConfigApi = { ...settingsConfigApi, configSet: async (key, value) => { const entry = await settingsConfigApi.configSet(key, value); voiceTrialChanged(); return entry; } };
export const VoiceTrialSetting = () => <ConfigToggle setting="voice.trial" title={settingLabel("voice.trial")} api={api} />;

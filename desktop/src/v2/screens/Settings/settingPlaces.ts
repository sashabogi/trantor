// The pages and search text of the config settings, read from the schema's places.
import { CONFIG_PLACES } from "../../../../../lib/config-places.mjs";

export const settingLabel = (key: string): string => CONFIG_PLACES[key]?.label ?? "";

export const settingsIn = (section: string): string[] =>
  Object.keys(CONFIG_PLACES).filter(key => CONFIG_PLACES[key].section === section);

/** Each key with its label, for search text. */
export const settingText = (...keys: string[]): string => keys.map(key => `${key} ${settingLabel(key)}`).join(" ");

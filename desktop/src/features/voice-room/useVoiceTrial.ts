import { useEffect, useRef, useState } from "react";
import { configGet } from "../../shared/api/config";

const CHANGED = "trantor:voice-trial";
const OPEN = "trantor:open-room";
export const voiceTrialChanged = () => window.dispatchEvent(new Event(CHANGED));

/** The doors, in the side rail and in Settings, ask; VoiceRoomHost opens. */
export const openRoom = () => window.dispatchEvent(new Event(OPEN));
export function useOpenRoom(open: () => void) {
  const latest = useRef(open);
  latest.current = open;
  useEffect(() => { const heard = () => latest.current(); window.addEventListener(OPEN, heard); return () => window.removeEventListener(OPEN, heard); }, []);
}

/** voice.trial, read again when Settings changed it and when the app comes to the front. A lost answer changes nothing, and a CLI that doesn't know the setting means off. */
export function useVoiceTrial(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let alive = true, latest = 0;
    const read = () => {
      const run = ++latest;
      void configGet("voice.trial").then(entry => { if (alive && run === latest) setOn(entry.value === true); }).catch(() => {});
    };
    read();
    for (const name of ["focus", CHANGED]) window.addEventListener(name, read);
    return () => { alive = false; for (const name of ["focus", CHANGED]) window.removeEventListener(name, read); };
  }, []);
  return on;
}

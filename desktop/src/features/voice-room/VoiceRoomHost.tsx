import { lazy, Suspense, useEffect, useState } from "react";
import type { HubClient } from "../../shared/api/client";
import { useRegisterCommands } from "../../v2/shell/commands";
import type { OpenFromRoom } from "./RoomPanels";
import { useOpenRoom, useVoiceTrial } from "./useVoiceTrial";

const VoiceRoom = lazy(() => import("./VoiceRoom").then(module => ({ default: module.VoiceRoom })));

/** The page behind the doors in the side rail and in Settings, and its two rows in the command search while the trial is on. */
export function VoiceRoomHost(props: { client: HubClient; states: Record<string, string>; needsYou: number | null; onOpen: OpenFromRoom }) {
  const trial = useVoiceTrial();
  const [open, setOpen] = useState<"plain" | "speed" | null>(null);
  useOpenRoom(() => { if (trial) setOpen("plain"); });
  // Switched off while it was open: switched on again, it must not open by itself.
  useEffect(() => { if (!trial) setOpen(null); }, [trial]);
  useRegisterCommands(trial ? [
    { id: "voice.room", title: "Open the room", group: "View", aliases: ["voice", "trial"], run: () => setOpen("plain") },
    { id: "voice.room.speed", title: "Open the room with its speed", group: "View", aliases: ["voice", "trial", "fps"], run: () => setOpen("speed") },
  ] : []);
  if (!trial || !open) return null;
  return <Suspense fallback={null}><VoiceRoom {...props} speed={open === "speed"} onOpen={(project, thing) => { setOpen(null); props.onOpen(project, thing); }} onClose={() => setOpen(null)} /></Suspense>;
}

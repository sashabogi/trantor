import { lazy, Suspense, useState } from "react";
import type { HubClient } from "../../shared/api/client";
import { useRegisterCommands } from "../../v2/shell/commands";
import type { OpenFromRoom } from "./RoomPanels";
import { useVoiceTrial } from "./useVoiceTrial";

const VoiceRoom = lazy(() => import("./VoiceRoom").then(module => ({ default: module.VoiceRoom })));

/** Two rows in the command search while the trial is on, and the page they open. */
export function VoiceRoomHost(props: { client: HubClient; states: Record<string, string>; needsYou: number | null; onOpen: OpenFromRoom }) {
  const trial = useVoiceTrial();
  const [open, setOpen] = useState<"plain" | "speed" | null>(null);
  useRegisterCommands(trial ? [
    { id: "voice.room", title: "Open the room", group: "View", aliases: ["voice", "trial"], run: () => setOpen("plain") },
    { id: "voice.room.speed", title: "Open the room with its speed", group: "View", aliases: ["voice", "trial", "fps"], run: () => setOpen("speed") },
  ] : []);
  if (!trial || !open) return null;
  return <Suspense fallback={null}><VoiceRoom {...props} speed={open === "speed"} onOpen={(project, thing) => { setOpen(null); props.onOpen(project, thing); }} onClose={() => setOpen(null)} /></Suspense>;
}

import { useSyncExternalStore } from "react";

/** Below this the room shows fewer things, so that each keeps its size. voice-room.css reads it from data-small. */
const SMALL = "(max-width:1239px),(max-height:769px)";
const subscribe = (changed: () => void) => { const query = window.matchMedia(SMALL); query.addEventListener("change", changed); return () => query.removeEventListener("change", changed); };
export const useSmallWindow = () => useSyncExternalStore(subscribe, () => window.matchMedia(SMALL).matches);

import { useEffect, useState } from "react";

/** False while other windows cover all of Trantor: macOS calls such a window hidden. */
export const inSight = () => document.visibilityState !== "hidden";
/** Tells `changed` each time the window goes out of sight or comes back. */
function watchSight(changed: () => void) {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
}
export function useDocumentVisible() {
  const [visible, set] = useState(inSight);
  useEffect(() => watchSight(() => set(inSight())), []);
  return visible;
}
/** Holds a long read back while nobody can see what it is for. */
export async function whenInSight() {
  while (!inSight()) await new Promise<void>(resolve => { const off = watchSight(() => { off(); resolve(); }); });
}

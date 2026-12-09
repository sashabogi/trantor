import { useEffect, useState } from "react";
import { appUpdateCheck, type AppUpdate } from "../../shared/api/client";

/** #14806: a short interval, since macOS can nap a backgrounded app's long timer. Far under GitHub's 60/h. */
export const CHECK_INTERVAL = 30 * 60 * 1000;
/** Coming back to the window checks again, at most this often. */
export const FOCUS_DEBOUNCE = 10 * 60 * 1000;

export function useAppUpdate(): AppUpdate | null {
  const [update, setUpdate] = useState<AppUpdate | null>(null);
  // #14204: keep release checks running in the v2 shell without mounting the classic shell.
  useEffect(() => {
    let alive = true;
    let last = 0;
    const check = () => {
      last = Date.now();
      void appUpdateCheck().then(next => { if (alive && next) setUpdate(next); });
    };
    const onReturn = () => {
      if (document.visibilityState === "hidden") return;
      if (Date.now() - last >= FOCUS_DEBOUNCE) check();
    };
    check();
    const timer = setInterval(check, CHECK_INTERVAL);
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, []);
  return update;
}

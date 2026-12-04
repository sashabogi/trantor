// Hub events that need a human raise a system notification in the 2.0 shell too. The classic
// shell does this in AppShell, which 2.0 never mounts, so the Notifications switch did nothing
// here until this hook (#14108 drill). Mounted once by the shell, so nothing notifies twice.
import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { HubClient } from "../../shared/api/client";
import { notifyIfWorthIt, notifyOnce } from "../../shared/notify";
import { markDelivered, readLedger, reconcile, saveLedger, type Declared, type PacingSource } from "../dispatcher/alerts";

const OFFLINE_AFTER_MS = 5 * 60 * 1000;
const PEERS_EVERY_MS = 60_000;
/** The hub's forecast advances one sample a minute; reading faster only re-reads the same state. */
export const PACING_EVERY_MS = 60_000;

const NOTHING_DECLARED = (): Declared => ({ fleetKilled: false });

export function useNotifications(
  client: Pick<HubClient, "peers" | "streamEvents">, me: string,
  pacing?: PacingSource, declared: () => Declared = NOTHING_DECLARED,
): void {
  // When each session was last seen: a message to one that has gone quiet becomes the human's notification.
  const lastSeen = useRef(new Map<string, number>());
  useEffect(() => {
    if (!me) return;
    let alive = true;
    const pull = () => client.peers().then(peers => {
      if (!alive) return;
      const seen = new Map<string, number>();
      for (const p of peers) seen.set(p.session, p.online ? Date.now() : (p.lastSeen ?? 0));
      lastSeen.current = seen;
    }).catch(() => {});
    void pull();
    const timer = setInterval(() => void pull(), PEERS_EVERY_MS);
    const isOffline = (session: string) => {
      const seen = lastSeen.current.get(session);
      return seen === undefined || Date.now() - seen > OFFLINE_AFTER_MS;
    };
    invoke("app_log", { line: `notify listening as ${me}` }).catch(() => {});
    const off = client.streamEvents(ev => { void notifyIfWorthIt(ev, me, isOffline); });
    return () => { alive = false; clearInterval(timer); off(); };
  }, [client, me]);
  usePacingAlerts(pacing, declared);
}

/** The app window is in front: visible and holding focus. */
function appFocused(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

/**
 * #14680: reads the hub's pacing state each minute while the app is focused and offers one
 * notification per episode that opened. Regaining focus reads at once; no source means no polling.
 */
function usePacingAlerts(source: PacingSource | undefined, declared: () => Declared): void {
  const declaredRef = useRef(declared);
  declaredRef.current = declared;
  useEffect(() => {
    if (!source) return;
    let alive = true;
    const pull = async () => {
      let report;
      try { report = await source.read(); } catch { return; }
      if (!alive) return;
      const { ledger, notices } = reconcile(readLedger(), report, declaredRef.current(), Date.now());
      saveLedger(ledger);
      for (const n of notices) {
        // Marked before the send resolves so an overlapping read cannot offer it twice.
        saveLedger(markDelivered(readLedger(), n.key, false));
        const ok = await notifyOnce({ title: n.title, body: n.body });
        saveLedger(markDelivered(readLedger(), n.key, ok));
      }
    };
    let timer: ReturnType<typeof setInterval> | null = null;
    const follow = () => {
      if (appFocused() && timer === null) {
        void pull();
        timer = setInterval(() => void pull(), PACING_EVERY_MS);
      } else if (!appFocused() && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    follow();
    window.addEventListener("focus", follow);
    window.addEventListener("blur", follow);
    document.addEventListener("visibilitychange", follow);
    return () => {
      alive = false;
      if (timer !== null) clearInterval(timer);
      window.removeEventListener("focus", follow);
      window.removeEventListener("blur", follow);
      document.removeEventListener("visibilitychange", follow);
    };
  }, [source]);
}

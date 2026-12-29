import { useEffect, useSyncExternalStore } from 'react';
import { setupCheckApi, type SetupSnapshot } from './api';

const KEY = 'trantor.setup.hint';
let report: SetupSnapshot | null = null;
let enabled = true;
let loaded = false;
let pending: Promise<void> | null = null;
let lastRead = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(fn => fn());
export const neededCount = (data: SetupSnapshot | null) => data?.rows.filter(row => row.group === 'needed' && row.state !== 'ok').length ?? 0;
export function lastSetupSnapshot() { return report; }
export function publishSetup(data: SetupSnapshot) { report = data; lastRead = Date.now(); emit(); }
export function setSetupHint(value: boolean) {
  enabled = value;
  try { localStorage.setItem(KEY, String(value)); } catch { /* The in-memory preference still applies. */ }
  emit();
}
function readPreference() {
  if (loaded) return;
  loaded = true;
  try { enabled = localStorage.getItem(KEY) !== 'false'; } catch { /* Default to a quiet hint. */ }
}
export function refreshSetupHint(): Promise<void> {
  if (pending) return pending;
  pending = setupCheckApi.check().then(publishSetup).catch(() => {}).finally(() => { pending = null; });
  return pending;
}
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export function useSetupHint(read = true) {
  readPreference();
  const count = useSyncExternalStore(subscribe, () => enabled ? neededCount(report) : 0);
  const on = useSyncExternalStore(subscribe, () => enabled);
  useEffect(() => {
    if (!read) return;
    // The gear and bottom line share one read. A focus checks once again after five minutes.
    if (Date.now() - lastRead > 300_000) void refreshSetupHint();
    const focus = () => { if (Date.now() - lastRead > 300_000) void refreshSetupHint(); };
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, [read]);
  return { count, enabled: on };
}

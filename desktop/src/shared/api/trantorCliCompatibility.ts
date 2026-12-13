import { useEffect, useRef } from "react";
import type { TrantorCliCompatibility } from "./client";

export const TRANTOR_CLI_RECHECK_INTERVAL_MS = 10 * 60 * 1000;

type CompatibilityListener = (compat: TrantorCliCompatibility) => void;
type FailureListener = () => void;

const compatibilityListeners = new Set<CompatibilityListener>();
const failureListeners = new Set<FailureListener>();

export function isTrantorCliCompatibilityMessage(message: string): boolean {
  const text = message.toLowerCase();
  return text.includes("older than this app needs")
    || (text.includes("trantor cli") && (text.includes("is unavailable") || text.includes("is incompatible")));
}

export function publishTrantorCliCompatibility(compat: TrantorCliCompatibility): void {
  for (const listener of compatibilityListeners) listener(compat);
}

export function reportTrantorCliCompatibilityFailure(): void {
  for (const listener of failureListeners) listener();
}

export function reportIfTrantorCliCompatibilityError(message: string): boolean {
  if (!isTrantorCliCompatibilityMessage(message)) return false;
  reportTrantorCliCompatibilityFailure();
  return true;
}

export function onTrantorCliCompatibility(listener: CompatibilityListener): () => void {
  compatibilityListeners.add(listener);
  return () => { compatibilityListeners.delete(listener); };
}

export function onTrantorCliCompatible(listener: CompatibilityListener): () => void {
  return onTrantorCliCompatibility(compat => {
    if (compat.compatible) listener(compat);
  });
}

export function onTrantorCliCompatibilityFailure(listener: FailureListener): () => void {
  failureListeners.add(listener);
  return () => { failureListeners.delete(listener); };
}

export function useOnTrantorCliCompatible(
  active: boolean,
  onCompatible: () => void | Promise<void>,
): void {
  const stateRef = useRef({ active, onCompatible, running: false });
  stateRef.current.active = active;
  stateRef.current.onCompatible = onCompatible;
  useEffect(() => onTrantorCliCompatible(() => {
    if (!stateRef.current.active || stateRef.current.running) return;
    stateRef.current.running = true;
    void Promise.resolve(stateRef.current.onCompatible()).finally(() => {
      stateRef.current.running = false;
    });
  }), []);
}

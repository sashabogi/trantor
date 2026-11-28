import type { ProviderState } from "./providerStatus";

const STATE_META = {
  connected: { label: "Connected", color: "var(--color-tr-ok)" },
  not_installed: { label: "Not installed", color: "var(--color-tr-muted)" },
  not_logged_in: { label: "Not logged in", color: "var(--color-tr-warn)" },
  expired: { label: "Login expired", color: "var(--color-tr-fail)" },
  over_quota: { label: "Over quota", color: "var(--color-tr-warn)" },
  unknown: { label: "Unknown", color: "var(--color-tr-muted)" },
} as const satisfies Record<ProviderState, { label: string; color: string }>;

export function stateLabel(state: ProviderState): string {
  return STATE_META[state].label;
}

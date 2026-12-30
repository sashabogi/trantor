import type { ProviderState, ProviderStatus } from "./providerStatus";

const STATE_META = {
  connected: { label: "Connected", color: "var(--color-tr-ok)" },
  not_installed: { label: "Not installed", color: "var(--color-tr-muted)" },
  not_logged_in: { label: "Not signed in", color: "var(--color-tr-warn)" },
  expired: { label: "Sign-in expired", color: "var(--color-tr-fail)" },
  over_quota: { label: "Over quota", color: "var(--color-tr-warn)" },
  unknown: { label: "Unknown", color: "var(--color-tr-muted)" },
} as const satisfies Record<ProviderState, { label: string; color: string }>;

export function stateLabel(state: ProviderState): string {
  return STATE_META[state].label;
}

/** The reason in words for a page with buttons: the engine's own names files and commands for a terminal. */
export function stateReason({ state, reason, label, connect, auth, binary }: ProviderStatus): string {
  if (state === "not_installed") return `${(connect === "api-key" && binary.name) || label} isn't installed on this Mac.`;
  if (state === "expired") return "The saved sign-in is no longer accepted. Sign in again.";
  if (state === "not_logged_in") {
    if (connect === "api-key") return auth.present ? "The saved key was not accepted. Paste a new one." : "No key is saved on this Mac.";
    const machines = /signed in on ([^;]+);/.exec(reason)?.[1];
    return `Sign in to use ${label} on this Mac.${machines ? ` It is signed in on ${machines}.` : ""}`;
  }
  const words = reason.replace(/ — run:? .*$/, "");
  // A reason that names a file is for a terminal.
  return /(?:^|[\s(])(?:~|\/[\w.-]+)\/\S/.test(words) ? `What ${label} has left could not be read.` : words;
}

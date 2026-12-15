import { Icon as UIIcon } from "../Icon";
// #14590: the project checkout's CI and release facts, moved here from the removed header band.
// Git stays visible even when the GitHub CLI cannot report CI.
import { Check, LoaderCircle } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ago } from "../../../shared/time";
import { CheckoutRecovery } from "../CheckoutRecovery";
import type { Navigate } from "../../routes";
import { Button } from "../Button";
import { Chip } from "../Chip";
import { useCiStatus, type CiStatus } from "../../shell/ciStatus";

export function CiChip({ status }: { status: CiStatus | null }) {
  if (!status?.hasRemote) return null;
  const ci = status.ci;
  const running = ci?.state === "running";
  const red = ci?.state === "red";
  const label = running ? "CI running" : red ? ci.failing || "CI failed" : ci?.state === "green" ? "CI passed" : "CI unavailable";
  const icon = running ? <UIIcon icon={LoaderCircle} size={12} className="motion-safe:animate-spin" aria-hidden="true" />
    : ci?.state === "green" ? <UIIcon icon={Check} size={12} aria-hidden="true" /> : undefined;
  return (
    <Button variant="quiet" className="min-w-0 !p-0" aria-label={label} title={label}
      disabledReason={ci?.url ? null : "No CI run available"} onClick={() => { if (ci?.url) void openUrl(ci.url); }}>
      <Chip tone={red ? "bad" : "neutral"} icon={icon}><span className="max-w-24 truncate">{red ? label : "CI"}</span></Chip>
    </Button>
  );
}

export function releaseLabel(status: CiStatus | null): string | null {
  const tag = status?.hasRemote ? status.tag : null;
  if (!tag) return null;
  const published = status?.tagPublishedAt ? Date.parse(status.tagPublishedAt) : NaN;
  return `released ${tag}${Number.isFinite(published) ? ` · ${ago(published)}` : ""}`;
}

export function HealthLine({ project, onNavigate }: { project: string; onNavigate?: Navigate }) {
  const status = useCiStatus(project);
  const release = releaseLabel(status);
  const missingCheckout = status?.localCheckout === false;
  if (!missingCheckout && !status?.hasRemote) return null;
  return (
    <div aria-label="Main checkout health" className="flex min-w-0 items-center gap-1.5 pb-1">
      <span className="text-v2-small text-[var(--v2-muted)]">Main</span>
      {missingCheckout
        ? (onNavigate ? <CheckoutRecovery compact project={project} onNavigate={onNavigate} /> : <span className="text-v2-small text-[var(--v2-muted)]">No local checkout</span>)
        : <CiChip status={status} />}
      {release && <span className="v2-mono truncate text-v2-small text-[var(--v2-muted)]" title={release}>{release}</span>}
    </div>
  );
}

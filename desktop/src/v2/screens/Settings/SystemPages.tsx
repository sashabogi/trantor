import { Icon as UIIcon } from "../../ui/Icon";
// Hub, Identity, Phone, Accounts and Agents: the classic panes and probes in 2.0 chrome (#13994).
import { CircleCheck, CircleX, CircleDot } from "lucide-react";
import { ErrorState } from "../../ui/ErrorState";
import { StartCard } from "../Projects/StartCard";
import { useEffect, useState } from "react";
import { HubClient, hubForProject, knownProjects, type AgentCliCompatibility } from "../../../shared/api/client";
import { AccountsPane } from "../../../features/settings/providers/AccountsPane";
import { AgentsPane } from "../../../features/settings/agents/AgentsPane";
import { PairPhone } from "../../../features/settings/PairPhone";
import { RelayPreview } from "../../../features/settings/RelayPreview";
import { RelayChat } from "../../../features/settings/RelayChat";
import { Avatar } from "../../ui/Avatar";
import { Button } from "../../ui/Button";
import { Chip } from "../../ui/Chip";
import { Section } from "../../ui/Section";
import { useAgentCliCompatibility, useAgentCliUpdate, bareVersion } from "../../shell/agentCli";
import { AgentCliSessions } from "../../shell/AgentCliBanner";

import { AccountUsageSettings } from "./OperatorSettings";

type HubRow = { url: string; projects: string[]; ok: boolean | null };

function useHubRows() {
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [rows, setRows] = useState<HubRow[]>([]);
  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    void knownProjects().then(async ps => {
      const byUrl = new Map<string, string[]>();
      for (const p of ps) {
        const u = await hubForProject(p);
        byUrl.set(u, [...(byUrl.get(u) ?? []), p]);
      }
      const next: HubRow[] = [...byUrl.entries()].map(([url, projects]) => ({ url, projects, ok: null }));
      if (!alive) return;
      setRows(next);
      // Reachability is a live fact, so each hub is probed rather than assumed (#13994).
      for (const r of next) {
        new HubClient(r.url).peers()
          .then(() => alive && setRows(cur => cur.map(x => x.url === r.url ? { ...x, ok: true } : x)))
          .catch(() => alive && setRows(cur => cur.map(x => x.url === r.url ? { ...x, ok: false } : x)));
      }
    }).catch(e => { if (alive) setError(String(e)); }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [attempt]);
  return { rows, error, loading, retry: () => setAttempt(n => n + 1) };
}

export function HubPage({ onStartProject }: { onStartProject?: () => void }) {
  const { rows, error, loading, retry } = useHubRows();
  return (
    <Section title="Hub and machines" sub="If you have a remote hub, connect a project with trantor hub set <project> <url>.">
      <div className="flex flex-col gap-2.5">
        {error && <ErrorState title="Hub connections could not be read" detail={error} onRetry={retry} />}
        {loading && <p role="status">Reading hub connections…</p>}
        {rows.map(h => (
          <div key={h.url} className="rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel-2)] p-3">
            <div className="flex items-center gap-2.5">
              <span className="v2-mono text-v2-base">{h.url.replace(/^https?:\/\//, "")}</span>
              <Chip icon={h.ok === null ? <UIIcon icon={CircleDot} size={14} /> : h.ok ? <UIIcon icon={CircleCheck} size={14} /> : <UIIcon icon={CircleX} size={14} />} tone={h.ok === null ? "neutral" : h.ok ? "ok" : "bad"}>{h.ok === null ? "checking" : h.ok ? "reachable" : "unreachable"}</Chip>
              <span className="ml-auto text-v2-small text-[var(--v2-muted)]">{h.url.includes("127.0.0.1") || h.url.includes("localhost") ? "this machine" : "remote"}</span>
            </div>
            {h.ok === false && <ErrorState title="Hub is unreachable" detail="Check the hub connection and try again." action={loading ? undefined : { label: "Retry", onClick: retry }} />}
            <div className="mt-2 flex flex-wrap gap-1.5">{h.projects.map(p => <Chip key={p} mono>{p}</Chip>)}</div>
          </div>
        ))}
        {!loading && !error && !rows.length && <StartCard onStart={onStartProject} />}
      </div>
    </Section>
  );
}

export function IdentityPage({ me }: { me: string }) {
  return (
    <Section title="Identity and keys" sub="Every request this app makes is signed as you.">
      <div className="flex items-center gap-4">
        <Avatar name={me || "?"} size={44} />
        <div className="min-w-0 flex-1">
          <div className="text-v2-base font-medium">{me || "reading identity…"}</div>
          <div className="mt-0.5 text-v2-body text-[var(--v2-muted)]">
            When stored in macOS Keychain, the private key has only a public stub in ~/.agent-bus/keys if that file is present. File-held keys are also supported. The webview never sees the private key. Change the identity with RELAY_OWNER_IDENTITY.
          </div>
        </div>
      </div>
    </Section>
  );
}

export function PhoneCard({ hubBase }: { hubBase: string }) {
  return (
    <Section title="Phone" sub="The companion app enrolls itself from a QR: one invite, single use, ten minutes.">
      <PairPhone hubBase={hubBase} />
      <RelayChat />
      <RelayPreview />
    </Section>
  );
}

export function AccountsPage({ project, query = "" }: { project: string; query?: string }) {
  return <><Section title="Accounts and providers" sub="Provider logins, keys and live connection state. Key storage depends on the provider and machine: Keychain, a file, or no saved key."><AccountsPane project={project} /></Section><AccountUsageSettings query={query} /></>;
}

export function AgentsPage() {
  return <><Section title="Agents and harnesses" sub="Installed agents, the default agent and launch commands."><AgentsPane /></Section><AgentClisCard /></>;
}

// #14030: a quiet list — the banner is the loud surface. Below the minimum shows here too, but
// as words, never a warning; newer than verified is exactly the line it deserves and no more.
// Slice 2: a below-minimum row carries the same Update button, and the sessions still on the old
// binary are listed here too — the app-start half of the picture, as quiet as the rest.
function stateWords(r: AgentCliCompatibility): string {
  switch (r.state) {
    case "ok": return `within the verified range (${r.minimum}–${r.verifiedUpTo})`;
    case "below_minimum": return `older than Trantor needs (${r.minimum})`;
    case "newer_than_verified": return `newer than the verified range (up to ${r.verifiedUpTo})`;
    default: return r.installed ? "version unreadable" : "not installed";
  }
}

function AgentCliRow({ r }: { r: AgentCliCompatibility }) {
  const update = useAgentCliUpdate(r.cli);
  return (
    <div key={r.cli} data-agent-cli={r.cli}
      className="flex flex-wrap items-center gap-2.5 rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel-2)] p-3">
      <span className="text-v2-base font-medium">{r.label}</span>
      <span className="v2-mono text-v2-body text-[var(--v2-muted)]">{r.installed ?? "not found"}</span>
      <span className="ml-auto text-v2-small text-[var(--v2-muted)]">{stateWords(r)}</span>
      <span className="text-v2-small text-[var(--v2-muted)]">Minimum {r.minimum} · Tested {r.minimum}–{r.verifiedUpTo}</span>
      {r.updateCommand && (
        <Button onClick={update.run} disabledReason={update.busy ? "the updater is running" : null} aria-busy={update.busy || undefined}
          title={`Runs ${r.updateCommand}`}>
          {update.busy ? "Updating" : `Update ${r.label}`}
        </Button>
      )}
      {update.result && <span role={update.result.ok ? "status" : "alert"} className="min-w-[180px] max-w-[320px] text-right text-v2-small text-[var(--v2-muted)]"
        title={update.result.output}>
        {update.result.ok
          ? `updated ${bareVersion(update.result.before) ?? "?"} to ${bareVersion(update.result.after) ?? "?"}`
          : "the update did not succeed, see the banner for its output"}
      </span>}
    </div>
  );
}

export function AgentClisCard() {
  const reports = useAgentCliCompatibility();
  return (
    <Section title="Agent CLIs" sub="Each agent CLI's version against the range Trantor has verified.">
      <div className="flex flex-col gap-2.5">
        {reports.map(r => <AgentCliRow key={r.cli} r={r} />)}
        {!reports.length && <p className="m-0 text-v2-base text-[var(--v2-muted)]">Reading installed agent CLIs…</p>}
        {reports.some(r => r.cli === "claude") && <AgentCliSessions cli="claude" />}
      </div>
    </Section>
  );
}

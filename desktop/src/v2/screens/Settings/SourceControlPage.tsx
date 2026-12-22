import { useEffect, useState } from "react";
import type { HubClient, Peer } from "../../../shared/api/client";
import { DialRow } from "./DialRow";
import { Section } from "../../ui/Section";
import { Select } from "../../ui/Select";
import { Toggle } from "../../ui/Toggle";
import { effectivePolicy, isOverride, MODES, POLICY_DEFAULTS, POLICY_ROWS, POLICY_VALUE_LABEL, useGitPolicy, writeGitOverride, type PolicyRow } from "../../gitPolicy";
import { rowMatches } from "./sections";
import { GIT_AI_ORCHESTRATOR, gitAiPeers, readGitAiPreferences, writeGitAiPreferences, type GitAiPreferences } from "../../ui/ScmSidebar/GitAiAction";
import { isHostSession, seatLabel } from "../../ui/identity";
import { useOwnMachineId } from "../../ui/useMachineId";

export type SourceControlClient = Pick<HubClient, "gitPolicy" | "gitPolicyPut"> & Partial<Pick<HubClient, "peers">>;

const MODE_LABEL = { orchestrator: "Orchestrator", mixed: "Mixed", developer: "Developer" } as const;

function AiGitSettings({ client, project, query }: { client: SourceControlClient; project: string; query: string }) {
  const [preferences, setPreferences] = useState<GitAiPreferences>(() => readGitAiPreferences(project));
  const [peers, setPeers] = useState<Peer[]>([]);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const machine = useOwnMachineId();
  useEffect(() => {
    let alive = true;
    setPreferences(readGitAiPreferences(project));
    setFeedback(null);
    setPeers([]);
    setReadError(null);
    if (!client.peers) return () => { alive = false; };
    client.peers().then(rows => { if (alive) { setPeers(gitAiPeers(rows, project)); setReadError(null); } })
      .catch(cause => { if (alive) setReadError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { alive = false; };
  }, [client, project]);
  if (!rowMatches(query, "AI git assistance", "Fix with AI Resolve with AI pre-commit hook conflicts recipient seat orchestrator")) return null;
  const save = (next: GitAiPreferences) => {
    const saved = writeGitAiPreferences(project, next);
    setPreferences(next);
    setFeedback({ ok: saved, text: saved ? "AI git assistance settings saved." : "Could not save AI git assistance settings. Try again." });
  };
  const seats = peers.filter(peer => !isHostSession(peer.session, machine));
  const stale = preferences.target !== GIT_AI_ORCHESTRATOR && !seats.some(peer => peer.session === preferences.target);
  return <Section title="AI git assistance" flush sub="Send a failed commit or a paused merge or rebase to an agent, with the Git details attached.">
    <div className="v2-settings-row flex flex-wrap items-center border-b border-[var(--v2-edge)]">
      <div className="min-w-0 flex-1 text-v2-base leading-[var(--v2-density-leading)]">Show the actions in Source Control and the conflict view.</div>
      <Toggle label="Show Fix and Resolve with AI actions" on={preferences.enabled} onToggle={() => save({ ...preferences, enabled: !preferences.enabled })} />
    </div>
    <div className="v2-settings-row flex flex-wrap items-center">
      <div className="min-w-0 flex-1 text-v2-base leading-[var(--v2-density-leading)]">Default recipient for this project.</div>
      <Select aria-label="Default AI git recipient" value={preferences.target} onChange={event => save({ ...preferences, target: event.target.value })}>
        <option value={GIT_AI_ORCHESTRATOR}>Orchestrator</option>
        {seats.map(peer => <option key={peer.session} value={peer.session}>{seatLabel(peer.session, machine)}</option>)}
        {stale && <option value={preferences.target}>{seatLabel(preferences.target, machine)} (unavailable)</option>}
      </Select>
    </div>
    {readError && <p role="alert" className="px-[14px] pb-3 text-v2-body text-[var(--v2-bad)]">Could not load seats: {readError}</p>}
    {feedback && <p role={feedback.ok ? "status" : "alert"} className={`px-[14px] pb-3 text-v2-body ${feedback.ok ? "text-[var(--v2-ok)]" : "text-[var(--v2-bad)]"}`}>{feedback.text}</p>}
  </Section>;
}

export function SourceControlPage({ client, project, query }: { client: SourceControlClient; project: string; query: string }) {
  const policy = useGitPolicy(project, client);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!project) return <Section title="Project policy">Open a project to edit its source-control policy.</Section>;
  const pick = async (mode: keyof typeof MODE_LABEL, row: PolicyRow, value: string) => {
    const key = `${mode}:${row}`;
    setBusy(key); setSaved(false);
    setError(null);
    try {
      const selected = POLICY_ROWS.find(candidate => candidate.row === row)?.values.find(candidate => candidate === value);
      if (value !== "default" && !selected) throw new Error("Unknown source-control policy value");
      await writeGitOverride(client, project, mode, row, value === "default" ? null : selected ?? null);
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="flex flex-col gap-4">
      <AiGitSettings client={client} project={project} query={query} />
      <p className="m-0 text-v2-base text-[var(--v2-muted)]">
        Each mode starts with the contract default. An override applies only to that mode; Default removes it again.
        The hub stores the policy used by the desktop, CLI and orchestrator.
      </p>
      {policy.source === "defaults" && <div role="alert" className="rounded-lg border border-[var(--v2-warn-edge)] bg-[var(--v2-warn-soft)] px-3 py-2 text-v2-body text-[var(--v2-warn)]">
        The hub policy is unavailable. Strict Developer defaults are shown; overrides cannot be saved until the hub answers.
      </div>}
      {busy && <p role="status">Saving source-control policy…</p>}
      {saved && !busy && <p role="status" className="text-v2-body text-[var(--v2-ok)]">Source-control policy saved.</p>}
      {error && <div role="alert" className="text-v2-base text-[var(--v2-bad)]">{error}</div>}
      {MODES.map(mode => {
        const rows = POLICY_ROWS.filter(row => rowMatches(query, MODE_LABEL[mode], row.label, row.why, "source control landing push integrate override"));
        if (!rows.length) return null;
        return (
          <Section key={mode} title={`${MODE_LABEL[mode]} mode`} flush sub={`Effective policy for ${project}.`}>
            {rows.map(({ row, label, why, values }) => {
              const overridden = isOverride(policy.overrides, row, mode);
              const effective = effectivePolicy({ overrides: policy.overrides, source: policy.source }, mode)[row];
              return (
                <DialRow key={row} label={`${MODE_LABEL[mode]}: ${label}`} why={why}
                  choices={[{ value: "default", label: "Default", title: `Use the ${MODE_LABEL[mode]} default: ${POLICY_VALUE_LABEL[POLICY_DEFAULTS[mode][row]]}` },
                    ...values.map(value => ({ value, label: POLICY_VALUE_LABEL[value] }))]}
                  value={overridden ? policy.overrides[mode]?.[row] ?? "default" : "default"}
                  changed={overridden} busy={busy !== null} blockedNote={policy.source === "defaults" ? "The hub policy is unavailable" : null}
                  provenance={`Effective: ${POLICY_VALUE_LABEL[effective]} · default: ${POLICY_VALUE_LABEL[POLICY_DEFAULTS[mode][row]]} · hub revision ${policy.revision}`}
                  onPick={value => { void pick(mode, row, value); }} />
              );
            })}
          </Section>
        );
      })}
    </div>
  );
}

import { useState } from "react";
import type { HubClient } from "../../../shared/api/client";
import { DialRow } from "./DialRow";
import { Section } from "../../ui/Section";
import { effectivePolicy, isOverride, MODES, POLICY_DEFAULTS, POLICY_ROWS, POLICY_VALUE_LABEL, useGitPolicy, writeGitOverride, type PolicyRow } from "../../gitPolicy";
import { rowMatches } from "./sections";

const MODE_LABEL = { orchestrator: "Orchestrator", mixed: "Mixed", developer: "Developer" } as const;

export function SourceControlPage({ client, project, query }: { client: Pick<HubClient, "gitPolicy" | "gitPolicyPut">; project: string; query: string }) {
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
              const effective = effectivePolicy(policy, mode)[row];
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

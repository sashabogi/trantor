// The per-project switch for checking finished cards (#17851). The hub keeps it, for every machine.
import { useEffect, useState } from "react";
import type { HubClient, SeatChecks as Checks } from "../../../shared/api/client";
import { Section } from "../../ui/Section";
import { DialRow } from "./DialRow";
import { rowMatches } from "./sections";

export const SEAT_CHECKS_WORDS = "checks on finished cards tests failed check send back to the seat rounds";
const CHOICES = [{ value: "off", label: "Off" }, { value: "on", label: "On" }] as const;

const soFar = (c: Checks["counts"]) => `So far: ${c.rounds} rounds, ${c.firstGreen} passed first time, `
  + `${c.fixed} fixed by the seat after a failure, ${c.gaveUp} given up, ${c.notSeat} not the seat's fault.`;

type Props = { client: Pick<HubClient, "seatChecks" | "seatChecksPut">; project: string; query: string };

export function SeatChecks({ client, project, query }: Props) {
  const [checks, setChecks] = useState<Checks | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let alive = true;
    setChecks(null); setError(null); setSaved(false);
    client.seatChecks(project).then(c => { if (alive) setChecks(c); }).catch(e => { if (alive) setError(String(e)); });
    return () => { alive = false; };
  }, [client, project]);
  if (!rowMatches(query, SEAT_CHECKS_WORDS)) return null;
  const pick = (value: string) => {
    setBusy(true); setSaved(false); setError(null);
    client.seatChecksPut(project, value === "on").then(c => { setChecks(c); setSaved(true); })
      .catch(e => setError(String(e))).finally(() => setBusy(false));
  };
  return (
    <Section title="Checks on finished cards" flush sub={`For ${project}, on every machine. Shared with your team.`}>
      {error && <div role="alert" className="px-[14px] pt-3 text-v2-base text-[var(--v2-bad)]">{error}</div>}
      {!checks && !error && <div className="px-[14px] py-3 text-v2-body text-[var(--v2-muted)]">Loads once the hub answers.</div>}
      {saved && <p role="status" className="px-3 text-v2-body text-[var(--v2-ok)]">Saved.</p>}
      {checks && (
        <DialRow label="Run the card's check when a seat finishes"
          why={"If the check fails, the same seat gets the result and tries again, up to three times. After that the card goes to failed "
            + "and the orchestrator hears about it. Only cards with a check are affected. Passing is not a review."}
          choices={CHOICES} value={checks.on ? "on" : "off"} changed={checks.on} busy={busy}
          provenance={soFar(checks.counts)} onPick={pick} />
      )}
    </Section>
  );
}

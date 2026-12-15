// The roster tab: filter pills, seat cards, Add a seat, Machines, Elsewhere (#13992).
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { InteractiveChip } from "../../ui/InteractiveChip";
import { Seg } from "../../ui/Seg";
import { useState } from "react";
import type { HubClient } from "../../../shared/api/client";
import type { Navigate } from "../../index";
import type { Crew } from "../Workspace/useCrew";
import { AddSeat } from "./AddSeat";
import { AgentCard } from "./AgentCard";
import { Elsewhere, Machines, SECTION_LABEL } from "./Machines";
import { applyFilters, chipForVendor, currentCard, levelFor, rosterSort, type Scope, type StateFilter } from "./model";
import type { AgentsData } from "./useAgentsData";
import type { OverseerData } from "./useOverseer";

export type RosterTabProps = { scope: Scope; onScope: (scope: Scope) => void; client: HubClient; project: string; data: AgentsData; ov: OverseerData; crew: Crew; onNavigate: Navigate };

export function RosterTab({ scope, onScope: setScope, client, project, data, ov, crew, onNavigate }: RosterTabProps) {
  const [state, setState] = useState<StateFilter>("all");
  const shown = rosterSort(applyFilters(data.views, scope, project, state));
  const elsewhere = rosterSort(data.views.filter(v => v.project !== project && v.presence !== "offline"));
  const autonomy = ov.status?.autonomy ?? {};
  const toggle = (s: StateFilter) => setState(cur => (cur === s ? "all" : s));
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Seg label="Roster scope" value={scope} onChange={setScope} options={[{ value: "project", label: "This project" }, { value: "all", label: "All projects" }]} />
        <InteractiveChip selected={state === "working"} onClick={() => toggle("working")}>Working</InteractiveChip>
        <InteractiveChip selected={state === "needs-you"} onClick={() => toggle("needs-you")}>Needs you</InteractiveChip>
        <InteractiveChip selected={state === "idle"} onClick={() => toggle("idle")}>Idle</InteractiveChip>
        <span className="flex-1" />
        <span className="text-v2-small text-[var(--v2-muted)]">sorted: needs you, done, working, idle</span>
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-2.5">
        {shown.map(v => (
          <AgentCard key={v.peer.session} client={client} view={v} card={currentCard(v.peer.session, data.cards)}
            plan={chipForVendor(v.vendor, data.balances.report)} level={levelFor(autonomy, v.project)} onNavigate={onNavigate}
            crew={v.project === project ? crew : undefined}
            duty={v.peer.session === ov.status?.dutySession ? { busy: ov.busy, start: ov.startDuty, stop: ov.stopDuty } : undefined} />
        ))}
      </div>
      {shown.length === 0 && <div className="flex flex-col items-center"><EmptyState title={data.views.length ? "No seats match this filter." : "No seats yet"} />{data.views.length > 0 && <Button onClick={() => { setScope("all"); setState("all"); }}>Clear filters</Button>}</div>}
      <AddSeat report={data.balances.report} crew={crew} />
      <div className={SECTION_LABEL}>Machines</div>
      <Machines report={data.machines} views={data.views} />
      {scope === "project" && <>
        <div className={SECTION_LABEL}>Elsewhere · seats in other projects</div>
        <Elsewhere views={elsewhere} />
      </>}
    </div>
  );
}

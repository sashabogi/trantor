import { Icon as UIIcon } from "../../ui/Icon";
// Agents: the roster, the Overseer column, and the harness list, on the 2.0 shell (#13992).
import { useState } from "react";
import { Plus, X } from "lucide-react";
import { Overseer } from "../../../features/overseer/Overseer";
import { AgentsPane } from "../../../features/settings/agents/AgentsPane";
import { seatName } from "../../../features/workspace/paneTargets";
import { Button, IconButton, type ScreenProps } from "../../index";
import { Tabs } from "../../ui/Tabs";
import { ErrorState } from "../../ui/ErrorState";
import { PageHeader } from "../../ui/PageHeader";
import { useCrew } from "../Workspace/useCrew";
import { RosterTab } from "./RosterTab";
import { OverseerColumn } from "./OverseerColumn";
import { SeatPicker } from "./SeatPicker";
import { useFleetPreferences } from "../../shell/fleetPreferences";
import { headerCounts, noticeSeat, type Scope } from "./model";
import { useAgentsData } from "./useAgentsData";
import { useOverseer } from "./useOverseer";

const TABS = [
  { id: "roster", label: "Roster" },
  { id: "overseer", label: "Overseer" },
  { id: "harnesses", label: "Harnesses and models" },
] as const;
type TabId = (typeof TABS)[number]["id"];

function Header({ project, scope, data, crew }: { project: string; scope: Scope; data: ReturnType<typeof useAgentsData>; crew: ReturnType<typeof useCrew> }) {
  const c = headerCounts(scope === "all" ? data.views : data.views.filter(view => view.project === project));
  return (
    <PageHeader title="Agents" subtitle={<>
      {scope === "all" ? "All projects" : project || "no project"} · {c.live} live · {c.working} working
      {c.needsYou > 0 && <> · <span className="text-[var(--v2-warn)]">{c.needsYou} needs you</span></>}
      {c.offline > 0 && <> · {c.offline} offline ({c.offlineNames.join(", ")})</>}
    </>} actions={
      <SeatPicker crew={crew} trigger={p => (
        <Button variant="primary" {...p} icon={<UIIcon icon={Plus} size={14} />}>Add seat</Button>
      )} />
    } />
  );
}

export function AgentsScreen(props: ScreenProps) {
  const [attempt, setAttempt] = useState(0);
  return <AgentsContent key={attempt} {...props} onRetry={() => setAttempt(value => value + 1)} />;
}

function AgentsContent({ client, project, onNavigate, onRetry }: ScreenProps & { onRetry: () => void }) {
  const { allProjectsRoster } = useFleetPreferences();
  const [scope, setScope] = useState<Scope>(() => allProjectsRoster ? "all" : "project");
  const [tab, setTab] = useState<TabId>("roster");
  const data = useAgentsData(client);
  const ov = useOverseer(client);
  const crew = useCrew(project, data.refresh);
  // A notice about a seat on this roster belongs on that seat's card; anything else (a start, a catalog failure) shows here.
  const actor = noticeSeat(crew.notice?.text ?? "");
  const claimed = actor !== "" && data.views.some(v => v.project === project && seatName(v.peer.session) === actor);
  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto px-5 py-4">
      <Header scope={scope} project={project} data={data} crew={crew} />
      <Tabs label="Agents sections" variant="lenses" tabs={TABS} activeId={tab} onSelect={setTab} pane="var(--v2-panel)" />
      {crew.notice && !claimed && (
        <div role="status" className={`flex items-center gap-2 text-v2-body ${crew.notice.failed ? "text-[var(--v2-bad)]" : "text-[var(--v2-muted)]"}`}>
          <span className="min-w-0 flex-1">{crew.notice.text}</span>
          <IconButton label="Dismiss the seat notice" title="Dismiss" size={24} onClick={crew.dismiss}><UIIcon icon={X} size={12} /></IconButton>
        </div>
      )}
      {data.error && <ErrorState title="Agents unavailable" detail={data.error} stale={data.peers !== null} onRetry={onRetry} />}
      {data.peers === null && !data.error && <p role="status" className="m-0 text-v2-base text-[var(--v2-muted)]">Loading roster...</p>}
      {tab === "roster" && data.peers !== null && (
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
          <RosterTab scope={scope} onScope={setScope} client={client} project={project} data={data} ov={ov} crew={crew} onNavigate={onNavigate} />
          <OverseerColumn client={client} project={project} ov={ov} peers={data.peers ?? []} />
        </div>
      )}
      {tab === "overseer" && <Overseer client={client} />}
      {tab === "harnesses" && <AgentsPane />}
    </div>
  );
}

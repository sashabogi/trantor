// SETTINGS (#13994): artboard nav, the Autonomy page in full and classic panes re-skinned elsewhere.
import { useEffect, useMemo, useState } from "react";
import type { ScreenProps } from "../../routes";
import { Button } from "../../ui/Button";
import { AutonomyPage } from "./AutonomyPage";
import { AboutPage, GeneralPage, NotificationsPage } from "./GeneralPages";
import { KeyboardPage } from "./KeyboardPage";
import { AccountsPage, AgentsPage, HubPage, IdentityPage, PhoneCard } from "./SystemPages";
import { PrivacyPage } from "./PrivacyPage";
import { ResourceGuardianPage } from "./ResourceGuardianPage";
import { MachinesPage } from "./MachinesPage";
import { SeatsPage } from "./SeatsPage";
import { SessionsPage } from "./SessionsPage";
import { SettingsNav } from "./SettingsNav";
import { SourceControlPage } from "./SourceControlPage";
import { SECTIONS, filterSections, type SectionId } from "./sections";
import { takeSettingsSection, watchSettingsSection } from "../../shell/settingsIntent";
import { useSettingsData } from "./useSettingsData";

export function SettingsScreen({ client, project, onNavigate, onStartProject }: ScreenProps) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<SectionId>(() => takeSettingsSection() ?? "general");
  // #14204: a page asked for while Settings is already open clears the search so it cannot be hidden.
  useEffect(() => watchSettingsSection(() => {
    const id = takeSettingsSection();
    if (id) { setQuery(""); setActive(id); }
  }), []);
  const data = useSettingsData(project);
  const matches = useMemo(() => {
    const found = filterSections(query);
    const appearance = "appearance vitality calm standard lively density compact comfortable reduce motion animations contrast transparency";
    const q = query.trim().toLowerCase();
    return q && appearance.includes(q) && !found.some(s => s.id === "general") ? SECTIONS.filter(s => s.id === "general" || found.includes(s)) : found;
  }, [query]);
  // A search that hides the open page moves to its first hit so the right pane never shows a stranger.
  useEffect(() => {
    if (matches.length && !matches.some(s => s.id === active)) setActive(matches[0].id);
  }, [matches, active]);
  const def = SECTIONS.find(s => s.id === active);

  return (
    <div className="flex min-h-0 flex-1">
      <SettingsNav sections={matches} active={active} query={query} onQuery={setQuery} onPick={setActive} />
      <div className="min-w-0 flex-1 overflow-auto px-6 py-5">
        <div className="mx-auto flex max-w-[860px] flex-col gap-4">
          <header>
            <div className="text-v2-small text-[var(--v2-muted)]">{def?.group}</div>
            <h2 className="m-0 text-v2-heading font-[650]">{def?.label}</h2>
            <p className="mt-1 text-v2-base text-[var(--v2-muted)]">{def?.desc}</p>
          </header>
          {matches.length ? <Page id={active} props={{ client, project, onStartProject }} data={data} query={query} onNavigate={onNavigate} /> : <p className="text-v2-base text-[var(--v2-muted)]">Try another setting name.</p>}
        </div>
      </div>
    </div>
  );
}

type PageProps = {
  id: SectionId;
  props: Pick<ScreenProps, "client" | "project" | "onStartProject">;
  data: ReturnType<typeof useSettingsData>;
  query: string;
  onNavigate: ScreenProps["onNavigate"];
};

function Page({ id, props, data, query, onNavigate }: PageProps) {
  switch (id) {
    case "general": return <GeneralPage query={query} />;
    case "notifications": return <NotificationsPage query={query} />;
    case "keyboard": return <KeyboardPage query={query} />;
    case "accounts": return <AccountsPage project={props.project || data.projects[0] || ""} query={query} />;
    case "phone": return <PhoneCard hubBase={data.hubBase} />;
    case "agents": return <AgentsPage />;
    case "autonomy": return <AutonomyPage client={props.client} project={props.project} query={query} />;
    case "seats": return <SeatsPage project={props.project} projects={data.projects} query={query} />;
    case "sessions": return <SessionsPage project={props.project} projects={data.projects} query={query} />;
    case "source": return <SourceControlPage client={props.client} project={props.project} query={query} />;
    case "extensions": return (
      <div className="flex items-center gap-3">
        <span className="text-v2-base text-[var(--v2-muted)]">Extensions and tools open as their own screen.</span>
        <Button onClick={() => onNavigate("extensions")}>Open Extensions</Button>
      </div>
    );
    case "machines": return <MachinesPage query={query} />;
    case "hub": return <HubPage onStartProject={props.onStartProject} />;
    case "identity": return <IdentityPage me={data.me} />;
    case "privacy": return <PrivacyPage query={query} />;
    case "guardian": return <ResourceGuardianPage query={query} />;
    case "about": return <AboutPage />;
  }
}

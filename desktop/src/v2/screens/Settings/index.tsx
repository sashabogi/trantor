import { SetupCheck } from "../../../features/setup-check/SetupCheck";
import { useSetupHint } from "../../../features/setup-check/hint";
import { LiveSettingsPage } from "../../../features/live/LiveSettingsPage";
import { ChatPage } from "./ChatPage";
import { GraphPage } from "./GraphPage";
import { LogoPage } from "./LogoPage";
import { SitesPage } from "./SitesPage";
// SETTINGS (#13994): artboard nav, the Autonomy page in full and classic panes re-skinned elsewhere.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ConfigMetadata } from "../../../shared/api/config";
import type { ScreenProps } from "../../routes";
import { Button } from "../../ui/Button";
import { PageHeader } from "../../ui/PageHeader";
import { AutonomyPage } from "./AutonomyPage";
import { settingsConfigApi } from "./ConfigControls";
import { AboutPage, GeneralPage, NotificationsPage } from "./GeneralPages";
import { KeyboardPage } from "./KeyboardPage";
import { AccountsPage, AgentsPage, HubPage, IdentityPage, PhoneCard } from "./SystemPages";
import { PrivacyPage } from "./PrivacyPage";
import { ResourceGuardianPage } from "./ResourceGuardianPage";
import { SavedPromptsPage } from "./SavedPromptsPage";
import { MachinesPage } from "./MachinesPage";
import { SeatsPage } from "./SeatsPage";
import { SessionsPage } from "./SessionsPage";
import { TicketsPage } from "./TicketsPage";
import { SettingsNav } from "./SettingsNav";
import { SourceControlPage } from "./SourceControlPage";
import { SECTIONS, SettingsSchemaContext, filterSections, rowMatches, type SectionId } from "./sections";
import { takeSettingsSection, watchSettingsSection } from "../../shell/settingsIntent";
import { useSettingsData } from "./useSettingsData";
import { useNotReady } from "../../../features/machines/useNotReady";
import { settingLabel } from "./settingPlaces";

function sameConfigKey(schemaKey: string, actual: string): boolean {
  if (!schemaKey.includes("<")) return schemaKey === actual;
  const [prefix, suffix] = schemaKey.split(/<[^>]+>/);
  return actual.startsWith(prefix) && actual.endsWith(suffix);
}

export function SettingsScreen({ client, project, onNavigate, onStartProject }: ScreenProps) {
  const setupHint = useSetupHint();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<SectionId>(() => takeSettingsSection() ?? "general");
  const [picked, setPicked] = useState<{ key?: string }>();
  const [notReady, setNotReady] = useNotReady(active === "machines");
  const [schema, setSchema] = useState<readonly ConfigMetadata[]>([]);
  const page = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true;
    settingsConfigApi.configList().then(config => { if (alive) setSchema(config.schema); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  // #14204: a page asked for while Settings is already open clears the search so it cannot be hidden.
  useEffect(() => watchSettingsSection(() => {
    const id = takeSettingsSection();
    if (id) { setQuery(""); setActive(id); }
  }), []);
  const data = useSettingsData(project);
  const matches = useMemo(() => {
    const found = filterSections(query, schema);
    const appearance = "appearance vitality calm standard lively density compact comfortable reduce motion animations contrast transparency";
    const q = query.trim().toLowerCase();
    return q && appearance.includes(q) && !found.some(s => s.id === "general") ? SECTIONS.filter(s => s.id === "general" || found.includes(s)) : found;
  }, [query, schema]);
  // A search that hides the open page moves to its first hit so the right pane never shows a stranger.
  useEffect(() => {
    if (matches.length && !matches.some(s => s.id === active)) setActive(matches[0].id);
  }, [matches, active]);
  useEffect(() => {
    const root = page.current;
    if (!root || !query.trim() || !matches.some(section => section.id === active)) return;
    let highlighted: HTMLElement | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => highlighted?.classList.remove("rounded-lg", "ring-2", "ring-[var(--v2-accent-solid)]");
    const highlight = () => {
      const controls = [...root.querySelectorAll<HTMLElement>("[data-settings-key]")];
      const registryTarget = controls.find(control => {
        const key = control.getAttribute("data-settings-key") ?? "";
        if (picked?.key) return sameConfigKey(picked.key, key);
        return schema.some(entry => sameConfigKey(entry.key, key) && rowMatches(query, entry.key, settingLabel(entry.key), entry.doc));
      });
      const target = registryTarget ?? (picked?.key ? null : root.querySelector<HTMLElement>("[data-settings-control]")
        ?? root.querySelector<HTMLElement>("input, select, textarea, button"));
      if (!target || target === highlighted) return;
      clear();
      highlighted = target;
      target.scrollIntoView?.({ block: "center", behavior: "smooth" });
      target.classList.add("rounded-lg", "ring-2", "ring-[var(--v2-accent-solid)]");
      clearTimeout(timer);
      timer = setTimeout(clear, 1600);
    };
    highlight();
    const observer = new MutationObserver(highlight);
    observer.observe(root, { childList: true, subtree: true });
    return () => { clearTimeout(timer); observer.disconnect(); clear(); };
  }, [active, query, matches, schema, picked]);
  const def = SECTIONS.find(s => s.id === active);

  return (
    <div className="flex min-h-0 flex-1">
      <SettingsNav sections={matches} active={active} query={query} notReady={notReady} setupMissing={setupHint.count} onQuery={q => { setPicked(undefined); setQuery(q); }} onPick={(id, key) => { setPicked({ key }); setActive(id); }} />
      <div data-settings-content className="v2-settings-content min-w-0 flex-1 overflow-auto">
        <div ref={page} data-settings-page className="v2-settings-page flex max-w-[860px] flex-col">
          {/* Machines draws its own header: a machine's page has its name there instead. */}
          {((active !== "machines" && active !== "setup") || !matches.length) && <PageHeader title={def?.label ?? "Settings"} subtitle={def ? def.desc[0].toUpperCase() + def.desc.slice(1) : ""} />}
          {matches.length ? <SettingsSchemaContext.Provider value={schema}><Page id={active} props={{ client, project, onStartProject }} data={data} query={query} onNavigate={onNavigate} onNotReady={setNotReady} /></SettingsSchemaContext.Provider> : <p className="text-v2-base text-[var(--v2-muted)]">Try another setting name.</p>}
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
  onNotReady: (count: number) => void;
};

function Page({ id, props, data, query, onNavigate, onNotReady }: PageProps) {
  switch (id) {
    case "setup": return <SetupCheck settings />;
    case "live": return <LiveSettingsPage client={props.client} project={props.project} browse={() => onNavigate("workspace", props.project)} />;
    case "chat": return <ChatPage project={props.project} projects={data.projects} />;
    case "sites": return <SitesPage project={props.project} projects={data.projects} />;
    case "general": return <GeneralPage query={query} />;
    case "notifications": return <NotificationsPage query={query} />;
    case "keyboard": return <KeyboardPage query={query} />;
    case "accounts": return <AccountsPage project={props.project || data.projects[0] || ""} query={query} />;
    case "phone": return <PhoneCard hubBase={data.hubBase} />;
    case "prompts": return <SavedPromptsPage />;
    case "agents": return <AgentsPage />;
    case "autonomy": return <AutonomyPage client={props.client} project={props.project} query={query} />;
    case "tickets": return <TicketsPage client={props.client} project={props.project} projects={data.projects} />;
    case "seats": return <SeatsPage project={props.project} projects={data.projects} query={query} />;
    case "sessions": return <SessionsPage project={props.project} projects={data.projects} query={query} />;
    case "source": return <SourceControlPage client={props.client} project={props.project} query={query} />;
    case "logos": return <LogoPage project={props.project} projects={data.projects} />;
    case "graph": return <GraphPage project={props.project} projects={data.projects} />;
    case "extensions": return (
      <div className="flex items-center gap-3">
        <span className="text-v2-base text-[var(--v2-muted)]">Extensions and tools open as their own screen.</span>
        <Button onClick={() => onNavigate("extensions")}>Open Extensions</Button>
      </div>
    );
    case "machines": return <MachinesPage onNotReady={onNotReady} client={props.client} hub={props.client} query={query} project={props.project} projects={data.projects} />;
    case "hub": return <HubPage onStartProject={props.onStartProject} />;
    case "identity": return <IdentityPage me={data.me} />;
    case "privacy": return <PrivacyPage query={query} />;
    case "guardian": return <ResourceGuardianPage query={query} />;
    case "about": return <AboutPage />;
  }
}

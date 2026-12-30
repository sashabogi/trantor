// Trantor 2.0 shell: top bar, left rail, routed main area, plans-and-balances footer (#v2-F).
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { windowProject, opensProjectWindow, openProjectWindow, focusProjectWindow } from "./shell/projectWindow";
import { TrantorCliBanner } from "./shell/TrantorCliBanner";
import { OnboardingFlow, type OnboardingSettingsSection } from "../features/onboarding/OnboardingFlow";
import { ONBOARDING_REOPENED, onboardingApi } from "../features/onboarding/onboardingApi";
import { ONBOARDING_FLOW_VERSION, shouldShowOnboarding, type OnboardingState } from "../features/onboarding/onboardingState";
import { openSettingsAt } from "./shell/settingsIntent";
import { useLocalHub } from "./shell/useLocalHub";
import { modeWasChosen, putGitPolicyMode, useGitPolicy } from "./gitPolicy";
import "./shell/shellAppearance.css";
import "./theme.css";
import { mountAppearance } from "./ui/appearance";
import { setOpenIntent } from "./shell/openIntent";
import type { PaletteScope } from "../features/search/Palette";
import { CommandPalette as Palette } from "./ui/QuickOpen/CommandPalette";
import { openBoardCard } from "./shell/boardIntent";
import { openInboxItem } from "./shell/inboxIntent";
import { openWorkspaceSeat } from "./shell/seatIntent";
import { isLensScreen, screenOf, type FleetScreen, type LensScreen, type Navigate, type Screen, type ScreenProps } from "./routes";
import { MODE_CONFIG, ShellModeContext, saveMode, useShellMode, type Mode } from "./shell/shellMode";
import { fleetScreenOf, initialScreen, projectLensGet, rememberScreen, SCREEN_KEY } from "./shell/screenState";
import { checkpoint } from "./shell/hangRecovery";
import { useCaptureEvents } from "./shell/capture";
import { useShellData } from "./shell/useShellData";
import { useFleetPreferences } from "./shell/fleetPreferences";
import { TopBar } from "./shell/TopBar";
import { ShortcutLayer } from "./shell/ShortcutLayer";
import { keepInputsPlain } from "./shell/plainInputs";
import { AgentCliBanner } from "./shell/AgentCliBanner";
import { AppUpdateBanner, updatePending } from "./shell/AppUpdateBanner";
import { SlowWork } from "./shell/SlowWork";
import { WhatsNewOnUpdate } from "./shell/WhatsNew";
import { Rail } from "./shell/Rail";
import { HubClient, hubForProject } from "../shared/api/client";
import { BottomBar } from "./shell/BottomBar";
import { CardSheet } from "./shell/CardSheet";
import { revealLive } from "../features/live/LiveSigns";
import { VoiceRoomHost } from "../features/voice-room/VoiceRoomHost";
import { JumpPalette } from "./shell/JumpPalette";
import { runSavedPrompt } from "./shell/savedPromptIntent";
import { ProjectFrame, shellProjectStyle } from "./shell/ProjectFrame";
import { AllProjects, ClassicLens, MessagesLens } from "./shell/ClassicLenses";
import { DashboardScreen } from "./screens/Dashboard";
import { WorkspaceScreen } from "./screens/Workspace";
import { BoardScreen } from "./screens/Board";
import { InboxScreen } from "./screens/Inbox";
import { LearningScreen } from "./screens/Learning";
import { UsageScreen } from "./screens/Usage";
import { AgentsScreen } from "./screens/Agents";
import { ExtensionsScreen } from "./screens/Extensions";
import { SettingsScreen } from "./screens/Settings";
import { StartProjectSheet } from "./screens/Projects/StartProjectSheet";
import { WakeLine, WakeNotice } from "./screens/Projects/WakeStatus";
import { useStartProject, type StartProjectDeps } from "./screens/Projects/useStartProject";

/** #14584: the app socket's `app_navigate` verb emits `app://navigate` from Rust; the shell
 * follows it exactly as if the operator had clicked the same place. An unknown screen (Rust
 * validated it, the shell checks again) is ignored, not a crash. */
function useAppNavigate(onNavigate: Navigate, pinnedProject: string | null) {
  useEffect(() => {
    let stopped = false;
    let unlisten: (() => void) | undefined;
    let label = "main";
    try { label = getCurrentWindow().label; } catch { /* browser preview */ }
    void listen<{ screen: string; project?: string }>("app://navigate", ev => {
      if (pinnedProject && ev.payload?.project !== pinnedProject) return;
      const screen = screenOf(ev.payload?.screen ?? "");
      if (screen) onNavigate(screen, ev.payload?.project || undefined);
    }, { target: { kind: "Window", label } }).then(stop => { if (stopped) stop(); else unlisten = stop; });
    return () => { stopped = true; unlisten?.(); };
  }, [onNavigate, pinnedProject]);
}

function FleetScreenView({ screen, props, projects, live, me }: {
  screen: Screen; props: ScreenProps; projects: string[]; live: string[]; me: string;
}): ReactNode {
  switch (screen) {
    case "dashboard": return <DashboardScreen {...props} />;
    case "inbox": return <InboxScreen {...props} />;
    case "messages": return <MessagesLens client={props.client} me={me} />;
    case "agents": return <AgentsScreen {...props} />;
    case "learning": return <LearningScreen {...props} />;
    case "usage": return <UsageScreen {...props} />;
    case "extensions": return <ExtensionsScreen {...props} />;
    case "settings": return <SettingsScreen {...props} />;
    case "projects": return <AllProjects projects={projects} live={live} onNavigate={props.onNavigate} onStartProject={props.onStartProject} onWake={props.wake?.start} />;
    default: return null;
  }
}

export function LensScreenView({ screen, props, me, notice }: { screen: Screen; props: ScreenProps; me: string; notice?: ReactNode }): ReactNode {
  if (!isLensScreen(screen)) return null;
  if (!props.project) {
    return (
      <div className="px-5 py-6">
        <h2 className="m-0 text-v2-title font-semibold">No projects yet.</h2>
        <p className="mt-1 text-v2-base text-[var(--v2-muted)]">Create a repo or open one you already have.</p>
        {props.onStartProject && (
          <button type="button" onClick={props.onStartProject}
            className="mt-3 rounded-lg border-0 bg-[var(--v2-accent)] px-4 py-2 text-v2-base font-semibold text-[var(--v2-ink)]">
            Start a project
          </button>
        )}
      </div>
    );
  }
  const body = screen === "workspace" ? <WorkspaceScreen {...props} />
    : screen === "board" ? <BoardScreen {...props} />
    : <ClassicLens client={props.client} project={props.project} me={me} lens={screen} onNavigate={props.onNavigate} />;
  return <ProjectFrame client={props.client} project={props.project} lens={screen} onNavigate={props.onNavigate} notice={screen === "workspace" ? notice : undefined}>{body}</ProjectFrame>;
}

/** The first-run gate and the CLI banner, the way the classic shell mounts them (#14322). */
function useOnboardingGate() {
  const [state, setState] = useState<OnboardingState | null>(null);
  const [forced, setForced] = useState(false);
  useEffect(() => {
    const read = () => { onboardingApi.get().then(setState).catch(() => {}); };
    read();
    // "Show onboarding again" in Settings reopens it from disk and says so with this event.
    const reopened = () => { onboardingApi.get().then(next => { setState(next); setForced(true); }).catch(() => {}); };
    window.addEventListener(ONBOARDING_REOPENED, reopened);
    return () => window.removeEventListener(ONBOARDING_REOPENED, reopened);
  }, []);
  const open = useCallback(() => {
    setState({ flowVersion: ONBOARDING_FLOW_VERSION, closedAt: null, lastCompletedStep: null });
    setForced(true);
  }, []);
  const close = useCallback(() => {
    setState(cur => cur && { ...cur, flowVersion: ONBOARDING_FLOW_VERSION, closedAt: Date.now() });
    setForced(false);
  }, []);
  return { state, show: shouldShowOnboarding(state), forced, open, close };
}

export function ShellV2({ startDeps, recovery }: {
  startDeps?: StartProjectDeps; recovery?: { project: string; screen: Screen } | null;
} = {}) {
  const [pinnedProject] = useState(windowProject);
  const data = useShellData(pinnedProject);
  const [windowError, setWindowError] = useState<string | null>(null);
  const localHub = useLocalHub();
  const onboarding = useOnboardingGate();
  const { setActive, decisionsFor } = data;
  const [screen, setScreen] = useState<Screen>(pinnedProject ? recovery?.screen ?? "workspace" : "dashboard");
  const navigation = useRef(0);
  const openWindow = useCallback((project: string) => {
    const request = ++navigation.current;
    setWindowError(null);
    void openProjectWindow(project).then(() => {
      if (request === navigation.current && !pinnedProject && project === data.active) setScreen("dashboard");
    }).catch(error => setWindowError(`Could not open ${project}: ${String(error)}`));
  }, [pinnedProject, data.active]);
  useEffect(() => {
    if (pinnedProject) return;
    const off = listen<string>("app://project-window-opened", event => {
      if (event.payload === data.active) setScreen(current => isLensScreen(current) ? "dashboard" : current);
    }, { target: { kind: "Window", label: "main" } });
    return () => { void off.then(stop => stop()); };
  }, [pinnedProject, data.active]);
  // #14513: reopen where the operator left it — the last fleet screen, else the active
  // project's remembered lens — once the project list settles, so a stale saved project
  // never lends its lens. Screen stays "dashboard" until then.
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    if (pinnedProject || restored || !data.projects.length) return;
    let alive = true;
    const apply = (lens: LensScreen | null) => {
      if (!alive) return;
      setRestored(true);
      let fleet: FleetScreen | null = null;
      try { fleet = fleetScreenOf(localStorage.getItem(SCREEN_KEY)); } catch { /* storage blocked */ }
      const next = recovery?.project === data.active ? recovery.screen : initialScreen(fleet, lens, data.active);
      setScreen(cur => (cur === "dashboard" ? next : cur));
    };
    if (!data.active) { apply(null); return; }
    void projectLensGet(data.active).then(apply);
    return () => { alive = false; };
  }, [restored, data.projects.length, data.active, pinnedProject, recovery]);
  useEffect(() => {
    if (restored || pinnedProject) checkpoint(data.active, screen);
  }, [restored, pinnedProject, data.active, screen]);
  const { adaptTopBar, projectsInNewWindows } = useFleetPreferences();
  const projectControls = isLensScreen(screen) || !adaptTopBar;
  const localMode = useShellMode();
  const gitPolicy = useGitPolicy(data.active, data.client);
  // #17722: the strict policy used until the hub answers is Developer's. It guards git, and must not
  // pick the layout: a project being opened or started keeps the mode already on screen.
  const [startingProject, setStartingProject] = useState<string | null>(null);
  const mode = data.active && data.active === startingProject ? "orchestrator"
    : data.active && modeWasChosen(gitPolicy) ? gitPolicy.mode : localMode;
  useEffect(() => {
    if (data.active && modeWasChosen(gitPolicy)) saveMode(gitPolicy.mode);
  }, [data.active, gitPolicy]);
  const landing = MODE_CONFIG[mode].landing;
  const [palette, setPalette] = useState<PaletteScope | null>(null);
  const [jumpOpen, setJumpOpen] = useState(false);
  const onNavigate: Navigate = useCallback((next, project) => {
    const request = ++navigation.current;
    if (project && opensProjectWindow(pinnedProject, project, projectsInNewWindows)) { openWindow(project); return; }
    const apply = (hub = "") => {
      if (request !== navigation.current) return;
      if (project && !pinnedProject) setActive(project, hub);
      if (!pinnedProject) rememberScreen(next, project ?? data.active);
      setScreen(next);
    };
    if (!pinnedProject && project) {
      // Commit the project and its route together. A transient local client resets every inbox.
      void Promise.all([focusProjectWindow(project), hubForProject(project).catch(() => "")])
        .then(([focused, hub]) => { if (!focused) apply(hub); })
        .catch(error => setWindowError(`Could not open ${project}: ${String(error)}`));
    } else apply();
  }, [setActive, data.active, pinnedProject, projectsInNewWindows, openWindow]);
  const focusWorkspaceSeat = useCallback((project: string, seat: string) => {
    if (project && seat) openWorkspaceSeat(project, seat);
    onNavigate("workspace", project || undefined);
  }, [onNavigate]);
  // #14619: a mode rearranges the Workspace and never navigates; on another page it is only recorded,
  // so a review elsewhere is not pulled away. Both modes land on the Workspace when a project opens.
  // #14731: every switch also PUTs the mode to the hub's git-policy route for the CLI and runner.
  const onMode = (next: Mode) => {
    if (MODE_CONFIG[next].unavailable) return;
    // Re-read even a selected choice: another client may have changed the hub since our last refresh.
    // A project the hub does not know keeps no mode there, so this Mac's choice has to change.
    if (!data.active || !modeWasChosen(gitPolicy)) saveMode(next);
    if (data.active) void putGitPolicyMode(data.client, data.active, next);
  };
  const { close: closeOnboardingGate } = onboarding;
  const closeOnboarding = useCallback((targetProject?: string) => {
    closeOnboardingGate();
    const target = targetProject || data.active || data.projects[0] || "";
    if (target) onNavigate("workspace", target);
  }, [closeOnboardingGate, data.active, data.projects, onNavigate]);
  const openOnboardingSettings = useCallback((section: OnboardingSettingsSection) => {
    closeOnboardingGate();
    openSettingsAt(section);
    onNavigate("settings");
  }, [closeOnboardingGate, onNavigate]);
  const togglePalette = useCallback(() => {
    setJumpOpen(false);
    setPalette(cur => (cur ? null : projectControls && data.active ? { kind: "project", project: data.active } : { kind: "global" }));
  }, [data.active, projectControls]);
  const toggleJump = useCallback(() => {
    setPalette(null);
    setJumpOpen(cur => !cur);
  }, []);
  useEffect(() => mountAppearance(), []);
  useAppNavigate(onNavigate, pinnedProject);
  const start = useStartProject({ addProject: data.addProject, onNavigate, deps: startDeps });
  // #14271: one wake path for the Start buttons and the chat panel; it also makes the project active and opens its Workspace.
  useCaptureEvents(data.client, data.addProject, pinnedProject ? undefined : start.retry, setWindowError);
  // #17722: starting shows the orchestrator, so it also switches the project to Orchestrator mode.
  const wakeProject = useCallback((project: string) => {
    void start.retry(project);
    setStartingProject(project);
    saveMode("orchestrator");
    onNavigate("workspace", project);
    void hubForProject(project).then(hub => putGitPolicyMode(new HubClient(hub), project, "orchestrator"))
      .catch(() => {}).finally(() => setStartingProject(current => current === project ? null : current));
  }, [start, onNavigate]);
  const wake = { wakes: start.wakes, start: wakeProject, bringIn: (project: string) => void start.bringIn(project) };
  const props: ScreenProps = { client: data.client, project: data.active, onNavigate, onStartProject: start.startProject, wake, orchestratorLive: data.live.includes(data.active) };
  const notice = data.active ? (
    <WakeLine project={data.active} state={start.wakes.get(data.active)} startedAt={start.wakeStarts.get(data.active)}
      hint={start.planHint === data.active} onRetry={p => void start.retry(p)} onDismiss={start.dismissWake}
      onDismissHint={start.dismissHint} onNavigate={onNavigate} />
  ) : null;
  useEffect(() => keepInputsPlain(document.body), []);
  return (
    <ShellModeContext.Provider value={mode}>
    <div className="v2-root v2-shell flex flex-col" style={shellProjectStyle(data.active)} {...start.rootProps}>
      <TopBar projectControls={projectControls} projects={data.projects} project={data.active} onProject={p => onNavigate(isLensScreen(screen) ? screen : landing, p)}
        mode={mode} policy={gitPolicy} onMode={onMode}
        onSearch={() => { setJumpOpen(false); setPalette(projectControls && data.active ? { kind: "project", project: data.active } : { kind: "global" }); }}
        needsYou={data.needsYou} me={data.me} onNavigate={onNavigate} onStartProject={start.startProject}
        notice={<WakeNotice wakes={start.wakes} wakeStarts={start.wakeStarts} activeProject={data.active} />}
        updateVersion={updatePending(data.update) ? data.update.latest : null} />
      {windowError && <p role="alert" className="m-0 px-4 py-2 text-v2-body">{windowError}</p>}
      <SlowWork />
      <AppUpdateBanner update={data.update} />
      <WhatsNewOnUpdate />
      <TrantorCliBanner />
      <AgentCliBanner />
      <div className="flex min-h-0 flex-1">
        <Rail client={data.client} pinnedProject={pinnedProject} onOpenWindow={openWindow} screen={screen} project={data.active} projects={data.projects} live={data.live} activeAt={data.activeAt} states={data.states} retries={data.retries} needsYou={data.needsYou} update={data.update} onNavigate={onNavigate} onWake={wakeProject} decisionsFor={decisionsFor} />
        <main data-screen={screen} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
          {isLensScreen(screen)
            ? <LensScreenView screen={screen} props={props} me={data.me} notice={notice} />
            : <FleetScreenView screen={screen} props={props} projects={data.projects} live={data.live} me={data.me} />}
        </main>
      </div>
      <BottomBar client={data.client} onOpenUsage={() => onNavigate("usage")} localHub={localHub} onSetup={onboarding.open} onOpenSetup={() => { openSettingsAt("setup"); onNavigate("settings"); }}
        orchestratorStates={data.states} onFocusSeat={focusWorkspaceSeat}
        onOpenInbox={key => { openInboxItem(key); onNavigate("inbox"); }} />
      {start.open && (
        <StartProjectSheet devRoot={start.devRoot} deps={start.deps} onClose={start.close} onMade={start.onMade} onCreated={start.onCreated} />
      )}
      {palette && (
        <Palette scope={palette} activeProject={data.active} projects={data.projects}
          searchProjects={palette.kind === "project" ? [palette.project] : data.projects}
          client={data.client} openProjects={[...new Set([data.active, ...data.live].filter(Boolean))]} live={data.live}
          onClose={() => setPalette(null)}
          onOpenFile={(p, path) => { setOpenIntent(p, { kind: "file", path }); onNavigate("workspace", p); }}
          onJumpProject={p => { setPalette(null); onNavigate(landing, p); }}
          onJumpSeat={(p, seat) => { setPalette(null); focusWorkspaceSeat(p, seat); }}
          onOpenCard={(p, id) => { setPalette(null); openBoardCard(p, id); onNavigate("board", p); }} />
      )}
      {jumpOpen && (
        <JumpPalette
          client={data.client}
          orchestratorStates={data.states}
          activeProject={data.active}
          onJump={row => { if (row.project) onNavigate("workspace", row.project); }}
          onRunPrompt={prompt => { runSavedPrompt(data.active, prompt); onNavigate("workspace", data.active); }}
          onClose={() => setJumpOpen(false)}
        />
      )}
      {onboarding.show && (
        <OnboardingFlow
          me={data.me}
          project={data.active || data.projects[0] || ""}
          state={onboarding.state}
          forced={onboarding.forced}
          onCliInstalled={localHub.retry}
          onProjectMade={data.addProject}
          onOpenSettings={openOnboardingSettings}
          onClose={closeOnboarding}
        />
      )}
      <CardSheet client={data.client} />
      <VoiceRoomHost client={data.client} states={data.states} needsYou={data.needsYouKnown ? data.needsYou : null}
        onOpen={(project, thing) => { if (thing) revealLive(project, thing); onNavigate("workspace", project); }} />
      <ShortcutLayer project={data.active} screen={screen} mode={mode} onMode={onMode} onNavigate={onNavigate} onSearch={togglePalette} onJump={toggleJump} />
    </div>
    </ShellModeContext.Provider>
  );
}

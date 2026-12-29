import { Icon as UIIcon } from "../../v2/ui/Icon";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowUpRight, CheckCircle2, ChevronLeft, ChevronRight, Sparkles } from "lucide-react";
import { onboardingApi, type OnboardingApi } from "./onboardingApi";
import {
  AUTONOMY_DEFAULTS,
  isAutonomyStepSatisfied,
  isIdentityStepSatisfied,
  isProjectStepSatisfied,
  isProvidersStepSatisfied,
  isReturningOnboarding,
  isSetupStepSatisfied,
  resumeStepIndex,
  stepsForOnboarding,
  type AutonomyResolved,
  type OnboardingState,
  type OnboardingStep,
} from "./onboardingState";
import { AccountsPane } from "../settings/providers/AccountsPane";
import { providerAccountsApi, type ProviderAccountsApi, type ProviderStatus } from "../settings/providers/providerStatus";
import { Autonomy, realAutonomyDialApi, type AutonomyDialApi } from "../settings/Autonomy";
import { GenesisSheet } from "../genesis/GenesisSheet";
import { WizardFrame } from "./WizardFrame";
import { setupCheckApi, type SetupCheckApi, type SetupSnapshot } from "../setup-check/api";
import { neededCount } from "../setup-check/hint";
import { SetupStep } from "./SetupStep";
import { setupApi as realSetupApi, type SetupApi, type SetupReport } from "../../shared/api/client";

export type OnboardingSettingsSection = "machines" | "phone";

export type OnboardingFlowDeps = {
  api: OnboardingApi;
  providerApi: ProviderAccountsApi;
  knownProjects: () => Promise<string[]>;
  autonomyResolved: (project: string | null) => Promise<AutonomyResolved>;
  devRoot: () => Promise<string>;
  setupApi: SetupApi;
  setupCheckApi?: SetupCheckApi;
  autonomyDialApi: AutonomyDialApi;
};

const DEFAULT_ONBOARDING_DEPS: OnboardingFlowDeps = {
  api: onboardingApi,
  providerApi: providerAccountsApi,
  knownProjects: () => invoke<string[]>("known_projects"),
  autonomyResolved: async project => {
    const raw = await invoke<string>("autonomy_get", { project });
    const parsed: { resolved: AutonomyResolved } = JSON.parse(raw);
    return parsed.resolved;
  },
  devRoot: () => invoke<string>("project_dev_root"),
  setupApi: realSetupApi,
  setupCheckApi,
  autonomyDialApi: realAutonomyDialApi,
};

function DoneBanner({ children }: { children: string }) {
  return (
    <div className="tr-card mt-3 flex items-center gap-2 px-4 py-3 text-[12.5px] text-tr-ok">
      <UIIcon icon={CheckCircle2} size={16} className="shrink-0" /> {children}
    </div>
  );
}

type CopyItem = { title: string; body: string };

function CopyCard({ heading, intro, items }: { heading?: string; intro?: string; items: readonly CopyItem[] }) {
  return (
    <div className="tr-card px-4 py-3.5">
      {heading && <div className="text-[13px] font-semibold">{heading}</div>}
      {intro && <p className="mt-1 text-[12px] leading-relaxed text-[var(--color-tr-muted)]">{intro}</p>}
      <dl className={`m-0 flex flex-col gap-2.5 ${heading || intro ? "mt-3" : ""}`}>
        {items.map(item => (
          <div key={item.title}>
            <dt className="text-[12.5px] font-medium">{item.title}</dt>
            <dd className="m-0 mt-0.5 text-[12px] leading-relaxed text-[var(--color-tr-muted)]">{item.body}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

const STEP_COPY = {
  welcome: {
    title: "Welcome",
    sub: "What Trantor is and how the pieces fit together.",
  },
  setup: {
    title: "Check your setup",
    sub: "This is what Trantor found. Nothing changes until you click.",
  },
  providers: {
    title: "Connect providers",
    sub: "You need at least one connected provider to run sessions and build with a crew.",
  },
  crew: {
    title: "How the crew works",
    sub: "Roles, cards, isolated worktrees and the working agreements every seat follows.",
  },
  machines: {
    title: "Machines, hub and phone",
    sub: "Your identity, local and shared hubs, remote seats and optional phone pairing.",
  },
  "autonomy-modes": {
    title: "Autonomy and git modes",
    sub: "What Trantor does without asking, and who may land or push in each mode.",
  },
  tour: {
    title: "Tour",
    sub: "Where each screen lives, plus handoffs and updates.",
  },
  project: {
    title: "Start a project",
    sub: "Create a repository, open an existing folder or pick a project to open in Workspace.",
  },
} satisfies Record<OnboardingStep, { title: string; sub: string }>;

const WELCOME_ITEMS: readonly CopyItem[] = [
  {
    title: "One board",
    body: "Tasks live as cards with clear statuses, acceptance checklists and verification drills.",
  },
  {
    title: "One bus",
    body: "The orchestrator, crew seats and you share direct messages, questions and approvals through one hub.",
  },
  {
    title: "One record",
    body: "Card notes, commits, handoffs and lessons stay attached to the project instead of disappearing in terminal scrollback.",
  },
  {
    title: "Costs and quotas",
    body: "Provider plan meters, balances and per-agent turn history are tracked together in Usage and costs.",
  },
];

const CREW_FLOW_ITEMS: readonly CopyItem[] = [
  {
    title: "Orchestrator and seats",
    body: "You talk to the project orchestrator in Chat. It breaks work into cards, dispatches contracts to crew seats running in parallel and integrates their finished commits.",
  },
  {
    title: "Cards and contracts",
    body: "Each card carries a status, acceptance checklist and drill. A contract sends a card and base commit to a seat over the bus.",
  },
  {
    title: "Isolated worktrees",
    body: "Each seat works on its own seat/<name> branch inside an isolated git worktree so parallel work does not overwrite your checkout.",
  },
  {
    title: "Testing, evidence and drills",
    body: "A seat runs its own tests, records the verified commit on the card and stops at testing. The orchestrator integrates the work, runs the drill on the built result and moves the card to done.",
  },
];

const WORKING_AGREEMENTS: readonly CopyItem[] = [
  {
    title: "One card, one branch",
    body: "A seat works on seat/<name> in its own worktree, never on main.",
  },
  {
    title: "The drill is the gate",
    body: "Done is refused until the drill has run on the built artifact and its result is on the card.",
  },
  {
    title: "Red blocks merge",
    body: "A failing test suite blocks merge.",
  },
  {
    title: "Map the blast radius first",
    body: "Seats list callers before a rename, move or delete.",
  },
  {
    title: "Seats never touch your live surfaces",
    body: "No app launches, provider logins or crew start and stop commands from a seat.",
  },
  {
    title: "Turn ends with a commit",
    body: "Work is committed on the seat branch before moving to testing.",
  },
];

const GIT_MODE_ITEMS: readonly CopyItem[] = [
  {
    title: "Orchestrator",
    body: "Crew-first layout. By default, landing seat work and trantor integrate run automatically, and pushing follows your Autonomy push dial.",
  },
  {
    title: "Mixed",
    body: "Code layout with hunk-by-hunk review for each seat. By default, landing and integration wait for your review, and every push requires your click.",
  },
  {
    title: "Developer",
    body: "Code-first layout for editing your own checkout. By default, landing, integration and pushing all require your click.",
  },
];

const TOUR_PROJECT_ITEMS: readonly CopyItem[] = [
  {
    title: "Workspace",
    body: "The main project view with orchestrator chat, seat tabs, live seat terminals, an embedded preview browser and the code sidebar for files, diffs and commits.",
  },
  {
    title: "Board",
    body: "Kanban lanes, list, dependency and seat views for cards, checklists, notes and drills. Graph, Feed and Bus lenses sit beside Workspace and Board.",
  },
];

const TOUR_FLEET_ITEMS: readonly CopyItem[] = [
  {
    title: "Inbox",
    body: "Items waiting on a human decision, including questions, permission proposals and file holds.",
  },
  {
    title: "Agents",
    body: "Live seat roster across projects, adding or swapping seats, the Overseer tab and installed harnesses.",
  },
  {
    title: "Usage and costs",
    body: "Provider plan meters, turn counts, spend and CSV export, also summarized in the bottom bar.",
  },
  {
    title: "Extensions",
    body: "Browse Open VSX extensions and inspect installed MCP tools, skills, plugins and model providers.",
  },
  {
    title: "Settings",
    body: "Opened from the top bar for General, Accounts and providers, Phone, Agents and harnesses, Autonomy and permissions, Source control, Hub, Machines and Identity.",
  },
];

const TOUR_OPS_ITEMS: readonly CopyItem[] = [
  {
    title: "Handoffs",
    body: "When a session approaches its context limit, Trantor writes a handoff summary so a fresh session can take over cleanly. Recent handoffs appear on the Dashboard.",
  },
  {
    title: "Updates",
    body: "The app checks GitHub releases and shows an update banner (and Settings under General) to install and relaunch. When the trantor CLI or plugin falls behind, the Update CLI banner updates it in place.",
  },
];

type SatisfiedMap = Partial<Record<OnboardingStep, boolean>>;

export function OnboardingFlow({
  me,
  project,
  state: initialState,
  onClose,
  onOpenSettings,
  onProjectMade,
  forced = false,
  onCliInstalled,
  deps = DEFAULT_ONBOARDING_DEPS,
}: {
  me: string;
  project: string;
  state?: OnboardingState | null;
  onClose: (project?: string) => void;
  onOpenSettings?: (section: OnboardingSettingsSection) => void;
  onProjectMade?: (project: string) => void;
  forced?: boolean;
  onCliInstalled?: () => void;
  deps?: OnboardingFlowDeps;
}) {
  const { api, providerApi, knownProjects, autonomyResolved, devRoot, setupApi, autonomyDialApi } = deps;
  const [visible, setVisible] = useState<OnboardingStep[] | null>(null);
  const [returning, setReturning] = useState(false);
  const [satisfiedAtMount, setSatisfiedAtMount] = useState<SatisfiedMap>({});
  const [index, setIndex] = useState(0);
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [hasHubPin, setHasHubPin] = useState(false);
  const [projects, setProjects] = useState<string[]>([]);
  const [selectedProject, setSelectedProject] = useState(project);
  const [doctorReport, setDoctorReport] = useState<SetupSnapshot | null>(null);
  const [setupReport, setSetupReport] = useState<SetupReport | null>(null);
  const [genesisRoot, setGenesisRoot] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const [state, report, providerList, pinned, resolved, projectList] = await Promise.all([
        initialState !== undefined ? Promise.resolve(initialState) : api.get().catch((): OnboardingState | null => null),
        setupApi.check().catch((): SetupReport | null => null),
        providerApi.status().then(r => (r.available ? r.providers : [])).catch((): ProviderStatus[] => []),
        api.hasHubPin().catch(() => false),
        autonomyResolved(null).catch((): AutonomyResolved => ({ ...AUTONOMY_DEFAULTS })),
        knownProjects().catch((): string[] => []),
      ]);
      if (!alive) return;
      setSetupReport(report);
      setProviders(providerList);
      setHasHubPin(pinned);
      setProjects(projectList);
      setSelectedProject(project && projectList.includes(project) ? project : (projectList[0] ?? project));
      setSatisfiedAtMount({
        setup: report === null || isSetupStepSatisfied(report),
        providers: isProvidersStepSatisfied(providerList),
        machines: isIdentityStepSatisfied(pinned),
        "autonomy-modes": isAutonomyStepSatisfied(resolved),
        project: isProjectStepSatisfied(projectList.length),
      });
      const steps = stepsForOnboarding(state, forced);
      const startIndex = resumeStepIndex(steps, state?.lastCompletedStep ?? null, forced);
      setReturning(!forced && isReturningOnboarding(state));
      setVisible(steps);
      setIndex(startIndex);
    })();
    return () => { alive = false; };
    // deps, forced and initialState define one wizard session; re-running would reset progress.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!visible || visible[index] !== "providers") return;
    const t = setInterval(() => {
      void providerApi.status().then(r => { if (r.available) setProviders(r.providers); }).catch(() => {});
    }, 4000);
    return () => clearInterval(t);
  }, [visible, index, providerApi]);

  if (!visible) return null;
  const step = visible[index];
  const last = index === visible.length - 1;
  const providersOk = isProvidersStepSatisfied(providers);
  const canContinue = forced
    ? true
    : step === "providers"
      ? providersOk
      : step === "project"
        ? projects.length > 0
        : true;
  const setupGap = step === "setup" && (doctorReport ? neededCount(doctorReport) > 0 || (!doctorReport.found.claude && !doctorReport.found.codex) : setupReport !== null && !isSetupStepSatisfied(setupReport));
  const targetProject = selectedProject || projects[0] || project || undefined;

  const completeAndClose = async (completedStep: OnboardingStep, chosenProject?: string) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await api.setStep(completedStep).catch(() => {});
      await api.close().catch(() => {});
      onClose(chosenProject ?? targetProject);
    } finally {
      setSubmitting(false);
    }
  };

  const advance = async () => {
    if (submitting) return;
    if (last) {
      await completeAndClose(step, targetProject);
      return;
    }
    setSubmitting(true);
    try {
      await api.setStep(step).catch(() => {});
      setIndex(i => Math.min(i + 1, visible.length - 1));
    } finally {
      setSubmitting(false);
    }
  };

  const skipTour = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await api.close().catch(() => {});
      onClose(targetProject);
    } finally {
      setSubmitting(false);
    }
  };

  const openSettings = async (section: OnboardingSettingsSection) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await api.close().catch(() => {});
      if (onOpenSettings) onOpenSettings(section);
      else onClose(targetProject);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <WizardFrame
        icon={<UIIcon icon={Sparkles} size={20} />}
        title={STEP_COPY[step].title}
        sub={step === "setup" && doctorReport && neededCount(doctorReport) === 0 ? "Nothing is missing." : STEP_COPY[step].sub}
        index={index}
        total={visible.length}
        footerLeft={
          <button
            type="button"
            disabled={submitting}
            onClick={() => void skipTour()}
            className="rounded-lg px-3 py-1.5 text-[12.5px] text-[var(--color-tr-muted)] hover:bg-white/[0.06] hover:text-[var(--color-tr-text)] disabled:opacity-40"
          >
            Skip tour
          </button>
        }
        footer={
          <>
            <button
              type="button"
              disabled={index === 0 || submitting}
              onClick={() => setIndex(i => Math.max(0, i - 1))}
              className="flex items-center gap-1 rounded-lg border border-[var(--color-tr-edge)] px-3 py-1.5 text-[12.5px] font-medium hover:bg-white/[0.06] disabled:opacity-40"
            >
              <UIIcon icon={ChevronLeft} size={14} /> Back
            </button>
            <button
              type="button"
              onClick={() => void advance()}
              disabled={!canContinue || submitting}
              className="flex items-center gap-1 whitespace-nowrap rounded-lg bg-tr-doing/20 px-4 py-1.5 text-[12.5px] font-semibold text-tr-doing hover:bg-tr-doing/30 disabled:opacity-40"
            >
              {last ? "Done" : setupGap ? "Skip for now" : "Continue"} <UIIcon icon={ChevronRight} size={14} />
            </button>
          </>
        }
      >
        {step === "welcome" && (
          <div className="flex flex-col gap-3">
            <div className="tr-card px-4 py-3.5 text-[12.5px] leading-relaxed">
              Trantor is one desktop app where an AI orchestrator runs a crew of agent CLIs building in parallel.
            </div>
            <CopyCard items={WELCOME_ITEMS} />
          </div>
        )}

        {step === "setup" && (
          <SetupStep
            api={setupApi}
            doctorApi={deps.setupCheckApi}
            onDoctorReport={setDoctorReport}
            report={setupReport}
            onReport={setSetupReport}
            onCliInstalled={() => { if (onCliInstalled) onCliInstalled(); else void setupApi.hubEnsure().catch(() => {}); }}
          />
        )}

        {step === "providers" && (
          <div className="flex flex-col gap-3">
            <div className="tr-card px-4 py-3 text-[12px] leading-relaxed text-[var(--color-tr-muted)]">
              You need at least one connected provider to run an orchestrator or build with a crew. Subscription CLIs
              such as Claude and Codex use your system login, while metered API providers such as DeepSeek, GLM, Kimi,
              Qwen and OpenRouter use an API key verified before saving.
            </div>
            <AccountsPane project={project} api={providerApi} />
            {providersOk && <DoneBanner>Connected. Ready to continue.</DoneBanner>}
          </div>
        )}

        {step === "crew" && (
          <div className="flex flex-col gap-3">
            {returning && (
              <div className="tr-card px-4 py-3 text-[12px] leading-relaxed text-[var(--color-tr-muted)]">
                Welcome back to Trantor 2.0. Here is a short tour of how the crew works, autonomy and git modes, and
                where each screen lives.
              </div>
            )}
            <CopyCard heading="Roles and flow" items={CREW_FLOW_ITEMS} />
            <CopyCard
              heading="Working agreements"
              intro="Every seat contract carries these rules."
              items={WORKING_AGREEMENTS}
            />
          </div>
        )}

        {step === "machines" && (
          <div className="flex flex-col gap-3">
            <div className="tr-card px-4 py-3.5">
              <div className="text-[13px] font-semibold">Identity and hub</div>
              {me && <div className="mt-1.5 text-[12.5px] font-medium">{me}</div>}
              <p className="mt-1 text-[12px] leading-relaxed text-[var(--color-tr-muted)]">
                Every request this app makes is signed as you. Projects coordinate through a hub. By default Trantor
                runs a local hub on this machine, or you can connect a project to a shared hub with{" "}
                <code>trantor hub set &lt;project&gt; &lt;url&gt;</code>.
              </p>
              {hasHubPin && <DoneBanner>A hub pin is already configured on this machine.</DoneBanner>}
            </div>

            <div className="tr-card px-4 py-3.5">
              <div className="text-[13px] font-semibold">Seats on another machine</div>
              <p className="mt-1 text-[12px] leading-relaxed text-[var(--color-tr-muted)]">
                Add another computer on your Tailscale network over SSH to place crew seats there. Running seats report
                health automatically, and you can inspect remote worktree diffs from the Workspace.
              </p>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void openSettings("machines")}
                className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-tr-edge)] px-3 py-1.5 text-[12px] font-medium hover:bg-white/[0.06] disabled:opacity-40"
              >
                Open Settings &gt; Machines <UIIcon icon={ArrowUpRight} size={14} />
              </button>
            </div>

            <div className="tr-card px-4 py-3.5">
              <div className="text-[13px] font-semibold">Optional phone pairing</div>
              <p className="mt-1 text-[12px] leading-relaxed text-[var(--color-tr-muted)]">
                Pair the companion phone app using a single-use QR invite that expires in ten minutes, and optionally
                relay hosted session chats to your phone while this app is open.
              </p>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void openSettings("phone")}
                className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-tr-edge)] px-3 py-1.5 text-[12px] font-medium hover:bg-white/[0.06] disabled:opacity-40"
              >
                Open Settings &gt; Phone <UIIcon icon={ArrowUpRight} size={14} />
              </button>
            </div>
          </div>
        )}

        {step === "autonomy-modes" && (
          <div className="flex flex-col gap-4">
            <Autonomy projects={[]} api={autonomyDialApi} />
            {satisfiedAtMount["autonomy-modes"] && (
              <DoneBanner>Already configured. You can change these dials anytime in Settings.</DoneBanner>
            )}
            <div className="tr-card px-4 py-3.5">
              <div className="text-[13px] font-semibold">Overseer ladder</div>
              <p className="mt-1 text-[12px] leading-relaxed text-[var(--color-tr-muted)]">
                On the hub, the overseer level controls automated oversight across four levels: 1 observe, 2 warn,
                3 gate and 4 auto. Set it globally or per project in Settings under Autonomy and permissions.
              </p>
            </div>
            <CopyCard
              heading="Workspace and git modes"
              intro="Switch modes in the top bar. Each mode picks a Workspace layout and default landing and push rules, which you can override per project in Settings under Source control."
              items={GIT_MODE_ITEMS}
            />
          </div>
        )}

        {step === "tour" && (
          <div className="flex flex-col gap-3">
            <CopyCard heading="Project views" items={TOUR_PROJECT_ITEMS} />
            <CopyCard heading="Fleet screens" items={TOUR_FLEET_ITEMS} />
            <CopyCard heading="Handoffs and updates" items={TOUR_OPS_ITEMS} />
          </div>
        )}

        {step === "project" && (
          <div className="tr-card-ghost flex flex-col items-center gap-3 p-6 text-center">
            <div className="text-[13px] text-[var(--color-tr-muted)]">
              {projects.length > 0
                ? "Pick a project to open in Workspace, or start a new one."
                : "Create an empty repository, clone a Git URL, adopt an existing folder or start from a brief."}
            </div>
            {projects.length > 0 && (
              <div className="flex flex-wrap justify-center gap-2" role="group" aria-label="Choose a project">
                {projects.map(p => (
                  <button
                    key={p}
                    type="button"
                    aria-pressed={selectedProject === p}
                    onClick={() => setSelectedProject(p)}
                    className={`rounded-lg border px-3 py-1.5 text-[12.5px] font-medium ${
                      selectedProject === p
                        ? "border-tr-doing bg-tr-doing/20 text-tr-doing"
                        : "border-[var(--color-tr-edge)] text-[var(--color-tr-muted)] hover:bg-white/[0.06]"
                    }`}
                  >
                    {p}
                  </button>
                ))}
              </div>
            )}
            <button
              type="button"
              onClick={() => { void devRoot().then(setGenesisRoot); }}
              className="rounded-lg bg-tr-doing/20 px-4 py-2 text-[13px] font-semibold text-tr-doing hover:bg-tr-doing/30"
            >
              {projects.length > 0 ? "Start a new project" : "Start a project"}
            </button>
            {satisfiedAtMount.project && <DoneBanner>Project ready. Finish to open its Workspace.</DoneBanner>}
          </div>
        )}
      </WizardFrame>

      {genesisRoot !== null && (
        <GenesisSheet
          devRoot={genesisRoot}
          onClose={() => setGenesisRoot(null)}
          onMade={p => {
            setProjects(prev => [...new Set([...prev, p])].sort());
            setSelectedProject(p);
            onProjectMade?.(p);
          }}
          onCreated={p => {
            setGenesisRoot(null);
            void completeAndClose("project", p);
          }}
        />
      )}
    </>
  );
}

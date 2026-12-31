import { setPlainDragEnabled, usePlainDragEnabled } from "../../../features/workspace/terminalSettings";
import { setChatContextEnabled, useChatContextEnabled } from "../../ui/chatContextSettings";
// General, Notifications and About: the classic behaviour behind each control, in 2.0 chrome (#13994).
import { useEffect, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { appUpdateCheck, appUpdateInstall, editorPref, isEditorPref, setEditorPref, type AppUpdate, type EditorPref } from "../../../shared/api/client";
import { backgroundOnly, notificationsEnabled, setBackgroundOnly, setNotificationsEnabled } from "../../../shared/notify";
import { onboardingApi } from "../../../features/onboarding/onboardingApi";
import { Button } from "../../ui/Button";
import { Section } from "../../ui/Section";
import { Select } from "../../ui/Select";
import { Seg } from "../../ui/Seg";
import { APPEARANCE_STORAGE_KEY, setAppearance, useAppearance, type AppearancePreferences } from "../../ui/appearance";
import { Toggle } from "../../ui/Toggle";
import { chooseFolder, projectsRoot, setProjectsRoot, type ProjectsRoot } from "../../projectsFolder";
import { CliUpdateSettings } from "./OperatorSettings";
import { settingText, settingsIn } from "./settingPlaces";
import { HANG_WORDS, keptRows, LAYOUT_SETTINGS_WORDS } from "./sections";
import { WorkspaceLayoutSettings } from "./WorkspaceLayoutSettings";
import { CrewSettings, CREW_SETTINGS_WORDS } from "./CrewSettings";
import { FleetSettings, FLEET_SETTINGS_WORDS } from "./FleetSettings";
import { OmniboxSettings } from "./OmniboxSettings";
import { VoiceTrialSetting } from "../../../features/voice-room/VoiceTrialSetting";
import { WhatsNewButton } from "../../shell/WhatsNew";
import { setLearningRail, useLearningRail } from "../../shell/learningPreference";
import { setMachinesPlacement, useMachinesPlacement, type MachinesPlacement } from "../../shell/machinesPlacement";

function MachinesPlacementRow() {
  const placement = useMachinesPlacement();
  const [failed, setFailed] = useState(false);
  return <Row title="Machines" body={<>Choose where live machine load and rented machines stay in view.{failed && <span role="alert"> Could not save preference. Try again.</span>}</>}>
    <Seg<MachinesPlacement> label="Machines" value={placement}
      onChange={next => setFailed(!setMachinesPlacement(next))}
      options={[
        { value: "workspace", label: "In the workspace" },
        { value: "bar", label: "In the bar at the bottom" },
      ]} />
  </Row>;
}

function LearningRailRow() {
  const visible = useLearningRail();
  const [failed, setFailed] = useState(false);
  return <Row title="Learning in the rail" body={<>Show the fleet lesson browser.{failed && <span role="alert"> Could not save preference. Try again.</span>}</>}>
    <Toggle label="Show Learning" on={visible} onToggle={() => setFailed(!setLearningRail(!visible))} />
  </Row>;
}

function Row({ title, body, children }: { title: string; body: ReactNode; children: ReactNode }) {
  return (
    <div data-settings-control={title} className="v2-settings-row flex flex-wrap items-center border-b border-[var(--v2-edge)] last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="text-v2-base font-medium leading-[var(--v2-density-leading)] text-[var(--v2-text)]">{title}</div>
        <div className="mt-0.5 text-v2-body leading-[var(--v2-density-leading)] text-[var(--v2-muted)]">{body}</div>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function HangTimeoutRow() {
  const [seconds, setSeconds] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void invoke<number>("hang_timeout").then(value => { if (active) setSeconds(value); },
      () => { if (active) setError("Could not read the timeout."); });
    return () => { active = false; };
  }, []);
  const save = async (value: number) => {
    setBusy(true);
    setError("");
    try { setSeconds(await invoke<number>("hang_timeout", { seconds: value })); }
    catch { setError("Could not save the timeout. Try again."); }
    finally { setBusy(false); }
  };
  return <Row title="Hang recovery" body={<>Restart Trantor and restore your workspace if the app stops responding for this long.
    {error && <span role="alert"> {error}</span>}</>}>
    <Select aria-label="Hang recovery timeout" disabled={busy || !seconds} value={seconds ?? ""}
      onChange={event => void save(Number(event.target.value))}>
      {!seconds && <option value="">Unavailable</option>}
      {[10, 20, 30, 60, 120].map(n => <option key={n} value={n}>{n} seconds{n === 20 ? " (default)" : ""}</option>)}
    </Select>
  </Row>;
}

function OpenCodeIn() {
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [editor, setEditor] = useState<EditorPref>(editorPref());
  return (
    <Row title="Open code in" body={<>Choose the app used to open local project checkouts.{feedback && <span role={feedback.ok ? "status" : "alert"}> {feedback.message}</span>}</>}>
      <Select aria-label="Open code in" value={editor}
        onChange={e => { const v = e.target.value; if (isEditorPref(v)) { setEditorPref(v); const saved = editorPref() === v; setEditor(editorPref()); setFeedback({ ok: saved, message: saved ? "Editor preference saved." : "Could not save editor preference. Choose it again to retry." }); } }}>
        <option value="default">System default</option>
        <option value="vscode">VS Code</option>
        <option value="cursor">Cursor</option>
        <option value="zed">Zed</option>
        <option value="reveal">Reveal in Finder</option>
      </Select>
    </Row>
  );
}

export function ProjectsFolderRow() {
  const [saved, setSaved] = useState(false);
  const [root, setRoot] = useState<ProjectsRoot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    projectsRoot().then(value => { if (active) setRoot(value); }, e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, []);
  const change = async (reset: boolean) => {
    setBusy(true); setError(""); setSaved(false);
    try {
      const path = reset ? null : await chooseFolder("Choose your projects folder");
      if (!reset && path === null) return;
      setRoot(await setProjectsRoot(path)); setSaved(true);
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  return (
    <Row title="Projects folder" body={<>
      <span>{root ? `${root.path} · Source: ${root.source}` : "Reading projects folder…"}</span>
      {saved && <span role="status"> Projects folder saved.</span>}
      {root?.source === "TRANTOR_DEV_ROOT" && <span> The environment override takes precedence over your saved setting.</span>}
      {error && <span role="alert" className="text-[var(--v2-bad)]"> {error}</span>}
    </>}>
      <div className="flex gap-2">
        <Button onClick={() => void change(false)} disabledReason={busy ? "Updating folder" : null}>Choose…</Button>
        <Button onClick={() => void change(true)} disabledReason={busy ? "Updating folder" : null}>Reset to default</Button>
      </div>
    </Row>
  );
}

export function UpdateRow() {
  const [update, setUpdate] = useState<AppUpdate | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [err, setErr] = useState("");
  const check = async () => {
    setChecking(true); setErr("");
    const u = await appUpdateCheck();
    if (u) setUpdate(u); else setErr("couldn't reach GitHub, try again later");
    setChecking(false);
  };
  useEffect(() => { void check(); }, []);
  const install = async () => {
    if (!update) return;
    setInstalling(true); setErr("");
    await appUpdateInstall(update).catch(e => { setErr(e instanceof Error && e.message ? e.message : String(e)); setInstalling(false); });
  };
  const available = update?.updateAvailable;
  const body = installing ? "Downloading and installing to /Applications/Trantor.app; the app will relaunch from there."
    : available ? `You have v${update.current}. Installs to /Applications/Trantor.app and relaunches it.`
    : update ? `v${update.current} is the latest release.` : "Ships as GitHub release DMGs; the app checks at launch and every few hours.";
  return (
    <Row title={available ? `Update available: v${update.latest}` : "Updates"} body={<>{body}{err && <span role="alert" className="text-[var(--v2-bad)]"> {err}</span>}</>}>
      {available
        ? <Button variant="primary" onClick={() => void install()} disabledReason={installing ? "Installing" : null}>{installing ? "Installing…" : `Update to v${update.latest}`}</Button>
        : <Button onClick={() => void check()} disabledReason={checking ? "Checking" : null}>{checking ? "Checking…" : "Check now"}</Button>}
    </Row>
  );
}

function OnboardingRow() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reopen = async () => {
    setBusy(true);
    try { setError(""); await onboardingApi.reopen(); } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  return (
    <Row title="Onboarding" body={<>Walk through providers, identity, autonomy and starting a project again.{error && <span role="alert"> {error}</span>}</>}>
      <Button onClick={() => void reopen()} disabledReason={busy ? "Opening" : null}>{busy ? "Opening…" : "Show onboarding again"}</Button>
    </Row>
  );
}

const GENERAL_WORDS = {
  fleet: FLEET_SETTINGS_WORDS,
  hang: HANG_WORDS,
  terminal: "terminal select text with a plain drag mouse Option selection",
  context: "add to chat selection file terminal diff screenshot numbered pins",
  learning: "learning lessons browser rail show hide",
  machines: "machines in the workspace in the bar at the bottom minimize load memory rented",
  crew: CREW_SETTINGS_WORDS,
  layout: LAYOUT_SETTINGS_WORDS,
  omnibox: "omnibox new tab search sources open tabs project files URLs agents",
  appearance: "appearance vitality calm standard lively density compact comfortable reduce motion animations contrast transparency",
  projects: "projects folder root directory checkout development TRANTOR_DEV_ROOT",
  editor: "open code in editor app vs code cursor zed finder repos",
  update: `updates check now release version install notifications ${settingText(...settingsIn("general").filter(key => key !== "voice.trial"))}`,
  room: `${settingText("voice.trial")} voice assistant`,
  onboarding: "onboarding show again walk through providers identity",
} as const;

export function GeneralPage({ query = "" }: { query?: string }) {
  const keep = keptRows(query, "General", GENERAL_WORDS);
  return (
    <Section title="General" sub="App behaviour on this machine." flush>
      {keep.has("fleet") && <FleetSettings />}
      {keep.has("terminal") && <TerminalSelectionRow />}
      {keep.has("context") && <ChatContextRows />}
      {keep.has("learning") && <LearningRailRow />}
      {keep.has("machines") && <MachinesPlacementRow />}
      {keep.has("crew") && <CrewSettings />}
      {keep.has("layout") && <WorkspaceLayoutSettings />}
      {keep.has("appearance") && <AppearanceRows />}
      {keep.has("projects") && <ProjectsFolderRow />}
      {keep.has("editor") && <OpenCodeIn />}
      {keep.has("omnibox") && <OmniboxSettings />}
      {keep.has("hang") && <HangTimeoutRow />}
      {keep.has("update") && <><UpdateRow /><CliUpdateSettings query={query} /></>}
      {keep.has("room") && <VoiceTrialSetting />}
      {keep.has("onboarding") && <OnboardingRow />}
    </Section>
  );
}

export function AppearanceRows() {
  const appearance = useAppearance();
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const save = (next: Partial<AppearancePreferences>) => {
    setAppearance(next);
    let persisted = false;
    try {
      const stored = localStorage.getItem(APPEARANCE_STORAGE_KEY);
      persisted = stored === JSON.stringify({ density: next.density ?? appearance.density, vitality: next.vitality ?? appearance.vitality });
    } catch { /* The preference still applies in this window when storage is unavailable. */ }
    setFeedback({ ok: persisted, message: persisted ? "Appearance saved." : "Applied for this window. Could not save appearance; choose the setting again to retry." });
  };
  return <>
    <Row title="Vitality" body={<>Calm keeps state still. Standard and Lively allow activity animations.
      {appearance.reducedMotion && <span> System Reduce Motion is on: animations stay off for every vitality setting.</span>}
      {!appearance.reducedMotion && <span> Motion is {appearance.motionEnabled ? "on" : "off"}. Status labels stay visible.</span>}
    </>}>
      <Seg label="Vitality" value={appearance.vitality} onChange={vitality => save({ vitality })} options={[
        { value: "calm", label: "Calm" }, { value: "standard", label: "Standard" }, { value: "lively", label: "Lively" },
      ]} />
    </Row>
    <Row title="Density" body="Choose how much space controls use. Text remains readable at every density. Comfortable starts escalation episodes expanded; Compact and Standard fold them.">
      <Seg label="Density" value={appearance.density} onChange={density => save({ density })} options={[
        { value: "compact", label: "Compact" }, { value: "standard", label: "Standard" }, { value: "comfortable", label: "Comfortable" },
      ]} />
    </Row>
    {(appearance.increasedContrast || appearance.reducedTransparency) && <p className="px-3 text-v2-body text-[var(--v2-muted)]">
      {appearance.increasedContrast && "System Increase Contrast is on. "}{appearance.reducedTransparency && "System Reduce Transparency is on."}
    </p>}
    {feedback && <p role={feedback.ok ? "status" : "alert"} className={`px-3 text-v2-body ${feedback.ok ? "text-[var(--v2-ok)]" : "text-[var(--v2-bad)]"}`}>{feedback.message}</p>}
  </>;
}

const NOTIFY_WORDS = {
  needs: "notify needs a human direct messages verify gates seats offline alerts",
  background: "only background window front skip notification",
} as const;

export function NotificationsPage({ query = "" }: { query?: string }) {
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [on, setOn] = useState(notificationsEnabled());
  const [bg, setBg] = useState(backgroundOnly());
  const keep = keptRows(query, "Notifications", NOTIFY_WORDS);
  return (
    <Section title="Notifications" flush sub="Native, and deliberately narrow: a notification for everything is a notification for nothing.">
      {keep.has("needs") && <Row title="Notify me when something needs a human" body="Direct messages to you, verify gates opening, and crew seats going offline. Broadcasts, card moves and presence never interrupt.">
        <Toggle label="Notify me when something needs a human" on={on}
          onToggle={() => { setNotificationsEnabled(!on); const saved = notificationsEnabled() === !on; setOn(notificationsEnabled()); setFeedback({ ok: saved, message: saved ? "Notification preference saved." : "Could not save notification preference. Try again." }); }} />
      </Row>}
      {keep.has("background") && <Row title="Only when Trantor is in the background" body="Skip the notification while this window is open and in front of you.">
        <Toggle label="Only when Trantor is in the background" on={bg}
          onToggle={() => { setBackgroundOnly(!bg); const saved = backgroundOnly() === !bg; setBg(backgroundOnly()); setFeedback({ ok: saved, message: saved ? "Background preference saved." : "Could not save background preference. Try again." }); }} />
      </Row>}
      {feedback && <p role={feedback.ok ? "status" : "alert"} className={`px-3 text-v2-body ${feedback.ok ? "text-[var(--v2-ok)]" : "text-[var(--v2-bad)]"}`}>{feedback.message}</p>}
    </Section>
  );
}

export function AboutPage() {
  const [version, setVersion] = useState("");
  useEffect(() => { getVersion().then(setVersion).catch(() => {}); }, []);
  return (
    <Section title="About" flush sub={`Trantor Desktop${version ? ` · v${version}` : ""}`}>
      <Row title="What's new" body="What changed in this version, in plain words.">
        <WhatsNewButton version={version} />
      </Row>
    </Section>
  );
}

export function ChatContextRows() {
  const selection = useChatContextEnabled("selection");
  const pins = useChatContextEnabled("pins");
  return <>
    <Row title="Add selection to chat" body="Offer Add to chat for selected file, terminal and diff text.">
      <Toggle label="Add selection to chat" on={selection} onToggle={() => setChatContextEnabled("selection", !selection)} />
    </Row>
    <Row title="Screenshot pins" body="Annotate attached screenshots with numbered pins and a legend.">
      <Toggle label="Screenshot pins" on={pins} onToggle={() => setChatContextEnabled("pins", !pins)} />
    </Row>
  </>;
}

export function TerminalSelectionRow() {
  const enabled = usePlainDragEnabled();
  return <Row title="Select text with a plain drag" body="Select terminal text without Option. Turns off mouse input to terminal programs.">
    <Toggle label="Select text with a plain drag" on={enabled} onToggle={() => setPlainDragEnabled(!enabled)} />
  </Row>;
}

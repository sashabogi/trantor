import { Toggle } from "../../ui/Toggle";
import { terminalPromptsEnabled, saveTerminalPrompts, watchTerminalPrompts, systemMessageMode, saveSystemMessageMode, watchSystemMessageMode } from "../../../features/chat/prefs";
import { saveHelperWords, saveTalkStart, useHelperWords, useTalkStart } from "../../../features/chat/agentTalkPrefs";
import { useCallback, useState, useSyncExternalStore } from "react";
import { Section } from "../../ui/Section";
import { Select } from "../../ui/Select";
import { NumberSetting, ReadConfig, StringListSetting, ToggleSetting, crewConfigApi, type CrewConfigApi } from "./CrewConfigControls";
import { ChatHistorySetting } from "./ChatHistorySetting";
import { HISTORY_WORDS, useKeptRows } from "./sections";
import { settingText } from "./settingPlaces";
import { autoPreviewEnabled, saveAutoPreview, findServersEnabled, saveFindServers, rememberProjectEnabled, reviewPreviewsEnabled, reviewTabsEnabled, saveRememberProject, saveReviewPreviews, saveReviewTabsEnabled, watchSessionPreferences } from "../Workspace/chatColumnState";
import { isSeatIdleCutoff, saveSeatIdleCutoff, useSeatIdleCutoff } from "../Workspace/seatVisibility";

export const SESSION_WORDS = {
  preview: "automatically open live previews find local servers dev server localhost browser seat",
  history: `${settingText("history.enabled")} ${HISTORY_WORDS}`,
  terminal: "terminal prompts in chat questions permissions elicitations",
  review: "use review tabs for changes and commits center preview history file diff",
  memory: "remember per project session face chat terminal review target restore",
  system: "show system messages all compact hide chat envelopes harness raw",
  talk: "agent messages in chat start folded open hidden show words from helpers too other projects",
  idleSeats: "hide seats idle longer than seat tabs strip overflow off 30m 1h 2h 4h",
  restore: `${settingText("resumeOnRestore")} interrupted orchestrators`,
  frozen: `${settingText("frozenProjects")} exclude automatic restore`,
  retire: `${settingText("paneRetireHours")} off unattended sweep`,
  threshold: `${settingText("contextWarnFrac")} percent warning context`,
  window: `${settingText("contextWindow")} auto`,
  prompt: `${settingText("autoHandoffPrompt")} auto fresh session`,
  timeout: settingText("handoffPromptTimeout"),
  spawn: settingText("batonSpawn"),
  close: settingText("batonClose"),
  original: settingText("autoCloseOriginal"),
  operators: `${settingText("operatorNames")} list`,
  probes: "handoff probes commands per project file path read-only",
};
type Props = { query?: string; projects: string[]; project: string; api?: CrewConfigApi };
export function SessionsPage({ query = "", projects, project, api = crewConfigApi }: Props) {
  const autoPreview = useSyncExternalStore(watchSessionPreferences, autoPreviewEnabled);
  const findServers = useSyncExternalStore(watchSessionPreferences, findServersEnabled);
  const prompts = useSyncExternalStore(watchTerminalPrompts, terminalPromptsEnabled);
  const tabsEnabled = useSyncExternalStore(watchSessionPreferences, reviewTabsEnabled);
  const reviewPreviews = useSyncExternalStore(watchSessionPreferences, reviewPreviewsEnabled);
  const rememberProject = useSyncExternalStore(watchSessionPreferences, rememberProjectEnabled);
  const systemMessages = useSyncExternalStore(watchSystemMessageMode, systemMessageMode);
  const talkStart = useTalkStart(), helpers = useHelperWords();
  const idleCutoff = useSeatIdleCutoff();
  const keep = useKeptRows(query, "Sessions and handoffs", SESSION_WORDS);
  const [picked, setPicked] = useState(project);
  const selected = projects.includes(picked) ? picked : projects[0] ?? "";
  return <div className="flex flex-col gap-4">
    {keep.has("terminal") && <Section title="Terminal prompts in Chat" sub="Show questions, permission requests and redacted previews. When off, open Terminal to respond.">
      <Toggle label="Show terminal prompts in Chat" on={prompts} onToggle={() => saveTerminalPrompts(!prompts)} />
    </Section>}
    {keep.has("history") && <ChatHistorySetting api={api} project={project} />}
    {keep.has("preview") && <Section title="Live previews" sub="Show the page on the right when a local dev server starts. You can still open previews from seat tabs when this is off.">
      <Toggle label="Automatically open live previews" on={autoPreview} onToggle={() => saveAutoPreview(!autoPreview)} />
      <Toggle label="Find local servers automatically" on={findServers} onToggle={() => saveFindServers(!findServers)} />
      <p className="m-0 text-v2-small text-[var(--v2-muted)]">Looks for web pages served from this project's folders. When off, only addresses printed in a terminal or typed by you are used.</p>
    </Section>}
    {keep.has("review") && <Section title="Review tabs" sub="Open changes and commits in the center beside the file list. Turn this off to use regular document tabs.">
      <Toggle label="Use review tabs for changes and commits" on={tabsEnabled} onToggle={() => saveReviewTabsEnabled(!tabsEnabled)} />
      <Toggle label="Open reviews as a preview tab" on={reviewPreviews} onToggle={() => saveReviewPreviews(!reviewPreviews)} />
    </Section>}
    {keep.has("memory") && <Section title="Per-project session memory" sub="Restore each project's Chat or Terminal face and review target. New sessions start in Chat for the orchestrator and Terminal for other seats. Developer starts in Terminal.">
      <Toggle label="Remember per project" on={rememberProject} onToggle={() => saveRememberProject(!rememberProject)} />
    </Section>}
    {keep.has("system") && <Section title="System messages" sub="All opens the raw envelope details, Compact keeps one-line rows, and Hide removes harness updates from Chat.">
      <Select label="Show system messages" value={systemMessages} onChange={event => saveSystemMessageMode(event.target.value === "all" || event.target.value === "hide" ? event.target.value : "compact")}>
        <option value="all">All</option>
        <option value="compact">Compact</option>
        <option value="hide">Hide</option>
      </Select>
    </Section>}
    {keep.has("talk") && <Section title="Agent messages" sub="What agents of other projects and your helpers write with the orchestrator, beside your chat. Folded shows the newest one, Open shows them all, Hidden leaves one line with their number. Each chat has its own switch above it.">
      <Select label="Agent messages start" value={talkStart} onChange={event => saveTalkStart(event.target.value === "open" || event.target.value === "hidden" ? event.target.value : "folded")}>
        <option value="folded">Folded</option>
        <option value="open">Open</option>
        <option value="hidden">Hidden</option>
      </Select>
      <Toggle label="Show words from helpers too" on={helpers} onToggle={() => saveHelperWords(!helpers)} />
    </Section>}
    {keep.has("idleSeats") && <Section title="Seat tabs" sub="Keep active seats within reach. Hidden seats remain in the +N menu and Branches and seats; this does not retire them.">
      <Select label="Hide seats idle longer than" value={idleCutoff} onChange={event => { if (isSeatIdleCutoff(event.target.value)) saveSeatIdleCutoff(event.target.value); }}>
        <option value="off">Off</option>
        <option value="30m">30 minutes</option>
        <option value="1h">1 hour</option>
        <option value="2h">2 hours</option>
        <option value="4h">4 hours</option>
      </Select>
    </Section>}
    {keep.has("restore") && <StringListSetting api={api} setting="resumeOnRestore" title="Restore after reboot" projects={projects}
      description="Choose projects whose interrupted orchestrators may resume after reboot. Frozen projects remain excluded." />}
    {keep.has("frozen") && <StringListSetting api={api} setting="frozenProjects" title="Frozen projects" projects={projects}
      description="Exclude these projects from automatic restore, even if they are selected above." />}
    {keep.has("retire") && <NumberSetting api={api} setting="paneRetireHours" title="Retire idle orchestrator panes (hours)" min={0} special="off"
      description="Enter hours, or off for no unattended sweep. A machine environment override can take precedence." />}
    {keep.has("threshold") && <NumberSetting api={api} setting="contextWarnFrac" title="Handoff threshold (%)" min={0.01} max={90} scale={100}
      description="Warn or prepare a handoff at this percentage of the context window, up to 90%." />}
    {keep.has("window") && <NumberSetting api={api} setting="contextWindow" title="Context window (tokens)" min={0} integer special="auto"
      description="Enter auto to use the model's context window, or a token count to override it." />}
    {keep.has("prompt") && <ToggleSetting api={api} setting="autoHandoffPrompt" title="Automatic handoff prompt"
      description="Offer a fresh-session prompt automatically at handoff." />}
    {keep.has("timeout") && <NumberSetting api={api} setting="handoffPromptTimeout" title="Handoff prompt timeout (seconds)" min={1} integer
      description="How long the automatic handoff prompt waits before timing out." />}
    {keep.has("spawn") && <ToggleSetting api={api} setting="batonSpawn" title="Open a successor session"
      description="Allow a handoff to open the next session." />}
    {keep.has("close") && <ToggleSetting api={api} setting="batonClose" title="Close the predecessor"
      description="Allow a successful handoff to close the previous session." />}
    {keep.has("original") && <ToggleSetting api={api} setting="autoCloseOriginal" title="Close the original window"
      description="Allow an automatic handoff to close the original window." />}
    {keep.has("operators") && <StringListSetting api={api} setting="operatorNames" title="Operator names"
      description="Names recognized as operator actions in carried session state." />}
    {keep.has("probes") && <Section title="Handoff probes" sub="Read-only checks carried into a handoff. Edit the project file shown below to change them.">
      <Select label="Handoff probes project" value={selected} onChange={event => setPicked(event.target.value)} disabled={!projects.length}>
        {!projects.length && <option value="">No known projects</option>}
        {projects.map(name => <option key={name} value={name}>{name}</option>)}
      </Select>
      {selected ? <Probes key={selected} project={selected} api={api} /> : <p>Add a project to see its handoff probes.</p>}
    </Section>}
  </div>;
}
function Probes({ project, api }: { project: string; api: CrewConfigApi }) {
  const load = useCallback(() => api.configProbes(project), [api, project]);
  return <ReadConfig load={load} title="handoff probes">{data => <>
    <p className="break-all text-v2-body">Edit {data.path}</p>
    <ul className="space-y-3">{data.probes.map((probe, index) => <li key={`${probe.name}:${index}`}>
      <div className="text-v2-base">{probe.name}</div>
      <code className="break-all text-v2-body">{probe.command}</code>
      <div className="text-v2-small">Timeout: {probe.timeoutMs} ms</div>
    </li>)}</ul>
    {!data.probes.length && <p>No handoff probes configured for {project}.</p>}
  </>}</ReadConfig>;
}

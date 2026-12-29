import { useSetupHint } from "../../features/setup-check/hint";
import { Icon as UIIcon } from "../ui/Icon";
// The window's one title row: traffic lights, project,
// mode, search, a drag gap, panels, bell, settings, account. Empty gaps carry data-tauri-drag-region;
// controls never do. Narrow windows fold the mode segment into a menu, then search into an icon.
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Bell, ChevronDown, Code2, Network, Plus, Search, Settings, SplitSquareHorizontal } from "lucide-react";
import { Seg, type SegOption } from "../ui/Seg";
import { IconButton } from "../ui/IconButton";
import { Tooltip } from "../ui/Tooltip";
import { Kbd } from "../ui/Kbd";
import { ProjectTile } from "../ui/ProjectTile";
import { Avatar } from "../ui/Avatar";
import { Popover, MenuItem } from "./Popover";
import { PanelToggles } from "./PanelToggles";
import { useTypeAhead } from "../ui/useTypeAhead";
import type { Navigate } from "../routes";
import type { Mode } from "./shellMode";
import { openSettingsAt } from "./settingsIntent";
import { effectivePolicy, POLICY_ROWS, POLICY_VALUE_LABEL, type GitPolicyState } from "../gitPolicy";

const MODES: readonly SegOption<Mode>[] = [
  { value: "orchestrator", label: "Orchestrator", icon: <UIIcon icon={Network} size={14} aria-hidden />, title: "Run the crew: board, seats, decisions" },
  { value: "mixed", label: "Mixed", icon: <UIIcon icon={SplitSquareHorizontal} size={14} aria-hidden />, title: "Review each seat's changes hunk by hunk before they land" },
  { value: "developer", label: "Developer", icon: <UIIcon icon={Code2} size={14} aria-hidden />, title: "Code first: files, diffs, terminal" },
];

export type TopBarProps = {
  projectControls?: boolean;
  projects: string[];
  project: string;
  onProject: (p: string) => void;
  mode: Mode;
  policy?: GitPolicyState;
  onMode: (m: Mode) => void;
  onSearch: () => void;
  needsYou: number;
  me: string;
  onNavigate: Navigate;
  onStartProject: () => void;
  notice?: ReactNode;
  /** #14797: the newer app release waiting to install, or null; marks the Settings button with a dot. */
  updateVersion?: string | null;
};

/** Case-insensitive substring filter over project names (#14268). */
export function filterProjects(projects: string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  return q ? projects.filter(p => p.toLowerCase().includes(q)) : projects;
}

function ProjectSwitcher({ projects, project, onProject, onStartProject, cap }: Pick<TopBarProps, "projects" | "project" | "onProject" | "onStartProject"> & { cap: string }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const shown = filterProjects(projects, query);
  useTypeAhead(field, open);
  const toggle = () => { if (!open) { setQuery(""); setCursor(Math.max(0, projects.indexOf(project))); } setOpen(o => !o); };
  const choose = (p: string) => { onProject(p); setOpen(false); };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (shown.length) setCursor(c => (c + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const pick = shown[Math.min(cursor, shown.length - 1)];
      if (pick) choose(pick);
    }
  };
  return (
    <div className={`relative min-w-0 shrink ${cap}`}>
      <button type="button" aria-haspopup="menu" aria-expanded={open} onClick={toggle}
        title="Switch project" data-project-menu
        className="v2-hover inline-flex h-7 max-w-full min-w-0 items-center gap-[7px] rounded-md border border-[var(--v2-edge)] bg-[var(--v2-panel-2)] px-2 text-v2-base font-semibold text-[var(--v2-text)]">
        {project ? <ProjectTile name={project} size={18} /> : null}
        <span className="min-w-0 flex-1 truncate text-left">{project || "No project"}</span>
        <UIIcon icon={ChevronDown} size={12} aria-hidden className="shrink-0 text-[var(--v2-muted)]" />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} label="Projects">
        <input ref={field} type="text" aria-label="Find a project" placeholder="Find a project" value={query}
          onChange={e => { setQuery(e.target.value); setCursor(0); }} onKeyDown={onKeyDown}
          className="mb-1 w-full rounded-md border border-[var(--v2-edge)] bg-[var(--v2-panel)] px-2 py-1.5 text-v2-base text-[var(--v2-text)]" />
        <MenuItem onSelect={() => { setOpen(false); onStartProject(); }} title="Create a project and wake its orchestrator (⌘N)">
          <UIIcon icon={Plus} size={14} aria-hidden /><span className="flex-1">Start a project</span><Kbd>⌘N</Kbd>
        </MenuItem>
        {shown.map((p, i) => (
          <MenuItem key={p} active={i === cursor} onSelect={() => choose(p)}>
            <ProjectTile name={p} size={20} />{p}
          </MenuItem>
        ))}
        {!projects.length && <div className="px-2 py-1.5 text-v2-body text-[var(--v2-muted)]">No projects yet.</div>}
        {!!projects.length && !shown.length && <div className="px-2 py-1.5 text-v2-body text-[var(--v2-muted)]">No project matches</div>}
      </Popover>
    </div>
  );
}

/** Below this width the mode segment folds into a labelled current-mode menu (codex doc, Direction A). */
export const MODE_MENU_BELOW = 1100;
/** Below this width search compacts to its labelled icon button. */
export const SEARCH_ICON_BELOW = 900;
/** Below this width the effective-policy line shows its short form, so search keeps its 1280px budget. */
export const POLICY_COMPACT_BELOW = 1440;
/** Room for the macOS traffic lights at the row's left edge: the native lights end at x=76 (measured on
 *  the installed app, trafficLightPosition x 16), plus the artboard's 18px gap before the project menu. */
export const TRAFFIC_LIGHTS_W = 94;

function useWindowWidth() {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return width;
}

/** macOS hides the traffic lights in fullscreen, so the row can use their room. */
function useFullscreen() {
  const [full, setFull] = useState(false);
  useEffect(() => {
    let stopped = false;
    let unlisten: (() => void) | undefined;
    try {
      const win = getCurrentWindow();
      const read = () => { void win.isFullscreen().then(f => { if (!stopped) setFull(f === true); }).catch(() => {}); };
      read();
      void win.onResized(read).then(stop => { if (stopped) stop(); else unlisten = stop; }).catch(() => {});
    } catch { /* not inside a Tauri window (tests, a plain browser) */ }
    return () => { stopped = true; unlisten?.(); };
  }, []);
  return full;
}

function ModeMenu({ mode, onMode }: Pick<TopBarProps, "mode" | "onMode">) {
  const [open, setOpen] = useState(false);
  const current = MODES.find(m => m.value === mode) ?? MODES[0];
  return (
    <div className="relative shrink-0">
      <button type="button" aria-haspopup="menu" aria-expanded={open} aria-label={`Mode: ${current.label}`} title="Switch mode"
        onClick={() => setOpen(o => !o)} data-mode-menu
        className="v2-hover inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel-2)] px-2 text-v2-small font-medium text-[var(--v2-text)]">
        {current.icon}{current.label}<UIIcon icon={ChevronDown} size={12} aria-hidden className="text-[var(--v2-muted)]" />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} label="Mode">
        {MODES.filter(m => !m.disabled).map(m => (
          <MenuItem key={m.value} active={m.value === mode} title={m.title} onSelect={() => { setOpen(false); onMode(m.value); }}>
            {m.icon}{m.label}
          </MenuItem>
        ))}
        {MODES.filter(m => m.disabled).map(m => (
          <div key={m.value} aria-disabled="true" className="flex items-start gap-2 px-2 py-1.5 text-v2-body text-[var(--v2-muted)]">
            {m.icon}<span><span className="text-[var(--v2-text-2)]">{m.label}</span>: {m.title}</span>
          </div>
        ))}
      </Popover>
    </div>
  );
}

function AccountMenu({ me, onNavigate }: Pick<TopBarProps, "me" | "onNavigate">) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <button type="button" aria-haspopup="menu" aria-expanded={open} aria-label={`Account: ${me || "not signed"}`}
        title="Account" onClick={() => setOpen(o => !o)} className="flex rounded-full border-0 bg-transparent p-0">
        <Avatar name={me || "?"} size={28} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} label="Account" align="right">
        <div className="px-2 py-1.5 text-v2-body text-[var(--v2-muted)]">Signed as <span className="text-[var(--v2-text)]">{me || "unknown"}</span></div>
        <MenuItem onSelect={() => { setOpen(false); onNavigate("settings"); }}>Settings</MenuItem>
      </Popover>
    </div>
  );
}

function EffectivePolicyLine({ mode, policy, onNavigate, compact }: { mode: Mode; policy: GitPolicyState; onNavigate: Navigate; compact: boolean }) {
  const effective = effectivePolicy(policy, mode);
  const full = POLICY_ROWS.map(({ row }) => `${row}: ${POLICY_VALUE_LABEL[effective[row]]}`).join(" · ");
  const short = POLICY_ROWS.map(({ row }) => `${row[0].toUpperCase()}:${POLICY_VALUE_LABEL[effective[row]]}`).join(" ");
  const open = () => { openSettingsAt("source"); onNavigate("settings"); };
  return (
    <button type="button" data-effective-policy onClick={open}
      aria-label={`Effective source control policy: ${full}`} title={`${full}${policy.source === "defaults" ? " · strict fallback; hub unavailable" : ""}. Open Source control settings`}
      className="v2-control v2-hover inline-flex h-7 min-w-0 max-w-[330px] shrink items-center gap-1.5 rounded-md border border-[var(--v2-control-edge)] bg-[var(--v2-panel-2)] px-2 text-left text-v2-small text-[var(--v2-text-2)]">
      <span className="truncate">{compact ? short : full}</span><UIIcon icon={ChevronDown} size={14} aria-hidden className="shrink-0" />
    </button>
  );
}

function NotificationBellView({ count, onClick }: { count: number; onClick: () => void }) {
  return (
    <IconButton label={count ? `Notifications, ${count} need you` : "Notifications"} title="Notifications: decisions waiting on you"
      size={28} badge={count} onClick={onClick}>
      <UIIcon icon={Bell} size={16} aria-hidden />
    </IconButton>
  );
}

export const NotificationBell = memo<typeof NotificationBellView>(NotificationBellView);

export function TopBar(p: TopBarProps) {
  const setupHint = useSetupHint();
  const navigate = useRef(p.onNavigate);
  useLayoutEffect(() => { navigate.current = p.onNavigate; }, [p.onNavigate]);
  const openInbox = useCallback(() => navigate.current("inbox"), []);
  const width = useWindowWidth();
  const fullscreen = useFullscreen();
  const searchTitle = "Search and commands (⌘K or ⌘⇧P). In a terminal, ⌘K clears; ⌘⇧P opens search.";
  return (
    <header data-tauri-drag-region data-title-row
      className="flex h-[44px] shrink-0 items-center gap-2.5 pr-2.5"
      style={{ paddingLeft: fullscreen ? 12 : TRAFFIC_LIGHTS_W }}>
      {p.projectControls !== false && <>
        <ProjectSwitcher projects={p.projects} project={p.project} onProject={p.onProject} onStartProject={p.onStartProject}
          cap={width < SEARCH_ICON_BELOW ? "max-w-[120px]" : "max-w-[160px]"} />
        {width < MODE_MENU_BELOW
          ? <ModeMenu mode={p.mode} onMode={p.onMode} />
          : <div className="shrink-0"><Seg label="Mode" options={MODES} value={p.mode} onChange={p.onMode} /></div>}
        {p.policy && <EffectivePolicyLine mode={p.mode} policy={p.policy} onNavigate={p.onNavigate} compact={width < POLICY_COMPACT_BELOW} />}
      </>}
      {width < SEARCH_ICON_BELOW ? (
        <IconButton label="Search" title={searchTitle} variant="outline" size={28} onClick={p.onSearch}>
          <UIIcon icon={Search} size={14} aria-hidden />
        </IconButton>
      ) : (
        <Tooltip content={searchTitle}><button type="button" onClick={p.onSearch} title={searchTitle} aria-label="Search"
          className="flex h-7 min-w-0 max-w-[340px] flex-[1_1_260px] items-center gap-2 rounded-md border border-[var(--v2-edge)] bg-[var(--v2-panel-2)] px-2.5 text-left text-v2-body text-[var(--v2-muted)]">
          <UIIcon icon={Search} size={14} aria-hidden className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">Search {(p.projectControls !== false && p.project) || "everything"}: text, #id, @assignee</span>
          <Kbd>⌘K</Kbd>
        </button></Tooltip>
      )}
      {p.notice}
      <div data-tauri-drag-region data-drag-gap className="h-full min-w-4 flex-1" />
      <div data-tauri-drag-region className="flex shrink-0 items-center gap-1.5">
        {/* #14512: one cluster [left][bottom][right] drives the screen's panels, before the bell. */}
        <PanelToggles />
        <span data-tauri-drag-region aria-hidden className="mx-0.5 h-[18px] w-px bg-[var(--v2-edge-2)]" />
        <NotificationBell count={p.needsYou} onClick={openInbox} />
        <IconButton label={p.updateVersion ? `Settings, Trantor v${p.updateVersion} is available` : "Settings"}
          title={p.updateVersion ? `Settings: Trantor v${p.updateVersion} is available` : "Settings"} size={28}
          onClick={() => { if (setupHint.count) openSettingsAt("setup"); else if (p.updateVersion) openSettingsAt("general"); p.onNavigate("settings"); }}>
          <UIIcon icon={Settings} size={16} aria-hidden />
          {setupHint.count > 0 && <span data-setup-dot aria-hidden className="absolute top-1 right-1 h-2 w-2 rounded-full bg-[var(--v2-warn)]" />}
          {p.updateVersion && !setupHint.count && <span data-update-dot aria-hidden className="absolute top-1 right-1 h-2 w-2 rounded-full bg-[var(--v2-accent)]" />}
        </IconButton>
        <AccountMenu me={p.me} onNavigate={p.onNavigate} />
      </div>
    </header>
  );
}

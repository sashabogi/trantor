import { revealLive } from "../../features/live/LiveSigns";
import { GlassBall } from "../../features/voice-room/GlassBall";
import { openRoom, useVoiceTrial } from "../../features/voice-room/useVoiceTrial";
import { useLiveFeed } from "../../features/live/useLiveFeed";
import { LiveRailButton } from "../../features/live/LiveRailButton";
import type { HubClient } from "../../shared/api/client";
import { Icon as UIIcon } from "../ui/Icon";
// The left rail from the Workspace artboard: fleet screens and open projects (#v2-F); Settings is in
// the title row (#14588). #14581: collapsing is the #14512 panel-toggle at the rail's top right (#14589).
// Dashboard and Inbox stay above one "Open projects" list in activity order; the less
// frequent fleet screens move below it.
import { memo, useCallback, useEffect, useState, type ReactNode } from "react";
import { ArrowDownToLine, BookOpen, Blocks, Bot, FolderOpen, Gauge, Inbox, LayoutDashboard, MessagesSquare, Play, Plus, X } from "lucide-react";
import { openCode, type AppUpdate } from "../../shared/api/client";
import type { Retry } from "../../shared/retry";
import { shellProjectStyle } from "./ProjectFrame";
import { NavRow } from "../ui/NavRow";
import { Tooltip } from "../ui/Tooltip";
import { StatusGlyph } from "../ui/StatusGlyph";
import { ProjectTile } from "../ui/ProjectTile";
import { IconButton } from "../ui/IconButton";
import { PanelToggle } from "../ui/PanelToggle";
import { absolutePath } from "../ui/explorerOps";
import { isLensScreen, type Navigate, type Screen } from "../routes";
import { useRegisterCommands } from "./commands";
import { openSettingsAt, watchSettingsSection } from "./settingsIntent";
import { MODE_CONFIG, useShellMode } from "./shellMode";
import { MenuItem, Popover } from "./Popover";
import { markLabel, nextAfterClose, noDecisions, pickMark, useOpenProjects, type DecisionsFor, type RailMark } from "./openProjects";
import { useLearningRail } from "./learningPreference";

function readExpanded(key: string) {
  try { return localStorage.getItem(key) === "true"; } catch { return false; }
}

function RailButton({ label, title, active, onClick, badge, expanded, className = "", children }: {
  label: string; title: string; active?: boolean; onClick: () => void; badge?: number;
  expanded: boolean; className?: string; children: ReactNode;
}) {
  return (
    <Tooltip content={title}><NavRow selected={active} aria-label={label} title={expanded ? undefined : title} aria-current={active ? "page" : undefined} onClick={onClick}
      className={`relative flex h-10 shrink-0 items-center rounded-lg border-0 ${expanded ? "w-full gap-2.5 px-2" : "w-10 justify-center"} ${className}`}>
      <span className="flex w-[26px] shrink-0 items-center justify-center">{children}</span>
      {expanded && <span title={title} className="min-w-0 flex-1 truncate text-left text-v2-base">{title}</span>}
      {!!badge && (
        <span data-badge className={`${expanded ? "ml-auto" : "absolute top-[5px] right-1"} flex h-[14px] min-w-[14px] shrink-0 items-center justify-center rounded-md bg-[var(--v2-accent)] px-[3px] text-v2-micro font-bold text-[var(--v2-ink)]`}>
          {badge > 99 ? "99+" : badge}
        </span>
      )}
    </NavRow></Tooltip>
  );
}

/** The one trailing mark: a count badge for decisions, otherwise a dot or ring (artboard 29 §B). */
function MarkView({ corner, ...mark }: RailMark & { corner: boolean }) {
  const label = markLabel(mark);
  if (mark.kind === "decisions") {
    const count = mark.count ?? 0;
    return (
      <span data-mark="decisions" title={label}
        className={`${corner ? "absolute -top-[7px] -right-[9px] h-[15px] min-w-[15px] px-[3px]" : "h-[18px] min-w-[18px] px-[5px]"} flex shrink-0 items-center justify-center rounded-full text-v2-micro font-bold`}
        style={{ background: "var(--v2-warn)", color: "var(--v2-warn-ink)", border: corner ? "2px solid var(--v2-chrome)" : undefined }}>
        {count > 99 ? "99+" : count}
      </span>
    );
  }
  // Collapsed, idle and stopped show as a dimmed tile with no dot, like the artboard.
  if (corner && (mark.kind === "idle" || mark.kind === "stopped")) return null;
  const status = mark.kind === "live" ? "working" : mark.kind === "stopped" ? "idle" : mark.kind;
  return <span data-mark={mark.kind} title={label} className={corner ? "absolute -right-1 -bottom-1 rounded-full bg-[var(--v2-chrome)]" : "shrink-0"}>
    <StatusGlyph status={status} size={14} />
  </span>;
}

export const Mark = memo<typeof MarkView>(MarkView);

type Menu = { project: string; x: number; y: number };

async function revealProject(project: string) {
  // The project's checkout root, shown in Finder: the same helpers the file tree's Reveal uses.
  const root = (await absolutePath(project, ".")).replace(/\/\.$/, "");
  await openCode(root, "reveal");
}

export type RailProps = {
  client?: HubClient;
  screen: Screen;
  project: string;
  pinnedProject?: string | null;
  onOpenWindow?: (project: string) => void;
  /** All known projects, including those without an orchestrator. */
  projects?: string[];
  /** Projects with hosted orchestrator panes. */
  live: string[];
  activeAt?: Record<string, number>;
  /** #14589: herdr's state for each live orchestrator; absent = only "running" is known. */
  states?: Record<string, "working" | "blocked" | "idle">;
  /** #18736: what a working orchestrator waits for while it cannot reach its API. */
  retries?: Record<string, Retry>;
  /** #14060: what waits on the operator, the bell's and the Inbox header's count. */
  needsYou: number;
  /** Human decisions per project (#14590). Absent: no badges. */
  decisionsFor?: DecisionsFor;
  update: AppUpdate | null;
  onNavigate: Navigate;
  /** #14271: Start on a project with no live orchestrator; absent hides the button. */
  onWake?: (project: string) => void;
};

type FleetEntry = { screen: Screen; label: string; icon: ReactNode };
const FLEET_TOP: FleetEntry[] = [
  { screen: "dashboard", label: "Dashboard", icon: <UIIcon icon={LayoutDashboard} size={16} aria-hidden /> },
  { screen: "inbox", label: "Inbox", icon: <UIIcon icon={Inbox} size={16} aria-hidden /> },
];
const FLEET_BOTTOM: FleetEntry[] = [
  { screen: "learning", label: "Learning", icon: <UIIcon icon={BookOpen} size={16} /> },
  { screen: "messages", label: "Messages", icon: <UIIcon icon={MessagesSquare} size={16} aria-hidden /> },
  { screen: "agents", label: "Agents", icon: <UIIcon icon={Bot} size={16} aria-hidden /> },
  { screen: "usage", label: "Usage and costs", icon: <UIIcon icon={Gauge} size={16} aria-hidden /> },
  { screen: "extensions", label: "Extensions", icon: <UIIcon icon={Blocks} size={16} aria-hidden /> },
];

export function Rail({ client, pinnedProject, onOpenWindow, screen, project, projects = [], live, activeAt = {}, states, retries, needsYou, decisionsFor = noDecisions, update, onNavigate, onWake }: RailProps) {
  const liveItems = useLiveFeed(client), room = useVoiceTrial();
  useEffect(() => watchSettingsSection(() => onNavigate("settings")), [onNavigate]);
  // #14070: each mode keeps its own choice, so Developer starts on icons whatever Orchestrator shows.
  const { railKey: modeRailKey, landing } = MODE_CONFIG[useShellMode()];
  const railKey = pinnedProject ? `${modeRailKey}.window.${pinnedProject}` : modeRailKey;
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const expanded = picked[railKey] ?? readExpanded(railKey);
  const showLearning = useLearningRail();
  const inProject = isLensScreen(screen);
  const { open, close, closeOthers } = useOpenProjects(project, inProject, live);
  // A stored name the hub no longer knows stays stored but is not drawn, unless it is live or on screen.
  const known = new Set([...projects, ...live, project]);
  const available = projects.length ? open.filter(p => known.has(p)) : open;
  const ordered = [...available].sort((a, b) => {
    const aa = activeAt[a], bb = activeAt[b];
    if (aa === undefined) return bb === undefined ? 0 : 1;
    if (bb === undefined) return -1;
    return bb - aa || a.localeCompare(b);
  });
  const [held, setHeld] = useState<string[] | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const rows = held && (hovered || focused)
    ? [...held.filter(p => available.includes(p)), ...ordered.filter(p => !held.includes(p))] : ordered;
  const [menu, setMenu] = useState<Menu | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const toggle = () => {
    const next = !expanded;
    try { localStorage.setItem(railKey, String(next)); } catch {}
    setPicked(current => ({ ...current, [railKey]: next }));
  };
  // Closing never stops anything: it only leaves this window's list. The active one hands over.
  const closeProject = (p: string) => {
    setMenu(null);
    if (p === project) {
      const next = nextAfterClose(rows, p);
      if (next) onNavigate(screen, next);
      else if (inProject) onNavigate("dashboard");
    }
    close(p);
  };
  const closeOtherProjects = (p: string) => {
    setMenu(null);
    if (p !== project) onNavigate(screen, p);
    closeOthers(p);
  };
  const action = expanded ? "Collapse the sidebar" : "Expand the sidebar";
  useRegisterCommands([{ id: "view.rail", title: expanded ? "Collapse main rail" : "Expand main rail", group: "View", run: toggle }]);
  const fleet = (f: FleetEntry) => {
    const isInbox = f.screen === "inbox";
    return (
      <RailButton key={f.screen} label={isInbox && needsYou ? `Inbox, ${needsYou} need you` : f.label} title={f.label} expanded={expanded}
        active={screen === f.screen} badge={isInbox ? needsYou : undefined} onClick={() => onNavigate(f.screen)}>
        {f.icon}
      </RailButton>
    );
  };
  return (
    <nav aria-label="Primary" data-expanded={expanded} className={`flex ${expanded ? "w-[200px] items-stretch px-2" : "w-[58px] items-center"} shrink-0 min-h-0 flex-col gap-1 overflow-hidden bg-transparent pt-1.5`}>
      <div data-rail-head className={`flex h-[30px] shrink-0 items-center ${expanded ? "justify-end" : "justify-center"}`}>
        <PanelToggle side="left" open={expanded} tooltip={action} onToggle={toggle} />
      </div>
      <div data-fleet="top" className={`flex shrink-0 flex-col gap-1 ${expanded ? "" : "items-center"}`}>
        {FLEET_TOP.map(fleet)}
        <LiveRailButton items={liveItems} base={client?.baseUrl} project={project} expanded={expanded} onProject={(name, all) => { revealLive(name, undefined, all); onNavigate("workspace", name); }} onOpen={item => { revealLive(item.project, item.id); onNavigate("workspace", item.project); }} />
        {room && <RailButton label="The room" title="The room" expanded={expanded} onClick={openRoom}><GlassBall /></RailButton>}
      </div>
      {expanded ? (
        <div className="mt-2 flex h-6 shrink-0 items-center pr-0.5 pl-2">
          <h2 className="m-0 flex-1 rounded bg-[var(--v2-chrome)] text-v2-micro font-semibold uppercase tracking-[0.08em] text-[var(--v2-muted)]">Open projects</h2>
          <IconButton label="Open a project" title="All projects" size={24} onClick={() => onNavigate("projects")}>
            <UIIcon icon={Plus} size={14} aria-hidden />
          </IconButton>
        </div>
      ) : <div aria-hidden className="my-1.5 h-px w-[26px] shrink-0 self-center bg-[var(--v2-edge)]" />}
      <div data-project-list
        onPointerEnter={() => { setHeld(rows); setHovered(true); }}
        onPointerLeave={() => setHovered(false)}
        onFocusCapture={() => { setHeld(rows); setFocused(true); }}
        onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
        className={`min-h-0 flex-1 overflow-y-auto overflow-x-hidden ${expanded ? "" : "w-full"}`}>
        <section aria-label="Open projects" className="flex flex-col items-center gap-1">
          {rows.map(p => {
            const current = inProject && p === project;
            const isLive = live.includes(p);
            const st = states?.[p];
            // blocked = mid-turn waiting on a terminal picker: busy, shown as working
            const mark = pickMark({ decisions: decisionsFor(p), live: isLive, working: st === undefined ? undefined : st !== "idle", retry: st === "working" ? retries?.[p] : undefined });
            const state = markLabel(mark);
            const canStart = !!onWake && !isLive;
            return (
              <div key={p} data-open-project={p} className={`group relative flex shrink-0 ${expanded ? "w-full" : "w-10"}`}
                onContextMenu={e => { e.preventDefault(); setMenu({ project: p, x: e.clientX, y: e.clientY }); }}>
                <Tooltip content={`${p}, ${state}`}><NavRow selected={current} aria-label={current ? `${p}, open` : p} title={`${p}, ${state}`} aria-current={current ? "page" : undefined}
                  style={shellProjectStyle(p)}
                  onKeyDown={event => {
                    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
                    event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect();
                    setMenu({ project: p, x: rect.right, y: rect.top });
                  }}
                  onClick={event => {
                    if (onOpenWindow && (event.metaKey || event.ctrlKey)) onOpenWindow(p);
                    else onNavigate(landing, p);
                  }}
                  className={`relative flex h-9 shrink-0 items-center rounded-lg border-0 ${expanded ? "w-full gap-2.5 pl-2 pr-14" : "w-10 justify-center"} ${
                    current ? "v2-project-selected" : ""}`}>
                  <span className={`relative flex shrink-0 ${!current && !expanded && (mark.kind === "idle" || mark.kind === "stopped") ? "opacity-60" : ""}`}>
                    <ProjectTile name={p} size={expanded ? 22 : 26} />
                    {!expanded && <Mark {...mark} corner />}
                  </span>
                  {expanded && <span title={p} className="min-w-0 flex-1 truncate text-left text-v2-base">{p}</span>}
                  {expanded && <span className="flex w-[18px] shrink-0 items-center justify-center"><Mark {...mark} corner={false} /></span>}
                </NavRow></Tooltip>
                {expanded && (
                  <span data-row-actions className="absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5">
                    {canStart && (
                      <IconButton label={`Start ${p}`} title="Start the orchestrator" size={24} onClick={() => onWake(p)}>
                        <UIIcon icon={Play} size={12} aria-hidden />
                      </IconButton>
                    )}
                    <IconButton label={`Close ${p}`} title="Close (the orchestrator keeps running)" size={24} onClick={() => closeProject(p)}>
                      <UIIcon icon={X} size={12} aria-hidden />
                    </IconButton>
                  </span>
                )}
                {!expanded && canStart && (
                  <IconButton label={`Start ${p}`} title="Start the orchestrator" size={24} onClick={() => onWake(p)}
                    className="absolute right-[-2px] bottom-[-2px] opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100">
                    <UIIcon icon={Play} size={12} aria-hidden />
                  </IconButton>
                )}
              </div>
            );
          })}
          <RailButton label="All projects" title="All projects…" active={screen === "projects"} expanded={expanded} onClick={() => onNavigate("projects")}>
            <UIIcon icon={FolderOpen} size={16} aria-hidden />
          </RailButton>
        </section>
      </div>
      <div data-fleet="bottom" className={`mb-2.5 flex shrink-0 flex-col gap-1 border-t border-[var(--v2-edge)] pt-1.5 ${expanded ? "" : "items-center"}`}>
        {FLEET_BOTTOM.filter(entry => entry.screen !== "learning" || showLearning).map(fleet)}
        {update?.updateAvailable && (
          <RailButton label={`Update v${update.latest}`} title={`Update v${update.latest}`} expanded={expanded} onClick={() => { openSettingsAt("general"); onNavigate("settings"); }}>
            <UIIcon icon={ArrowDownToLine} size={16} aria-hidden className="text-[var(--v2-accent)]" />
          </RailButton>
        )}
      </div>
      {menu && (
        <div className="fixed z-50 h-0 w-0" style={{ left: menu.x, top: menu.y - 6 }}>
          <Popover open onClose={closeMenu} label={`Actions for ${menu.project}`}>
            {onOpenWindow && <MenuItem onSelect={() => { const p = menu.project; setMenu(null); onOpenWindow(p); }}>Open in new window</MenuItem>}
            <MenuItem onSelect={() => closeProject(menu.project)}>Close</MenuItem>
            <MenuItem onSelect={() => closeOtherProjects(menu.project)}>Close others</MenuItem>
            {onWake && !live.includes(menu.project) && (
              <MenuItem onSelect={() => { const p = menu.project; setMenu(null); onWake(p); }}>Start the orchestrator</MenuItem>
            )}
            <MenuItem onSelect={() => { const p = menu.project; setMenu(null); void revealProject(p).catch(() => {}); }}>Reveal in Finder</MenuItem>
          </Popover>
        </div>
      )}
    </nav>
  );
}

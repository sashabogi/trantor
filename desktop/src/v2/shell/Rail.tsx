// The left rail from the Workspace artboard: fleet screens, open projects, settings (#v2-F).
// #14581: collapsing is the #14512 panel-toggle — same primitive and glyph family as the top-right
// cluster, shaded = open — not a text row at the bottom. #14589 (artboard 29): it sits at the
// rail's top right; Dashboard and Inbox stay above one "Open projects" list in the operator's own
// order, and the less frequent fleet screens move below it.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ArrowDownToLine, Blocks, Bot, FolderOpen, Gauge, Inbox, LayoutDashboard, MessagesSquare, Play, Plus, Settings, X } from "lucide-react";
import { openCode, type AppUpdate } from "../../shared/api/client";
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

function readExpanded(key: string) {
  try { return localStorage.getItem(key) === "true"; } catch { return false; }
}

function RailButton({ label, title, active, onClick, badge, expanded, className = "", children }: {
  label: string; title: string; active?: boolean; onClick: () => void; badge?: number;
  expanded: boolean; className?: string; children: ReactNode;
}) {
  return (
    <button type="button" aria-label={label} title={expanded ? undefined : title} aria-current={active ? "page" : undefined} onClick={onClick}
      className={`relative flex h-10 shrink-0 items-center rounded-lg border-0 ${expanded ? "w-full gap-2.5 px-2" : "w-10 justify-center"} ${
        active ? "bg-[var(--v2-accent-soft)] text-[var(--v2-accent-hi)]" : "bg-transparent text-[var(--v2-muted)] hover:bg-[var(--v2-raised)] hover:text-[var(--v2-text)]"} ${className}`}>
      <span className="flex w-[26px] shrink-0 items-center justify-center">{children}</span>
      {expanded && <span className="min-w-0 flex-1 truncate text-left text-v2-base">{title}</span>}
      {!!badge && (
        <span data-badge className={`${expanded ? "ml-auto" : "absolute top-[5px] right-1"} flex h-[14px] min-w-[14px] items-center justify-center rounded-md bg-[var(--v2-accent)] px-[3px] text-v2-micro font-bold text-[var(--v2-ink)]`}>
          {badge > 99 ? "99+" : badge}
        </span>
      )}
    </button>
  );
}

/** The one trailing mark: a count badge for decisions, otherwise a dot or ring (artboard 29 §B). */
function Mark({ mark, corner }: { mark: RailMark; corner: boolean }) {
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
  const fill = { failed: "var(--v2-bad)", working: "var(--v2-ok)", live: "var(--v2-ok)", idle: "var(--v2-track)", done: "transparent", stopped: "transparent" }[mark.kind];
  const ring = mark.kind === "done" ? "2px solid var(--v2-accent)" : mark.kind === "stopped" ? "1.5px solid var(--v2-track)" : undefined;
  return (
    <span data-mark={mark.kind} title={label}
      className={`${corner ? "absolute -right-[3px] -bottom-[3px] h-[10px] w-[10px]" : "h-2 w-2"} box-border shrink-0 rounded-full`}
      style={{ background: fill, border: corner ? "2px solid var(--v2-chrome)" : ring }} />
  );
}

type Menu = { project: string; x: number; y: number };

async function revealProject(project: string) {
  // The project's checkout root, shown in Finder: the same helpers the file tree's Reveal uses.
  const root = (await absolutePath(project, ".")).replace(/\/\.$/, "");
  await openCode(root, "reveal");
}

export type RailProps = {
  screen: Screen;
  project: string;
  /** All known projects, including those without an orchestrator. */
  projects?: string[];
  /** Projects with hosted orchestrator panes. */
  live: string[];
  /** #14589: herdr's state for each live orchestrator; absent = only "running" is known. */
  states?: Record<string, "working" | "blocked" | "idle">;
  unread: number;
  /** Human decisions per project (#14590). Absent: no badges. */
  decisionsFor?: DecisionsFor;
  update: AppUpdate | null;
  onNavigate: Navigate;
  /** #14271: Start on a project with no live orchestrator; absent hides the button. */
  onWake?: (project: string) => void;
};

type FleetEntry = { screen: Screen; label: string; icon: ReactNode };
const FLEET_TOP: FleetEntry[] = [
  { screen: "dashboard", label: "Dashboard", icon: <LayoutDashboard size={18} aria-hidden /> },
  { screen: "inbox", label: "Inbox", icon: <Inbox size={18} aria-hidden /> },
];
const FLEET_BOTTOM: FleetEntry[] = [
  { screen: "messages", label: "Messages", icon: <MessagesSquare size={18} aria-hidden /> },
  { screen: "agents", label: "Agents", icon: <Bot size={18} aria-hidden /> },
  { screen: "usage", label: "Usage and costs", icon: <Gauge size={18} aria-hidden /> },
  { screen: "extensions", label: "Extensions", icon: <Blocks size={18} aria-hidden /> },
];

export function Rail({ screen, project, projects = [], live, states, unread, decisionsFor = noDecisions, update, onNavigate, onWake }: RailProps) {
  useEffect(() => watchSettingsSection(() => onNavigate("settings")), [onNavigate]);
  // #14070: each mode keeps its own choice, so Developer starts on icons whatever Orchestrator shows.
  const { railKey, landing } = MODE_CONFIG[useShellMode()];
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const expanded = picked[railKey] ?? readExpanded(railKey);
  const inProject = isLensScreen(screen);
  const { open, close, closeOthers } = useOpenProjects(project, inProject, live);
  // A stored name the hub no longer knows stays stored but is not drawn, unless it is live or on screen.
  const known = new Set([...projects, ...live, project]);
  const rows = projects.length ? open.filter(p => known.has(p)) : open;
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
      <RailButton key={f.screen} label={isInbox && unread ? `Inbox, ${unread} unread` : f.label} title={f.label} expanded={expanded}
        active={screen === f.screen} badge={isInbox ? unread : undefined} onClick={() => onNavigate(f.screen)}>
        {f.icon}
      </RailButton>
    );
  };
  return (
    <nav aria-label="Primary" data-expanded={expanded} className={`flex ${expanded ? "w-[200px] items-stretch px-2" : "w-[58px] items-center"} shrink-0 min-h-0 flex-col gap-1 overflow-hidden border-r border-[var(--v2-edge)] bg-[var(--v2-chrome)] pt-1.5`}>
      <div data-rail-head className={`flex h-[30px] shrink-0 items-center ${expanded ? "justify-end" : "justify-center"}`}>
        <PanelToggle side="left" open={expanded} tooltip={action} onToggle={toggle} />
      </div>
      <div data-fleet="top" className={`flex shrink-0 flex-col gap-1 ${expanded ? "" : "items-center"}`}>
        {FLEET_TOP.map(fleet)}
      </div>
      {expanded ? (
        <div className="mt-2 flex h-6 shrink-0 items-center pr-0.5 pl-2">
          <h2 className="m-0 flex-1 text-v2-micro font-semibold uppercase tracking-[0.08em] text-[var(--v2-muted)]">Open projects</h2>
          <IconButton label="Open a project" title="All projects" size={22} onClick={() => onNavigate("projects")}>
            <Plus size={14} aria-hidden />
          </IconButton>
        </div>
      ) : <div aria-hidden className="my-1.5 h-px w-[26px] shrink-0 self-center bg-[var(--v2-edge)]" />}
      <div data-project-list className={`min-h-0 flex-1 overflow-y-auto overflow-x-hidden ${expanded ? "" : "w-full"}`}>
        <section aria-label="Open projects" className="flex flex-col items-center gap-1">
          {rows.map(p => {
            const current = inProject && p === project;
            const isLive = live.includes(p);
            const st = states?.[p];
            // blocked = mid-turn waiting on a terminal picker: busy, shown as working
            const mark = pickMark({ decisions: decisionsFor(p), live: isLive, working: st === undefined ? undefined : st !== "idle" });
            const state = markLabel(mark);
            const canStart = !!onWake && !isLive;
            return (
              <div key={p} data-open-project={p} className={`group relative flex shrink-0 ${expanded ? "w-full" : "w-10"}`}
                onContextMenu={e => { e.preventDefault(); setMenu({ project: p, x: e.clientX, y: e.clientY }); }}>
                <button type="button" aria-label={current ? `${p}, open` : p} title={`${p}, ${state}`} aria-current={current ? "page" : undefined}
                  onClick={() => onNavigate(landing, p)}
                  className={`relative flex h-9 shrink-0 items-center rounded-lg border-0 ${expanded ? "w-full gap-2.5 pr-2 pl-2" : "w-10 justify-center"} ${
                    current ? "bg-[var(--v2-raised)] text-[var(--v2-text)]" : "bg-transparent text-[var(--v2-text-2)] hover:bg-[var(--v2-raised)] hover:text-[var(--v2-text)]"}`}>
                  <span className={`relative flex shrink-0 ${!expanded && (mark.kind === "idle" || mark.kind === "stopped") ? "opacity-60" : ""}`}>
                    <ProjectTile name={p} size={expanded ? 22 : 26} />
                    {!expanded && <Mark mark={mark} corner />}
                  </span>
                  {expanded && <span className="min-w-0 flex-1 truncate text-left text-v2-base">{p}</span>}
                  {expanded && <span className="flex w-[18px] shrink-0 items-center justify-center transition-opacity group-hover:opacity-0 group-focus-within:opacity-0"><Mark mark={mark} corner={false} /></span>}
                </button>
                {expanded && (
                  <span data-row-actions className="absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                    {canStart && (
                      <IconButton label={`Start ${p}`} title="Start the orchestrator" size={20} onClick={() => onWake(p)}>
                        <Play size={11} aria-hidden />
                      </IconButton>
                    )}
                    <IconButton label={`Close ${p}`} title="Close (the orchestrator keeps running)" size={20} onClick={() => closeProject(p)}>
                      <X size={12} aria-hidden />
                    </IconButton>
                  </span>
                )}
                {!expanded && canStart && (
                  <IconButton label={`Start ${p}`} title="Start the orchestrator" size={20} onClick={() => onWake(p)}
                    className="absolute right-[-2px] bottom-[-2px] opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100">
                    <Play size={11} aria-hidden />
                  </IconButton>
                )}
              </div>
            );
          })}
          <RailButton label="All projects" title="All projects…" active={screen === "projects"} expanded={expanded} onClick={() => onNavigate("projects")}>
            <FolderOpen size={18} aria-hidden />
          </RailButton>
        </section>
      </div>
      <div data-fleet="bottom" className={`mb-2.5 flex shrink-0 flex-col gap-1 border-t border-[var(--v2-edge)] pt-1.5 ${expanded ? "" : "items-center"}`}>
        {FLEET_BOTTOM.map(fleet)}
        {update?.updateAvailable && (
          <RailButton label={`Update v${update.latest}`} title={`Update v${update.latest}`} expanded={expanded} onClick={() => { openSettingsAt("general"); onNavigate("settings"); }}>
            <ArrowDownToLine size={18} aria-hidden className="text-[var(--v2-accent)]" />
          </RailButton>
        )}
        <RailButton label="Settings" title="Settings" active={screen === "settings"} expanded={expanded} onClick={() => onNavigate("settings")}>
          <Settings size={18} aria-hidden />
        </RailButton>
      </div>
      {menu && (
        <div className="fixed z-50 h-0 w-0" style={{ left: menu.x, top: menu.y - 6 }}>
          <Popover open onClose={closeMenu} label={`Actions for ${menu.project}`}>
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

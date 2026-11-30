// The left rail from the Workspace artboard: fleet screens, active-project tiles, settings (#v2-F).
import { useEffect, useState, type ReactNode } from "react";
import { ArrowDownToLine, Blocks, Bot, ChevronsLeft, ChevronsRight, FolderOpen, Gauge, Inbox, LayoutDashboard, MessagesSquare, Play, Settings } from "lucide-react";
import type { AppUpdate } from "../../shared/api/client";
import { ProjectTile } from "../ui/ProjectTile";
import { IconButton } from "../ui/IconButton";
import { PRESENCE_COLOR } from "../ui/identity";
import { isLensScreen, type Navigate, type Screen } from "../routes";
import { useRegisterCommands } from "./commands";
import { openSettingsAt, watchSettingsSection } from "./settingsIntent";
import { MODE_CONFIG, useShellMode } from "./shellMode";

function readExpanded(key: string) {
  try { return localStorage.getItem(key) === "true"; } catch { return false; }
}

function RailButton({ label, title, active, onClick, badge, dot, expanded, className = "", children }: {
  label: string; title: string; active?: boolean; onClick: () => void; badge?: number; dot?: boolean;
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
      {expanded && dot && <span data-dot="needs-you" className="ml-auto h-2 w-2 shrink-0 rounded-full" style={{ background: PRESENCE_COLOR["needs-you"] }} />}
    </button>
  );
}

export type RailProps = {
  screen: Screen;
  project: string;
  /** All known projects, including those without an orchestrator. */
  projects?: string[];
  /** Projects with hosted orchestrator panes. */
  live: string[];
  unread: number;
  needsYou: number;
  update: AppUpdate | null;
  onNavigate: Navigate;
  /** #14271: Start on a project with no live orchestrator; absent hides the button. */
  onWake?: (project: string) => void;
};

const FLEET: { screen: Screen; label: string; icon: ReactNode }[] = [
  { screen: "dashboard", label: "Dashboard", icon: <LayoutDashboard size={18} aria-hidden /> },
  { screen: "inbox", label: "Inbox", icon: <Inbox size={18} aria-hidden /> },
  { screen: "messages", label: "Messages", icon: <MessagesSquare size={18} aria-hidden /> },
  { screen: "agents", label: "Agents", icon: <Bot size={18} aria-hidden /> },
  { screen: "usage", label: "Usage and costs", icon: <Gauge size={18} aria-hidden /> },
  { screen: "extensions", label: "Extensions", icon: <Blocks size={18} aria-hidden /> },
];

export function Rail({ screen, project, projects = [], live, unread, needsYou, update, onNavigate, onWake }: RailProps) {
  useEffect(() => watchSettingsSection(() => onNavigate("settings")), [onNavigate]);
  // #14070: each mode keeps its own choice, so Developer starts on icons whatever Orchestrator shows.
  const { railKey, landing } = MODE_CONFIG[useShellMode()];
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const expanded = picked[railKey] ?? readExpanded(railKey);
  const active = [...new Set(live)];
  const inactive = [...new Set([...projects, project].filter(Boolean))].filter(p => !live.includes(p));
  const inProject = isLensScreen(screen);
  const toggle = () => {
    const next = !expanded;
    try { localStorage.setItem(railKey, String(next)); } catch {}
    setPicked(current => ({ ...current, [railKey]: next }));
  };
  const action = expanded ? "Collapse the sidebar" : "Expand the sidebar";
  useRegisterCommands([{ id: "view.rail", title: expanded ? "Collapse main rail" : "Expand main rail", group: "View", run: toggle }]);
  return (
    <nav aria-label="Primary" data-expanded={expanded} className={`flex ${expanded ? "w-[200px] items-stretch px-2" : "w-[58px] items-center"} shrink-0 min-h-0 flex-col gap-1 overflow-hidden border-r border-[var(--v2-edge)] bg-[var(--v2-chrome)] pt-2.5`}>
      {FLEET.map(f => {
        const isInbox = f.screen === "inbox";
        return (
          <RailButton key={f.screen} label={isInbox && unread ? `Inbox, ${unread} unread` : f.label} title={f.label} expanded={expanded}
            active={screen === f.screen} badge={isInbox ? unread : undefined} onClick={() => onNavigate(f.screen)}>
            {f.icon}
          </RailButton>
        );
      })}
      <div aria-hidden className="my-1.5 h-px w-[26px] shrink-0 self-center bg-[var(--v2-edge)]" />
      <div data-project-list className={`min-h-0 flex-1 overflow-y-auto overflow-x-hidden ${expanded ? "" : "w-full"}`}>
      {[{ label: "Active now", names: active }, { label: "Projects", names: inactive }].map(group => (
        <section key={group.label} aria-label={group.label} className="flex flex-col items-center gap-1">
          {expanded && <h2 className="my-2 w-full px-2 text-v2-micro font-semibold uppercase tracking-[0.08em] text-[var(--v2-muted)]">{group.label}</h2>}
          {group.names.map(p => {
            const open = inProject && p === project;
            const needs = p === project && !!needsYou;
            return (
              <div key={p} className={`group relative flex shrink-0 ${expanded ? "w-full" : "w-10"}`}>
                <RailButton label={open ? `${p}, open` : p} title={p} active={open} expanded={expanded} dot={needs} className={open ? "!bg-[var(--v2-raised)] !text-[var(--v2-text)]" : ""} onClick={() => onNavigate(landing, p)}>
                  <span className={`relative ${live.includes(p) ? "" : "opacity-50"}`}>
                    <span className="grayscale"><ProjectTile name={p} size={26} /></span>
                    {live.includes(p) && <span data-dot={!expanded && needs ? "needs-you" : "ready"} className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full border-2 border-[var(--v2-chrome)]" style={{ background: PRESENCE_COLOR[!expanded && needs ? "needs-you" : "ready"] }} />}
                  </span>
                </RailButton>
                {onWake && !live.includes(p) && (
                  <IconButton label={`Start ${p}`} title="Start the orchestrator" size={20} onClick={() => onWake(p)}
                    className={`absolute group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 ${expanded ? "opacity-60 top-[10px] right-1" : "opacity-0 right-[-2px] bottom-[-2px]"}`}>
                    <Play size={11} aria-hidden />
                  </IconButton>
                )}
              </div>
            );
          })}
        </section>
      ))}
      </div>
      <RailButton label="All projects" title="All projects" active={screen === "projects"} expanded={expanded} onClick={() => onNavigate("projects")}>
        <FolderOpen size={18} aria-hidden />
      </RailButton>
      <div className="mt-auto flex shrink-0 flex-col gap-1">
        {update?.updateAvailable && (
          <RailButton label={`Update v${update.latest}`} title={`Update v${update.latest}`} expanded={expanded} onClick={() => { openSettingsAt("general"); onNavigate("settings"); }}>
            <ArrowDownToLine size={18} aria-hidden className="text-[var(--v2-accent)]" />
          </RailButton>
        )}
        <RailButton label="Settings" title="Settings" active={screen === "settings"} expanded={expanded} onClick={() => onNavigate("settings")}>
          <Settings size={18} aria-hidden />
        </RailButton>
      </div>
      <button type="button" aria-label={action} title={action} onClick={toggle}
        className={`mb-2.5 flex h-10 shrink-0 items-center rounded-lg border-0 bg-transparent text-[var(--v2-muted)] hover:bg-[var(--v2-raised)] hover:text-[var(--v2-text)] ${expanded ? "w-full gap-2.5 px-2" : "w-10 justify-center"}`}>
        <span className="flex w-[26px] shrink-0 items-center justify-center">
          {expanded ? <ChevronsLeft size={18} aria-hidden /> : <ChevronsRight size={18} aria-hidden />}
        </span>
        {expanded && <span className="min-w-0 flex-1 truncate text-left text-v2-base">{action}</span>}
      </button>
    </nav>
  );
}

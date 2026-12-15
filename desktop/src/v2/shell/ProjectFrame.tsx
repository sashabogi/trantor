import { Icon as UIIcon } from "../ui/Icon";
// Project lenses share keyboard navigation and overflow behavior with the other tab strips.
import { type CSSProperties, type ReactNode } from "react";
import { AlertTriangle, CircleX, Columns3, LayoutPanelLeft, Network, Radio, Rss } from "lucide-react";
import type { HubClient } from "../../shared/api/client";
import { useTasks } from "../../shared/tasks";
import { LENS_LABEL, LENS_SCREENS, type LensScreen, type Navigate } from "../routes";
import { MODE_CONFIG, useShellMode } from "./shellMode";
import { ciFailed, useCiStatus } from "./ciStatus";
import { useProjectDecisions } from "./decisions";
import { Tabs } from "../ui/Tabs";
import { PROJECT_HUE_RING } from "../ui/identity";
import { setInboxProject } from "./inboxIntent";

const LENS_ICON = {
  workspace: <UIIcon icon={LayoutPanelLeft} size={14} aria-hidden />,
  graph: <UIIcon icon={Network} size={14} aria-hidden />,
  board: <UIIcon icon={Columns3} size={14} aria-hidden />,
  feed: <UIIcon icon={Rss} size={14} aria-hidden />,
  bus: <UIIcon icon={Radio} size={14} aria-hidden />,
} as const satisfies Record<LensScreen, ReactNode>;

const CLOSED = new Set(["done", "archived", "cancelled", "rejected"]);

function LensTabs({ lens, openCards, onNavigate, order = LENS_SCREENS, ciRed, summary }: {
  lens: LensScreen; openCards: number | null; onNavigate: Navigate;
  /** Tabs left to right; a mode may put its own lens first (#14070). */
  order?: readonly LensScreen[];
  /** #14590: the project's CI run failed; #14619: the red mark rides Workspace, where the checkout health line has the details. */
  ciRed?: boolean;
  summary?: ReactNode;
}) {
  return <Tabs label="Lenses" variant="lenses" activation="manual" activeId={lens} onSelect={onNavigate}
    pane="var(--v2-panel)" barClassName="v2-lens-bar" end={summary}
    tabs={order.map(id => ({ id, label: LENS_LABEL[id], leading: LENS_ICON[id],
      sub: id === "workspace" && ciRed ? <UIIcon icon={CircleX} size={14} data-ci-failed role="img" aria-label="CI failed" className="text-[var(--v2-bad)]" />
        : id === "board" && openCards != null ? <span className="rounded-md bg-[var(--v2-raised)] px-1.5 text-v2-small">{openCards}</span> : undefined,
    }))} />;
}

/** Stable identity uses only the eight non-status hues; explicit colours take precedence. */
export function shellProjectHue(project: string, override?: string): string {
  if (override) return override;
  if (project === "trantor") return "var(--v2-project-hue-10)";
  const hues = PROJECT_HUE_RING.filter(hue => !hue.reserved);
  let hash = 0;
  for (const char of project) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hues[hash % hues.length].color;
}

export function shellProjectStyle(project: string): CSSProperties & { "--v2-project-color": string } {
  return { "--v2-project-color": shellProjectHue(project) };
}

/** #14590: the one place a project's waiting decisions show beside the lenses; detail lives in the Inbox. */
function DecisionsButton({ client, project, onNavigate }: { client: HubClient; project: string; onNavigate: Navigate }) {
  const { count } = useProjectDecisions(client, project);
  if (count === 0) return <span className="text-v2-small text-[var(--v2-muted)]">no decisions in {project}</span>;
  const label = `${count} ${count === 1 ? "decision" : "decisions"} in ${project}`;
  return (
    <button type="button" aria-label={`${label}, review`} onClick={() => { setInboxProject(project); onNavigate("inbox"); }}
      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--v2-warn-edge)] bg-[var(--v2-warn-soft)] px-2.5 py-1 text-v2-body text-[var(--v2-warn)]">
      <UIIcon icon={AlertTriangle} size={14} aria-hidden />{label}<span className="font-medium text-[var(--v2-text-2)]">Review</span>
    </button>
  );
}

export type ProjectFrameProps = {
  client: HubClient;
  project: string;
  lens: LensScreen;
  onNavigate: Navigate;
  /** #14256: screen actions sit beside the lens tabs to preserve the overview's single row. */
  actions?: ReactNode;
  /** A status strip under the lens tabs (#13984). */
  notice?: ReactNode;
  children: ReactNode;
};

export function ProjectFrame({ client, project, lens, onNavigate, actions, notice, children }: ProjectFrameProps) {
  const cards = useTasks(client, project);
  const ci = useCiStatus(project);
  const open = cards.filter(c => !CLOSED.has(c.status)).length;
  const { lenses } = MODE_CONFIG[useShellMode()];
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <LensTabs lens={lens} openCards={open} onNavigate={onNavigate} order={lenses} ciRed={ciFailed(ci)}
        summary={<><DecisionsButton client={client} project={project} onNavigate={onNavigate} />{actions}</>} />
      {notice}
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">{children}</div>
    </div>
  );
}

// The lens tabs row from the Workspace artboard, shared by every in-project screen (#v2-F). #14590: no header band above it.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Code2, Columns3, LayoutPanelLeft, Network, Radio, Rss } from "lucide-react";
import type { HubClient } from "../../shared/api/client";
import { useTasks } from "../../shared/tasks";
import { LENS_LABEL, LENS_SCREENS, type LensScreen, type Navigate } from "../routes";
import { MODE_CONFIG, useShellMode } from "./shellMode";
import { ciFailed, useCiStatus } from "./ciStatus";
import { useProjectDecisions } from "./decisions";
import { setInboxProject } from "./inboxIntent";

const LENS_ICON = {
  workspace: <LayoutPanelLeft size={13} aria-hidden />,
  code: <Code2 size={13} aria-hidden />,
  graph: <Network size={13} aria-hidden />,
  board: <Columns3 size={13} aria-hidden />,
  feed: <Rss size={13} aria-hidden />,
  bus: <Radio size={13} aria-hidden />,
} as const satisfies Record<LensScreen, ReactNode>;

const CLOSED = new Set(["done", "archived", "cancelled", "rejected"]);

function LensTabs({ lens, openCards, onNavigate, order = LENS_SCREENS, ciRed, summary }: {
  lens: LensScreen; openCards: number | null; onNavigate: Navigate;
  /** Tabs left to right; a mode may put its own lens first (#14070). */
  order?: readonly LensScreen[];
  /** #14590: the project's CI run failed; a small red mark on Code points at the details. */
  ciRed?: boolean;
  summary?: ReactNode;
}) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const row = useRef<HTMLDivElement | null>(null);
  const [clipped, setClipped] = useState(false);
  // #14591: re-measure after every render — the order, the count chip and the summary all resize the
  // row. The fade says tabs continue past the right edge, so it hides once scrolled to the end.
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const measure = () => setClipped(el.scrollWidth - el.clientWidth - el.scrollLeft > 1);
    measure();
    el.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    return () => { el.removeEventListener("scroll", measure); window.removeEventListener("resize", measure); };
  });
  const tabbable = Math.max(order.indexOf(lens), 0);
  const key = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const count = order.length;
    const to = e.key === "ArrowRight" ? (i + 1) % count : e.key === "ArrowLeft" ? (i - 1 + count) % count : -1;
    if (to < 0) return;
    e.preventDefault();
    onNavigate(order[to]);
    buttons.current[to]?.focus();
  };
  return (
    // #14591 (artboard 29 section A): the lenses get a 44px band of their own — distinct background,
    // strong bottom edge — and the right end stays free for the 29c decisions button.
    <div className="relative shrink-0 border-b border-[var(--v2-edge-2)] bg-[var(--v2-panel-2)]">
      <div ref={row} role="tablist" aria-label="Lenses"
        className={`flex h-11 items-center gap-1 overflow-x-auto overflow-y-hidden px-5`}>
        {order.map((l, i) => {
          const on = l === lens;
          return (
            <button key={l} type="button" role="tab" aria-selected={on} tabIndex={i === tabbable ? 0 : -1}
              ref={el => { buttons.current[i] = el; }} onClick={() => onNavigate(l)} onKeyDown={e => key(e, i)}
              className={`inline-flex h-[30px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border-0 px-3 text-v2-base ${
                on ? "bg-[var(--v2-hover)] font-semibold text-[var(--v2-text)] shadow-[inset_0_-2px_0_var(--v2-accent)]"
                  : "bg-transparent font-normal text-[var(--v2-text-2)] hover:bg-[var(--v2-row-hover)] hover:text-[var(--v2-text)]"}`}>
              {LENS_ICON[l]}{LENS_LABEL[l]}
              {l === "code" && ciRed && <span data-ci-failed role="img" aria-label="CI failed" title="CI failed on the project's last run"
                className="h-[7px] w-[7px] rounded-full bg-[var(--v2-bad)]" />}
              {l === "board" && openCards != null && (
                <span className="rounded-lg bg-[var(--v2-edge)] px-1.5 text-v2-micro">{openCards}</span>
              )}
            </button>
          );
        })}
        {summary != null && <div className="ml-auto flex shrink-0 items-center gap-2 whitespace-nowrap pl-3 text-v2-body text-[var(--v2-muted)]">{summary}</div>}
      </div>
      {clipped && <span aria-hidden data-lens-overflow className="pointer-events-none absolute inset-y-0 right-0 w-8"
        style={{ background: "linear-gradient(90deg, transparent, var(--v2-panel-2))" }} />}
    </div>
  );
}

/** #14590: the one place a project's waiting decisions show beside the lenses; detail lives in the Inbox. */
function DecisionsButton({ client, project, onNavigate }: { client: HubClient; project: string; onNavigate: Navigate }) {
  const { count } = useProjectDecisions(client, project);
  if (count === 0) return <span className="text-v2-small text-[var(--v2-muted)]">no decisions in {project}</span>;
  const label = `${count} ${count === 1 ? "decision" : "decisions"} in ${project}`;
  return (
    <button type="button" aria-label={`${label}, review`} onClick={() => { setInboxProject(project); onNavigate("inbox"); }}
      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--v2-warn-edge)] bg-[var(--v2-warn-soft)] px-2.5 py-1 text-v2-body text-[var(--v2-warn)]">
      <span aria-hidden>●</span>{label}<span className="font-medium text-[var(--v2-text-2)]">Review</span>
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

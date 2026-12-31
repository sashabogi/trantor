import { Icon as UIIcon } from "../Icon";
import { useActivePane } from "../useActivePane";
// Developer mode's bottom panel frame; terminal, output and problems bodies arrive as props (#14071).
// #14241: the top-edge handle is the shared Splitter, and the header tabs ride the shared Tabs bar.
// #14512: closed renders nothing — the top bar's bottom toggle (and Ctrl+`) brings it back.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Maximize2, Minimize2, X } from "lucide-react";
import { useShellMode } from "../../shell/shellMode";
import { usePanelSlot } from "../../shell/panelSlots";
import { BOTTOM_PANEL_EVENT, MIN_HEIGHT, clampHeight, maxHeight, useBottomPanelState, type BottomPanelTab } from "./state";
import { Splitter } from "../Splitter";
import { Tabs } from "../Tabs";

type PanelTab = { id: BottomPanelTab; label: string; body: ReactNode };

/** #14619: Agent is the selected seat's own session view, a different target from an operator shell. */
export function BottomPanel({ project, terminal, agent, output, problems, onShowAgent, minContentAbove }: { project: string; onShowAgent?: () => void; terminal?: ReactNode; agent?: ReactNode; output?: ReactNode; problems?: ReactNode; minContentAbove?: number }) {
  const pane = useActivePane();
  const mode = useShellMode();
  const state = useBottomPanelState(mode, project);
  const panel = useRef<HTMLDivElement | null>(null);
  const tabs = ([
    { id: "agent", label: "Agent", body: agent },
    { id: "terminal", label: "Terminal", body: terminal },
    { id: "output", label: "Output", body: output },
    { id: "problems", label: "Problems", body: problems },
  ] satisfies PanelTab[]).filter(tab => tab.body !== undefined && tab.body !== null);
  usePanelSlot("bottom", tabs.length ? { open: state.open, toggle: state.toggleOpen } : null);
  const [visited, setVisited] = useState<Set<BottomPanelTab>>(() => new Set());
  // A relocated Agent tab should not start an operator shell just by opening Workspace.
  const selected = tabs.find(tab => tab.id === state.activeTab)
    ?? (onShowAgent && tabs.find(tab => tab.id === "output")) ?? tabs[0];
  useEffect(() => {
    if (selected) setVisited(tabs => tabs.has(selected.id) ? tabs : new Set([...tabs, selected.id]));
  }, [selected?.id]);
  const [columnHeight, setColumnHeight] = useState(() => window.innerHeight);
  const [tabsHeight, setTabsHeight] = useState(0);
  useLayoutEffect(() => {
    const column = panel.current?.parentElement;
    const tabsBar = column?.querySelector<HTMLElement>("[data-center-tabs]") ?? null;
    const measure = () => {
      setColumnHeight(column?.getBoundingClientRect().height || window.innerHeight);
      setTabsHeight(tabsBar?.getBoundingClientRect().height || 0);
    };
    measure();
    const observer = column && "ResizeObserver" in window ? new ResizeObserver(measure) : null;
    if (column) observer?.observe(column);
    if (tabsBar) observer?.observe(tabsBar);
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [state.open, state.maximised, tabs.length, minContentAbove]);
  const reserve = minContentAbove === undefined ? undefined : minContentAbove + Math.max(40, Math.ceil(tabsHeight));
  const height = clampHeight(state.height, columnHeight, reserve);

  useEffect(() => {
    if (!tabs.length) return;
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (!event.ctrlKey || event.altKey || event.metaKey || (event.code !== "Backquote" && event.key !== "`")) return;
      event.preventDefault();
      state.toggleOpen();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [tabs.length, state.toggleOpen]);

  useEffect(() => {
    if (!tabs.length) return;
    const onAction = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      if (event.detail === "toggle") state.toggleOpen();
      else if (event.detail === "show-terminal") { state.setOpen(true); state.setActiveTab("terminal"); }
      else if (event.detail === "show-agent" && onShowAgent) onShowAgent();
      else if (event.detail === "show-agent") { state.setOpen(true); state.setActiveTab("agent"); }
    };
    window.addEventListener(BOTTOM_PANEL_EVENT, onAction);
    return () => window.removeEventListener(BOTTOM_PANEL_EVENT, onAction);
  }, [tabs.length, state.toggleOpen, state.setOpen, state.setActiveTab, onShowAgent]);

  if (!tabs.length) return null;
  if (!state.open) return null;
  return (
    // #14250: the panel is a pane in the column's 6px gap; the wrapper stays unclipped so the splitter strip lives in the gap.
    <div ref={panel} className={state.maximised ? "shrink-0" : "relative flex shrink-0 flex-col"}
      style={state.maximised ? undefined : { height }}>
      {!state.maximised && <Splitter orientation="rows" edge="top" label="Resize bottom panel"
        title="Drag to resize, double-click to reset, or use the up and down arrow keys"
        value={height} min={MIN_HEIGHT} max={maxHeight(columnHeight, reserve)}
        onChange={state.setHeight} onCommit={state.commitHeight} onReset={state.resetHeight} />}
      <section {...pane} aria-label="Bottom panel" className={state.maximised
        ? "absolute inset-0 z-40 flex min-h-0 flex-col overflow-hidden rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel)]"
        : "flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel)]"}>
        <Header tabs={tabs} selected={selected} maximised={state.maximised} onTab={state.setActiveTab}
          onMaximise={state.toggleMaximised} onClose={() => state.setOpen(false)} />
        {tabs.map(tab => <div key={tab.id} role="tabpanel" id={`bottom-panel-${tab.id}`} aria-labelledby={`bottom-panel-tab-${tab.id}`}
          hidden={tab.id !== selected.id} inert={tab.id !== selected.id} className="min-h-0 flex-1 overflow-auto">
          {(tab.id === selected.id || visited.has(tab.id)) && tab.body}
        </div>)}
      </section>
    </div>
  );
}

function Header({ tabs, selected, maximised, onTab, onMaximise, onClose }: {
  tabs: PanelTab[]; selected: PanelTab; maximised: boolean;
  onTab: (tab: BottomPanelTab) => void; onMaximise: () => void; onClose: () => void;
}) {
  return (
    <Tabs label="Bottom panel tabs" pane="var(--v2-panel)" barClassName="h-9 pl-2 pr-1"
      tabs={tabs.map(tab => ({ id: tab.id, label: tab.label, buttonId: `bottom-panel-tab-${tab.id}`, controls: `bottom-panel-${tab.id}` }))}
      activeId={selected.id} onSelect={onTab}
      end={<>
        <button type="button" aria-label={maximised ? "Restore bottom panel" : "Maximise bottom panel"}
          title={maximised ? "Restore bottom panel" : "Maximise bottom panel"} onClick={onMaximise}
          className="v2-hover inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--v2-muted)]">
          {maximised ? <UIIcon icon={Minimize2} size={14} aria-hidden /> : <UIIcon icon={Maximize2} size={14} aria-hidden />}
        </button>
        <button type="button" aria-label="Close bottom panel" title="Close bottom panel (Ctrl+`)" onClick={onClose}
          className="v2-hover inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--v2-muted)]">
          <UIIcon icon={X} size={14} aria-hidden />
        </button>
      </>} />
  );
}

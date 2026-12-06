import { X } from "lucide-react";
import { IconButton } from "../../ui/IconButton";
import { Select } from "../../ui/Select";
import { useEscape } from "../../ui/useEscape";
import { USER_AGENTS, zoomPercent, zoomStep, type BrowserState } from "./browserModel";

const CONTROL = "v2-hover rounded-md border border-[var(--v2-edge-2)] bg-[var(--v2-side)] px-2 py-1 text-v2-body text-[var(--v2-text)]";

export function BrowserSettings({ state, onUserAgent, onZoom, onFit, onClose }: {
  state: BrowserState;
  onUserAgent: (preset: string) => void;
  onZoom: (level: number | null) => void;
  onFit: () => void;
  onClose: () => void;
}) {
  useEscape(onClose);
  return <div role="dialog" aria-label="Browser settings"
    className="absolute right-0 top-full z-30 mt-1 flex w-[min(360px,80vw)] flex-col gap-3 rounded-xl border border-[var(--v2-edge-2)] bg-[var(--v2-panel-2)] p-3 shadow-lg">
    <div className="flex items-center justify-between text-v2-body font-medium">
      Browser settings
      <IconButton label="Close browser settings" title="Close (Esc)" size={22} onClick={onClose}><X size={12} aria-hidden /></IconButton>
    </div>
    <p className="m-0 text-v2-small text-[var(--v2-muted)]">Zoom and user agent are saved for this project.</p>
    <label className="flex items-center justify-between gap-2 text-v2-body">
      User agent
      <Select aria-label="Browser user agent" value={state.user_agent} onChange={e => onUserAgent(e.target.value)}>
        {USER_AGENTS.map(preset => <option key={preset} value={preset}>{preset}</option>)}
      </Select>
    </label>
    <p className="m-0 text-v2-small text-[var(--v2-muted)]">Changing the user agent reloads open pages. A mobile device preset overrides it until you return to Fit.</p>
    <div className="flex items-center gap-2 text-v2-body">
      <span className="flex-1">Zoom · {zoomPercent(state.zoom)}</span>
      <button type="button" aria-label="Settings zoom out" className={CONTROL} onClick={() => onZoom(zoomStep(state.zoom, -1))}>−</button>
      <button type="button" aria-label="Settings zoom in" className={CONTROL} onClick={() => onZoom(zoomStep(state.zoom, 1))}>+</button>
      <button type="button" className={CONTROL} onClick={() => onZoom(null)}>Reset zoom</button>
    </div>
    <div className="flex items-center justify-between gap-2 text-v2-body">
      <span>{state.emulation ? `${state.emulation.name} · ${state.emulation.w}×${state.emulation.h}` : "Page fits the pane"}</span>
      {state.emulation && <button type="button" className={CONTROL} onClick={onFit}>Fit the pane</button>}
    </div>
    <p className="m-0 text-v2-small text-[var(--v2-muted)]">Device size lasts this session. Relaunching fits the pane again.</p>
  </div>;
}

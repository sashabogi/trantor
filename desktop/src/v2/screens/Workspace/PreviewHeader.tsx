import { ChevronDown, Globe } from "lucide-react";
import { Icon } from "../../ui/Icon";
import { Select } from "../../ui/Select";
import { SeatAstronaut } from "../../ui/SeatAstronaut";
import { previewName, previewPort } from "./previewStore";
import type { PreviewDock } from "./usePreviewDock";

export function PreviewHeader({ dock }: { dock: PreviewDock }) {
  const { active, running } = dock;
  return <div className="flex min-w-0 flex-1 items-center gap-1.5">
    {active ? <SeatAstronaut vendor={active.seat} name={active.label} state={active.running ? "working" : "idle"} size={22} />
      : <Icon icon={Globe} size={16} aria-hidden />}
    <label className="v2-hover relative flex min-w-0 items-center gap-1 rounded-md px-1 py-1">
      <span className="truncate text-v2-body font-semibold">{active ? previewName(active) : "Browser"}</span>
      {active && <span className="v2-mono text-[var(--v2-muted)]">:{previewPort(active)}</span>}
      {running.length > 0 && <>
        <Icon icon={ChevronDown} size={12} aria-hidden />
        <Select aria-label="Running previews" title="Running previews" value={active?.running ? running.indexOf(active) : ""}
          className="absolute inset-0 w-full cursor-pointer opacity-0 focus-visible:opacity-100"
          onChange={e => { const p = running[Number(e.target.value)]; if (p) void dock.choose(p); }}>
          {!active?.running && <option value="" disabled>Running previews</option>}
          {running.map((p, i) => <option key={p.seat + p.url} value={i}>{previewName(p)} :{previewPort(p)}</option>)}
        </Select>
      </>}
    </label>
    {active?.running && <span className="inline-flex items-center gap-1 text-v2-small text-[var(--v2-ok)]">
      <span aria-hidden className="size-1.5 rounded-full bg-current" />live
    </span>}
  </div>;
}

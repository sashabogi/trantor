import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { readMode, type Mode } from "../../shell/shellMode";
import { Icon } from "../../ui/Icon";
import { IconButton } from "../../ui/IconButton";
import { Input } from "../../ui/Input";
import { Seg } from "../../ui/Seg";
import { DEFAULT_SIZES, MINIMA } from "../../ui/layoutAllocator";
import { defaultSize, saveDefaultWidth, type Side } from "../Workspace/layoutState";

const MODES = [
  { value: "orchestrator", label: "Orchestrator" },
  { value: "mixed", label: "Mixed" },
  { value: "developer", label: "Developer" },
] as const;

function WidthField({ mode, side, label }: { mode: Mode; side: Side; label: string }) {
  const [width, setWidth] = useState(() => String(defaultSize(mode, side)));
  const [error, setError] = useState("");
  const min = MINIMA[side];
  const save = (value: number) => {
    if (!Number.isSafeInteger(value) || value < min) {
      setError(`Enter a whole number of at least ${min}.`);
      return;
    }
    if (!saveDefaultWidth(mode, side, value)) {
      setError("Could not save this width. Try again.");
      return;
    }
    setWidth(String(value));
    setError("");
  };
  return <div className="flex min-w-0 items-end gap-1">
    <Input type="number" label={`${label} column (px)`} min={min} value={width} error={error}
      onChange={event => { setWidth(event.target.value); setError(""); }}
      onBlur={event => { if (width !== String(defaultSize(mode, side))) save(event.currentTarget.valueAsNumber); }}
      onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }} />
    <IconButton label={`Reset ${label.toLowerCase()} column default`} title={`Restore ${DEFAULT_SIZES[side]} px`} onClick={() => save(DEFAULT_SIZES[side])}>
      <Icon icon={RotateCcw} size={14} aria-hidden />
    </IconButton>
  </div>;
}

export function WorkspaceLayoutSettings() {
  const [mode, setMode] = useState(readMode);
  return <fieldset className="v2-settings-row border-0 border-b border-[var(--v2-edge)]">
    <legend className="text-v2-base font-medium text-[var(--v2-text)]">Workspace column widths</legend>
    <p className="text-v2-body text-[var(--v2-muted)]">
      Choose defaults for each mode. The center fills the remaining space. Saved project widths take priority until you run Reset layout.
    </p>
    <div className="flex flex-wrap items-end gap-3">
      <Seg<Mode> label="Workspace defaults for mode" options={MODES} value={mode} onChange={setMode} />
      <div key={mode} className="grid grid-cols-2 gap-3">
        <WidthField mode={mode} side="left" label="Left" />
        <WidthField mode={mode} side="chat" label="Right" />
      </div>
    </div>
  </fieldset>;
}

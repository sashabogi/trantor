import { Monitor, Smartphone, Tablet } from "lucide-react";
import { Icon } from "../../ui/Icon";
import { Tooltip } from "../../ui/Tooltip";
import type { BrowserDevice } from "./browserModel";
import { DEVICE_CHOICES, deviceChoice } from "./browserDevicePreference";

const icons = { Desktop: Monitor, Tablet, Phone: Smartphone };
export function BrowserDeviceControl({ device, narrow, onChange }: {
  device: BrowserDevice | null;
  narrow: boolean;
  onChange: (device: BrowserDevice | null) => void;
}) {
  const selected = deviceChoice(device);
  return <div role="group" aria-label="Device size" className="inline-flex shrink-0 items-center rounded-md border border-[var(--v2-edge)] p-0.5">
    {DEVICE_CHOICES.map(choice => <Tooltip key={choice.label} content={choice.device ? `${choice.label} · ${choice.device.w} × ${choice.device.h}` : "Desktop · fill the pane"}>
      <button type="button" aria-label={choice.label} aria-pressed={selected === choice.label}
        onClick={() => onChange(choice.device)}
        className={`v2-control inline-flex h-6 items-center gap-1 rounded px-1.5 text-v2-small ${selected === choice.label ? "bg-[var(--v2-accent-soft)] text-[var(--v2-text)]" : "text-[var(--v2-muted)] hover:bg-[var(--v2-raised)]"}`}>
        <Icon icon={icons[choice.label]} size={14} aria-hidden />
        <span className={narrow ? "hidden" : "hidden @[800px]/browser-toolbar:inline"}>{choice.label}</span>
      </button>
    </Tooltip>)}
  </div>;
}

import { useEffect, useRef, useState } from "react";
import { Monitor, Smartphone, Tablet } from "lucide-react";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/Icon";
import { Tooltip } from "../../ui/Tooltip";
import { useEscape } from "../../ui/useEscape";
import { MENU_ROW, MENU_SURFACE, menuKeys } from "./ActionMenu";
import { DEVICE_PRESETS, type BrowserDevice } from "./browserModel";
import { deviceChoice, type DeviceGroup } from "./browserDevicePreference";

const icons = { Desktop: Monitor, Tablet, Phone: Smartphone };
const groups: DeviceGroup[] = ["Desktop", "Tablet", "Phone"];
export function BrowserDeviceControl({ device, narrow, onChange, onOverlayChange, align = "right" }: {
  align?: "left" | "right";
  device: BrowserDevice | null;
  narrow: boolean;
  onChange: (device: BrowserDevice | null) => void;
  onOverlayChange?: (open: boolean) => void;
}) {
  const selected = deviceChoice(device);
  const [group, setGroup] = useState<DeviceGroup | null>(null);
  const [custom, setCustom] = useState(false);
  const [width, setWidth] = useState("393");
  const [height, setHeight] = useState("852");
  const root = useRef<HTMLDivElement>(null);
  const close = () => { setGroup(null); setCustom(false); };
  useEscape(close, group !== null, 100);
  useEffect(() => {
    onOverlayChange?.(group !== null);
    return () => onOverlayChange?.(false);
  }, [group, onOverlayChange]);
  useEffect(() => {
    if (!group) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) close();
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [group]);
  const pick = (next: BrowserDevice | null) => { onChange(next); close(); };
  const validSize = Number.isSafeInteger(Number(width)) && Number(width) >= 50 && Number(width) <= 10000 && Number.isSafeInteger(Number(height)) && Number(height) >= 50 && Number(height) <= 10000;
  return <div ref={root} role="group" aria-label="Device size" className="relative inline-flex shrink-0 items-center rounded-md border border-[var(--v2-edge)] p-0.5">
    {groups.map(label => <Tooltip key={label} content={label === "Desktop" ? "Desktop · fill the pane or choose a preset" : `${label} presets`}>
      <button type="button" aria-label={label} aria-pressed={selected === label} aria-haspopup="menu" aria-expanded={group === label}
        onClick={() => {
          if (group === label) { close(); return; }
          if (label === "Desktop") onChange(null);
          setCustom(false); setGroup(label);
        }}
        className={`v2-control inline-flex h-6 items-center gap-1 rounded px-1.5 text-v2-small ${selected === label ? "bg-[var(--v2-accent-soft)] text-[var(--v2-text)]" : "text-[var(--v2-muted)] hover:bg-[var(--v2-raised)]"}`}>
        <Icon icon={icons[label]} size={14} aria-hidden />
        <span className={narrow ? "hidden" : "hidden @[800px]/browser-toolbar:inline"}>{label}</span>
      </button>
    </Tooltip>)}
    {group && <div role="menu" aria-label={`${group} presets`} onKeyDown={event => { if (!(event.target instanceof HTMLInputElement)) menuKeys(event); }}
      className={`absolute ${align === "left" ? "left-0" : "right-0"} top-full z-30 mt-1 w-64 ${MENU_SURFACE}`}>
      {group === "Desktop" && <button type="button" role="menuitemradio" aria-checked={device === null} onClick={() => pick(null)} className={MENU_ROW}>Fit to column</button>}
      {DEVICE_PRESETS.filter(preset => deviceChoice(preset) === group).map(preset => <button key={preset.name} type="button" role="menuitemradio"
        aria-label={preset.name} aria-checked={device?.name === preset.name && device.w === preset.w && device.h === preset.h}
        onClick={() => pick(preset)} className={MENU_ROW}>
        <span className="flex-1">{preset.name}</span><span className="v2-mono text-v2-small text-[var(--v2-muted)]">{preset.w} by {preset.h}</span>
      </button>)}
      <button type="button" role="menuitem" className={MENU_ROW} onClick={() => {
        setWidth(String(device?.w ?? 393)); setHeight(String(device?.h ?? 852)); setCustom(true);
      }}>Custom W x H…</button>
      {custom && <form aria-label="Custom device size" className="flex flex-wrap items-center gap-2 p-2" onSubmit={event => {
        event.preventDefault();
        if (validSize) pick({ name: "Custom", w: Number(width), h: Number(height), mobile: false });
      }}>
        <label className="text-v2-small">W <input aria-label="Custom width" type="number" min="50" max="10000" step="1" value={width} onChange={event => setWidth(event.target.value)} className="v2-control w-16 rounded border border-[var(--v2-edge)] bg-[var(--v2-panel)] px-1" /></label>
        <label className="text-v2-small">H <input aria-label="Custom height" type="number" min="50" max="10000" step="1" value={height} onChange={event => setHeight(event.target.value)} className="v2-control w-16 rounded border border-[var(--v2-edge)] bg-[var(--v2-panel)] px-1" /></label>
        <Button type="submit" size="sm" disabled={!validSize}>Apply size</Button>
      </form>}
    </div>}
  </div>;
}

import { shellProjectHue } from "../shell/ProjectFrame";
// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Machines as AgentMachines } from "../screens/Agents/Machines";
import { Machines as DashboardMachines } from "../screens/Dashboard/Panels";
import { MachinesPopover } from "../shell/MachinesPopover";
import { DailyChart } from "../screens/Usage/DailyChart";
import { VENDORS, type DailyBar } from "../screens/Usage/model";
import { hueOf } from "../../shared/Avatar";
import { projectGradient, PROJECT_HUE_RING } from "./identity";

const dom = (html: string) => { const el = document.createElement("div"); el.innerHTML = html; return el; };
describe("identity and meter consistency (#16331)", () => {
  it.each([685, 100, 0, Number.NaN])("shows the same honest load %s on all three machine surfaces", pct => {
    const report = { staleAfterMs: 90000, machines: [{ machine: "studio-mac", cpuPct: pct, memUsed: 8 * 2 ** 30, memTotal: 32 * 2 ** 30, ts: Date.now() }] };
    const views = [<AgentMachines report={report} views={[]} />, <DashboardMachines report={report} peers={[]} />,
      <MachinesPopover report={report} history={{}} peers={[]} machineList={[]} loadWarnPct={100} memWarnPct={85} onClose={() => {}} />];
    const meters = views.map(view => dom(renderToStaticMarkup(view)).querySelector('[data-machine-load]'));
    for (const meter of meters) {
      expect(meter).not.toBeNull();
      expect(meter?.textContent).toBe(`Load${Number.isNaN(pct) ? "unavailable" : `${pct}%`}`);
      if (Number.isNaN(pct)) expect(meter?.querySelector('[role="meter"]')).toBeNull();
      else expect(meter?.querySelector('[role="meter"]')?.getAttribute("aria-valuenow")).toBe(String(pct));
    }
    expect(meters.map(m => m?.innerHTML)).toEqual([meters[0]?.innerHTML, meters[0]?.innerHTML, meters[0]?.innerHTML]);
  });
  it("gives every chart vendor its BrandMark and the same colour as its plotted series", () => {
    const row: DailyBar = { day: "2026-12-15", total: 7, byVendor: { Claude: 1, Codex: 1, GLM: 1, Kimi: 1, DeepSeek: 1, Qwen: 1, Gemini: 1, Other: 0 } };
    const el = dom(renderToStaticMarkup(<DailyChart bars={{ turns: [row], saved: [] }} available={["turns"]} rangeLabel="Today" vendor={null} onVendor={() => {}} />));
    for (const vendor of VENDORS.filter(v => v !== "Other")) {
      const mark = el.querySelector<HTMLElement>(`[aria-label="Filter to ${vendor}"] [data-brand]`);
      const series = el.querySelector<HTMLElement>(`[title="${vendor}: 1"]`);
      expect(mark).not.toBeNull();
      expect(mark?.style.color).toBe(series?.style.background);
    }
  });
  it("projects use the deterministic eight assignable slots, skipping status colours", () => {
    for (let i = 0; i < 100; i++) {
      const name = `project-${i}`;
      let slot = Math.floor(hueOf(name) / 30) % 12;
      while (PROJECT_HUE_RING[slot].reserved) slot = (slot + 1) % 12;
      expect(projectGradient(name)).toContain(PROJECT_HUE_RING[slot].color);
      expect(shellProjectHue(name)).toBe(PROJECT_HUE_RING[slot].color);
    }
  });
});

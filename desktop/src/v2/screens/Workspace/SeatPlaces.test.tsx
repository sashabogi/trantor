// @vitest-environment happy-dom
// #13917 drill on 2.1.62: the orchestrator card said "machine unknown" and the seat tabs carried no machine.
// Every seat tab now names its machine ("this Mac" or "netcup") when the crew spans machines, and the
// orchestrator's Agents card says "this Mac". Fakes sit at the Tauri IPC boundary only.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient } from "../../../shared/api/client";
import type { PaneTarget } from "../../../features/workspace/paneTargets";
import { AgentCard } from "../Agents/AgentCard";
import { SeatStrip } from "./SeatStrip";
import { seatViews } from "./seatModel";
import type { Crew } from "./useCrew";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OWN = "MacBook-Pro-M1";
const crew: Crew = {
  available: [], notice: null, busy: false, dismiss: () => {},
  start: async () => {}, stop: async () => {}, stopHelper: async () => {}, swap: async () => {},
};
const seat = (key: string, machine?: string, orch = false): PaneTarget => ({
  key, label: key, agent: key, brand: orch ? `${OWN}:trantor` : key, session: orch ? `${OWN}:trantor` : `${key}:trantor`,
  online: true, status: "idle", machine, isOrchestrator: orch,
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  mockIPC(command => (command === "machine_id" ? OWN : null));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); });

const strip = (targets: PaneTarget[]) => act(() => {
  root.render(<SeatStrip project="trantor" seats={seatViews(targets, [], [], [], OWN)} selectedKey={targets[0].key} onSelect={() => {}}
    layout="focus" onLayout={() => {}} crew={crew} cards={[]} mayDo={null} needs={{}} />);
});
const tabs = () => [...host.querySelectorAll<HTMLElement>('[role="tablist"][aria-label="Seats"] [role="tab"]')];
const badges = () => [...host.querySelectorAll<HTMLElement>("[data-tab-badge]")].map(b => b.textContent);

describe("seat tabs name their machine (#13917)", () => {
  it("labels the orchestrator and the Mac seat 'this Mac' and the netcup seat 'netcup'", () => {
    strip([seat("orchestrator", undefined, true), seat("claude-4", OWN), seat("glm-5", "netcup")]);
    expect(badges()).toEqual(["this Mac", "this Mac", "netcup"]);
    expect(tabs().map(t => t.getAttribute("aria-label"))).toEqual([
      "orchestrator on this Mac, you", "claude-4 on this Mac, ready", "glm-5 on netcup, ready",
    ]);
  });

  it("shows no badge when every seat runs on this Mac", () => {
    strip([seat("orchestrator", undefined, true), seat("claude-4", OWN)]);
    expect(badges()).toEqual([]);
  });
});

describe("the orchestrator's Agents card names its machine (#13917)", () => {
  it("says 'this Mac', not 'machine unknown', for the host session with no label", async () => {
    await act(async () => {
      root.render(<AgentCard client={new HubClient("http://hub.test")} card={null} plan={null} level={2} onNavigate={() => {}}
        view={{ peer: { session: `${OWN}:trantor`, project: "trantor", lastSeen: Date.now() }, presence: "working", vendor: "Claude", project: "trantor" }} />);
    });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(host.textContent).toContain("this Mac");
    expect(host.textContent).not.toContain("machine unknown");
  });
});

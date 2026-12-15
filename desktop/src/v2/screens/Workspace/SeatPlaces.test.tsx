// @vitest-environment happy-dom
// #13917 drill on 2.1.62: the orchestrator card said "machine unknown" and the seat tabs carried no machine.
// Seat names stay visible; machine placement remains in accessible labels and secondary details.
// The orchestrator's Agents card says "this Mac". Fakes sit at the Tauri IPC boundary only.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient } from "../../../shared/api/client";
import type { PaneTarget } from "../../../features/workspace/paneTargets";
import { AgentCard } from "../Agents/AgentCard";
import { fitTabs, SeatStrip } from "./SeatStrip";
import { seatViews } from "./seatModel";
import type { Crew } from "./useCrew";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OWN = "MacBook-Example";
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

describe("seat tabs name the seat, with the machine secondary (#16331)", () => {
  it("keeps visible seat names while accessible labels name their machines", () => {
    strip([seat("orchestrator", undefined, true), seat("claude-4", OWN), seat("glm-5", "remotehost")]);
    expect(badges()).toEqual(["orchestrator", "claude-4", "glm-5"]);
    expect(tabs().map(t => t.getAttribute("aria-label"))).toEqual([
      "orchestrator on this Mac, you", "claude-4 on this Mac, ready", "glm-5 on remotehost, ready",
    ]);
  });

  it("distinguishes two Codex seats on the same remote machine", () => {
    strip([seat("codex-9", "remotehost"), seat("codex-18", "remotehost")]);
    expect(badges()).toEqual(["codex-9", "codex-18"]);
    expect(tabs().map(t => t.getAttribute("aria-label"))).toEqual([
      "codex-9 on remotehost, ready", "codex-18 on remotehost, ready",
    ]);
  });

  it("keeps seat names visible even when every seat runs on this Mac", () => {
    strip([seat("orchestrator", undefined, true), seat("claude-4", OWN)]);
    expect(badges()).toEqual(["orchestrator", "claude-4"]);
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

// #14516 follow-up (2.1.65 drill at 1200 wide): the strip showed two tabs and scrolled the rest away.
describe("seat tabs that do not fit fold into a +N menu", () => {
  it("fits tabs in order, reserves the +N button, and keeps the selected tab", () => {
    const w = () => 198;
    expect(fitTabs(["a", "b", "c"], w, 1000, "a")).toEqual(["a", "b", "c"]);
    expect(fitTabs(["a", "b", "c", "d", "e"], w, 500, "a")).toEqual(["a", "b"]);
    expect(fitTabs(["a", "b", "c", "d", "e"], w, 500, "e")).toEqual(["a", "e"]);
    expect(fitTabs(["a", "b"], w, 10, "b")).toEqual(["b"]);
  });

  it("shows the tabs that fit beside the actions and lists the rest under +N", async () => {
    // happy-dom has no layout: a seat tab is 200px, each other bar child 100px, the bar 700px wide.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.parentElement?.classList.contains("contents") ? 700 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.querySelector(':scope > [role="tab"]') ? 200 : 100;
    });
    const five = ["orchestrator", "claude-4", "codex-8", "glm-5", "kimi-9"].map((k, i) => seat(k, OWN, i === 0));
    await act(async () => {
      root.render(<SeatStrip project="trantor" seats={seatViews(five, [], [], [], OWN)} selectedKey="kimi-9" onSelect={() => {}}
        layout="focus" onLayout={() => {}} crew={crew} cards={[]} mayDo={null} needs={{}} />);
    });
    expect(tabs().map(t => t.getAttribute("aria-label")?.split(/[ ,]/)[0])).toEqual(["orchestrator", "kimi-9"]);
    const more = host.querySelector<HTMLButtonElement>("[data-tabs-more]");
    expect(more?.textContent).toBe("+3");
    expect(more?.title.split("\n")).toEqual(["claude-4", "codex-8", "glm-5"]);
  });
});

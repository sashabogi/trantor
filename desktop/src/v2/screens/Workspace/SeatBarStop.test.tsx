// @vitest-environment happy-dom
// #14843: Stop seat on a remotehost seat did nothing visible. This drives the real seat bar "..." menu
// with the full pointer sequence a mouse sends, through the real useCrew, down to the Tauri IPC
// (workspace_cli), and reads the notice the operator sees. The only fake is the IPC.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { CrewNotice, SeatBar } from "./SeatBar";
import { onRedrawTerminals } from "../../../features/workspace/terminalRedraw";
import type { SeatView } from "./seatModel";
import { stopFailureReason, useCrew } from "./useCrew";

// SAFETY: React's test-only act flag is not part of the standard globalThis type.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const seat: SeatView = {
  key: "kimi-9:trantor", session: "kimi-9:trantor", agent: "kimi-9", label: "kimi-9", brand: "kimi", machine: "remotehost",
  presence: "ready", words: "idle", isOrchestrator: false,
  target: { key: "kimi-9:trantor", session: "kimi-9:trantor", agent: "kimi-9", label: "kimi-9", brand: "kimi", online: true, isOrchestrator: false, machine: "remotehost" },
};
const AGENTS = JSON.stringify({ agents: [
  { id: "kimi", label: "Kimi", launch: "kimi", cli: "kimi", installed: true, enabled: true, isDefault: false, homepage: "", install: "" },
  { id: "glm", label: "GLM", launch: "glm:zai-coding-plan/glm-5.3", cli: "opencode", installed: true, enabled: true, isDefault: false, homepage: "", install: "" },
] });
let cli: string[][];
let traces: string[];
let downResult: string;
let host: HTMLDivElement;
let root: Root;

function Harness() {
  const crew = useCrew("trantor", () => undefined);
  return (
    <>
      <SeatBar project="trantor" seat={seat} card={undefined} crew={crew} tab="terminal" onTab={() => {}} changed={0} onNavigate={() => {}} onMessage={() => {}} />
      <CrewNotice crew={crew} />
    </>
  );
}

beforeEach(() => {
  cli = [];
  traces = [];
  downResult = JSON.stringify({ ok: true, action: "down", seat: "kimi-9", moved: [] });
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  mockIPC((command, payload) => {
    if (command === "app_log") {
      // SAFETY: app_log is invoked with { line }.
      const { line } = payload as { line: string };
      traces.push(line);
      return null;
    }
    if (command !== "workspace_cli") return null;
    // SAFETY: workspace_cli is invoked with { project, args }.
    const { args } = payload as { args: string[] };
    cli.push(args);
    if (args[0] === "agent-settings") return AGENTS;
    if (args[0] === "balances") return JSON.stringify({ balances: [] });
    if (args[0] === "down" || args[0] === "swap") return downResult;
    return "{}";
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); });

const settle = () => act(async () => { await new Promise(r => setTimeout(r, 20)); });
const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === label || b.getAttribute("aria-label") === label);
/** A real mouse click: pointerdown, mousedown, pointerup, mouseup, click, each bubbling from the target. */
const press = async (label: string) => {
  const el = button(label);
  expect(el, `no "${label}" button`).toBeDefined();
  await act(async () => {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      el!.dispatchEvent(type.startsWith("pointer") ? new PointerEvent(type, { bubbles: true, cancelable: true }) : new MouseEvent(type, { bubbles: true, cancelable: true }));
    }
    el!.click();
  });
  await settle();
};
const notice = () => host.querySelector('[role="status"], [role="alert"]');

it("Redraw terminal in the same menu asks the terminals to draw again", async () => {
  let asked = 0;
  const off = onRedrawTerminals(() => { asked++; });
  await act(async () => root.render(<Harness />));
  await settle();
  await press("More actions for kimi-9");
  await press("Redraw terminal");
  off();
  expect(asked).toBe(1);
  expect(host.querySelector('[role="menu"]')).toBeNull();
});

describe("Stop seat from the seat bar menu (#14843)", () => {
  it("clicking through More > Stop seat > Stop kimi-9 runs trantor down and says stopped", async () => {
    await act(async () => root.render(<Harness />));
    await settle();
    await press("More actions for kimi-9");
    await press("Stop seat");
    expect(host.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("Stop kimi-9?");
    await press("Stop kimi-9");
    expect(cli).toContainEqual(["down", "kimi-9", "--json"]);
    expect(notice()?.textContent).toContain("kimi-9 · stopped");
    expect(host.querySelector('[role="menu"]')).toBeNull();
    // The click leaves a trace in app-trace.log: reached the CLI, and what it answered.
    expect(traces).toEqual(["seat-action trantor kimi-9 stopping", "seat-action trantor kimi-9 stopping ok"]);
  });

  it("a stop that fails shows the CLI's reason with an error border, and it stays", async () => {
    downResult = JSON.stringify({ ok: false, action: "down", seat: "kimi-9", moved: [],
      reason: "— stop incomplete: kimi-9 is still running; the stop failed on remotehost: Permission denied (publickey)" });
    await act(async () => root.render(<Harness />));
    await settle();
    await press("More actions for kimi-9");
    await press("Stop seat");
    await press("Stop kimi-9");
    expect(notice()?.textContent).toContain("kimi-9 · not stopped: kimi-9 is still running; the stop failed on remotehost: Permission denied (publickey)");
    expect(cli.some(a => a[0] === "seat-why")).toBe(false);
    expect(notice()?.className).toContain("--v2-bad");
    expect(traces[traces.length - 1]).toMatch(/^seat-action trantor kimi-9 stopping failed: .*Permission denied/);
  });

  it("Swap agent > GLM goes through the same submenu path", async () => {
    await act(async () => root.render(<Harness />));
    await settle();
    await press("More actions for kimi-9");
    await press("Swap agent");
    await press("GLM");
    expect(cli.some(args => args[0] === "swap")).toBe(false);
    await press("Swap to GLM");
    expect(cli).toContainEqual(["swap", "kimi-9", "glm:zai-coding-plan/glm-5.3", "--json"]);
  });

  it("the notice outlives the seat bar: a stopped seat leaving the strip does not take its notice", async () => {
    function Gone() {
      const crew = useCrew("trantor", () => undefined);
      return (
        <>
          {!crew.notice && <SeatBar project="trantor" seat={seat} card={undefined} crew={crew} tab="terminal" onTab={() => {}} changed={0} onNavigate={() => {}} onMessage={() => {}} />}
          <CrewNotice crew={crew} />
        </>
      );
    }
    await act(async () => root.render(<Gone />));
    await settle();
    await press("More actions for kimi-9");
    await press("Stop seat");
    await press("Stop kimi-9");
    expect(host.querySelector("[data-seat-view-bar]")).toBeNull();
    expect(notice()?.textContent).toContain("kimi-9 · stopped");
  });

  it("stopFailureReason drops the CLI lead and never comes back empty", () => {
    expect(stopFailureReason("— stop incomplete: kimi-9 runs on spare and this machine has no ssh route to it")).toBe("not stopped: kimi-9 runs on spare and this machine has no ssh route to it");
    expect(stopFailureReason(undefined)).toBe("not stopped, and the CLI gave no reason");
  });
});

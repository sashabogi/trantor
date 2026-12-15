// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { SeatPicker } from "../Agents/SeatPicker";
import { CrewSettings } from "../Settings/CrewSettings";
import { CrewNotice } from "./SeatBar";
import { useCrew } from "./useCrew";
import { agentDisabledReason } from "../../../features/workspace/crewControlApi";
import { saveCrewPreferences } from "./crewPreferences";

// SAFETY: React test environment flag enables act diagnostics.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const agent = { id: "codex", label: "Codex", launch: "codex", cli: "codex", installed: true, enabled: true, isDefault: false, homepage: "", install: "" };
let host: HTMLDivElement;
let root: Root;
let commands: string[][];
type CliResult = { ok: boolean; reason?: string };
let result: CliResult;
function Harness() {
  const crew = useCrew("trantor", () => undefined);
  return <><SeatPicker crew={crew} trigger={props => <button {...props}>Add a seat</button>} /><CrewNotice crew={crew} /><span>{crew.controlsVisible ? "Controls shown" : "Controls hidden"}</span></>;
}
beforeEach(() => {
  const memory = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => memory.set(key, value) });
  commands = [];
  result = { ok: true };
  mockIPC((command, payload) => {
    if (command === "app_log") return null;
    // SAFETY: the tested CLI bridges pass an argument array in their IPC payload.
    const { args } = payload as { args: string[] };
    if (command === "machine_cli") return JSON.stringify({ ok: true, local: "mac", machines: [{ label: "buildbox", name: "Build server", available: true }] });
    commands.push(args);
    if (args[0] === "agent-settings") return JSON.stringify({ agents: [agent] });
    if (args[0] === "balances") return JSON.stringify({ balances: [] });
    if (args[0] === "seat-why") return JSON.stringify({ state: "stopped", why: "", advice: "" });
    return JSON.stringify(result);
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); });
async function click(label: string) {
  const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === label || b.getAttribute("aria-label") === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}
it("starts the selected agent with the default machine and chosen difficulty through workspace_cli", async () => {
  saveCrewPreferences({ visible: true, machine: "buildbox" });
  await act(async () => root.render(<Harness />));
  await click("Add a seat");
  await click("Difficulty: medium"); await click("hard");
  await click("Codex");
  expect(commands).toContainEqual(["up", "codex", "--json", "--machine", "buildbox", "--difficulty", "hard"]);
  expect(host.textContent).toContain("codex · done");
});
it("lets this machine override the remote default and shows a CLI refusal", async () => {
  saveCrewPreferences({ visible: true, machine: "buildbox" });
  result = { ok: false, reason: "Policy refused this machine" };
  await act(async () => root.render(<Harness />));
  await click("Add a seat"); await click("Machine: Build server"); await click("This machine"); await click("Codex");
  expect(commands).toContainEqual(["up", "codex", "--json", "--difficulty", "medium"]);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Policy refused this machine");
});
it("persists settings and updates mounted crew consumers", async () => {
  await act(async () => root.render(<><CrewSettings /><Harness /></>));
  await click("Show crew controls in Workspace");
  expect(host.textContent).toContain("Controls hidden");
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Default machine for new seats"]');
  expect(select).not.toBeNull();
  await act(async () => { select!.value = "buildbox"; select!.dispatchEvent(new Event("change", { bubbles: true })); });
  await click("Add a seat"); await click("Codex");
  expect(commands).toContainEqual(["up", "codex", "--json", "--machine", "buildbox", "--difficulty", "medium"]);
});
it("describes exhausted quota with the latest blocking reset and ignores scoped windows", () => {
  const reset = "2027-01-02T10:00:00Z";
  expect(agentDisabledReason(agent, [{ provider: "codex", ok: true, windows: [{ usedPct: 100, resetsAt: reset }] }])).toBe(`No usable provider quota · resets ${new Date(reset).toLocaleString()}`);
  expect(agentDisabledReason(agent, [{ provider: "codex", ok: true, windows: [{ usedPct: 100, scoped: true }] }])).toBeNull();
});

// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient } from "../../../shared/api/client";
import { rememberSwitchRun, setSwitchStarting, useSwitchRuns, type SwitchAgent, type SwitchRun } from "../../../features/chat/switch/state";
import { SwitchProgress } from "../../../features/chat/switch/SwitchCard";
import { switchProgressText } from "../../../features/chat/switch/progress";
import { HandoffRecapStatus } from "../../../features/workspace/HandoffRecapStatus";
import type { HandoffState } from "../../../features/workspace/handoffState";
import { WorkspaceProvider } from "./liveProvider";
import { SessionHeader } from "./SessionHeader";
import { StartOrchestrator } from "./StartOrchestrator";
import { useWorkspaceData } from "./useWorkspaceData";
import { SeatAstronaut } from "../../ui/SeatAstronaut";

let root: Root, host: HTMLDivElement;
let runs: SwitchRun[], handoffs: HandoffState[], calls: string[];
const client = new HubClient("http://hub.test", async ({ path }) => ({ status: 200, body: JSON.stringify(
  path.startsWith("/peers") ? { peers: [{ session: "MacBook-Example:demo", online: true }] }
    : path.startsWith("/tasks") ? { tasks: [] } : path.startsWith("/holds") ? { holds: [] } : { proposals: [], messages: [] },
) }));
const wake = { wakes: new Map(), start: vi.fn() };
function Replay({ agent, project }: { agent: string | null; project: string }) {
  const { seats } = useWorkspaceData(client, project);
  const { run } = useSwitchRuns(project, true);
  const seat = seats?.find(row => row.isOrchestrator);
  return <>
    <SessionHeader project={project} session={null} state={{ agent, model: "claude-opus", title: "Replay", branch: "", text: null, tone: "ok", handoff: null, onBack: null }} />
    {seat && <div data-provider={seat.brand}><SeatAstronaut vendor={seat.brand} name="orchestrator" state="ready" /></div>}
    <StartOrchestrator project={project} wake={wake} onNavigate={() => {}} />
    <HandoffRecapStatus project={project} />
    {run && <SwitchProgress run={run} onRetry={() => {}} />}
  </>;
}
const mount = async (agent: string | null, project = "demo") => {
  await act(async () => root.render(<WorkspaceProvider project={project}><Replay agent={agent} project={project} /></WorkspaceProvider>));
};
const tick = async () => { await act(async () => vi.advanceTimersByTimeAsync(2000)); };
const record = (agent: SwitchAgent): SwitchRun => ({ id: "switch-1", project: "demo", agent, previousAgent: agent === "claude" ? "codex" : "claude", model: "", startedAt: Date.now(), stages: [], result: null });
const claim = (state: HandoffState["state"]): HandoffState => ({ project: "demo", id: `demo-${Math.floor(runs[0].startedAt / 1000)}`, state, claimantSessionId: "new-session" });
beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
  vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
  runs = []; handoffs = []; calls = [];
  mockIPC(command => {
    calls.push(command);
    if (command === "orchestrator_switch_records") return runs;
    if (command === "handoff_states") return handoffs;
    if (command === "herdr_seats") return JSON.stringify([{ project: "demo", agent: "orchestrator", kind: "orch", surface: "window:pane", live: true }]);
    if (command === "subagents_list") return "[]";
    if (command === "machine_id") return "MacBook-Example";
    if (command === "identity_name") return "operator";
    if (command === "plugin:event|listen") return 1;
    return null;
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals();
});
it.each(["claude", "codex"] as const)("replays stop, start, claim and recap into %s with one progress display", async agent => {
  runs = [record(agent)];
  await mount(runs[0].previousAgent);
  expect(host.querySelector('[data-provider]')?.getAttribute("data-provider")).toBe(runs[0].previousAgent);
  expect(calls.filter(command => command === "orchestrator_switch_records")).toHaveLength(1);
  for (const stage of ["stopping", `starting ${agent}`]) {
    runs = [{ ...runs[0], stages: [{ stage, ts: Date.now(), rollback: false }] }];
    await mount(null); await tick();
    expect(host.querySelector('[data-provider]')?.getAttribute("data-provider")).toBe("");
    expect(host.textContent).not.toContain("Start orchestrator");
    expect(host.textContent).not.toContain("No orchestrator is running");
    expect(host.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(host.textContent).toContain(stage);
  }
  handoffs = [claim("CLAIMED")];
  await mount(agent); await tick();
  expect(host.querySelector('[data-provider]')?.getAttribute("data-provider")).toBe(agent);
  expect(host.textContent).toContain("claimed the handoff · waiting for recap");
  expect(host.textContent).not.toContain(`starting ${agent}`);
  expect(host.querySelectorAll('[role="status"]')).toHaveLength(1);
  handoffs = [claim("RECAPPED")]; await tick();
  expect(host.textContent).toContain("recapped · confirming switch");
  expect(host.textContent).not.toContain("Start orchestrator");
  runs = [{ ...runs[0], finishedAt: Date.now(), result: { ok: true, rolledBack: false, restoredAgent: "", reason: "" } }];
  await tick();
  expect(host.querySelector('[aria-label^="Switched to"]')).not.toBeNull();
  expect(host.textContent).not.toContain("Start orchestrator");
  expect(host.querySelectorAll('[role="status"]')).toHaveLength(0);
  expect(calls).not.toContain("pane_agent");
  expect(calls).not.toContain("orchestrator_switch_start");
});
it("keeps failures visible and returns offline recovery after a failed switch", async () => {
  runs = [record("codex")]; await mount(null);
  handoffs = [{ ...claim("FAILED"), reason: "Recap refused" }]; await tick();
  expect(host.textContent).toContain("handoff failed · Recap refused");
  runs = [{ ...runs[0], result: { ok: false, rolledBack: false, restoredAgent: "", reason: "No recap before deadline" } }]; await tick();
  expect(host.textContent).toContain("Start orchestrator");
  expect(host.textContent).toContain("No recap before deadline");
  expect(host.textContent).toContain("Try again");
  expect(host.textContent).toContain("Show the log");
});
it("rejects old claim records and keeps rollback authoritative", () => {
  const run = record("codex"); run.stages = [{ stage: "starting codex", ts: Date.now(), rollback: false }];
  expect(switchProgressText(run, { project: "demo", id: "demo-1", state: "CLAIMED" })).toBe("starting codex");
  runs = [run]; run.stages.push({ stage: "starting claude", ts: Date.now(), rollback: true });
  expect(switchProgressText(run, claim("RECAPPED"))).toBe("Restoring previous agent · starting claude");
});
it("clears the provider when changing projects", async () => {
  await mount("codex");
  await mount(null, "other");
  expect(host.querySelector('[data-provider]')).toBeNull();
  expect(host.querySelector('[aria-label="Orchestrator · Codex"]')).toBeNull();
});

it("shares the pending start and accepted run before disk history catches up", async () => {
  await mount(null);
  expect(host.textContent).toContain("Start orchestrator");
  await act(async () => setSwitchStarting("demo", true));
  expect(host.textContent).not.toContain("Start orchestrator");
  const accepted = record("codex");
  await act(async () => { rememberSwitchRun(accepted); setSwitchStarting("demo", false); });
  await tick();
  expect(host.textContent).not.toContain("Start orchestrator");
  expect(host.textContent).toContain("Preparing switch");
  expect(calls.filter(command => command === "orchestrator_switch_records")).toHaveLength(3);
  runs = [{ ...accepted, result: { ok: false, rolledBack: false, restoredAgent: "", reason: "Start refused" } }];
  await tick();
  expect(host.textContent).toContain("Start orchestrator");
  expect(host.textContent).toContain("Start refused");
  await act(async () => root.render(null));
  const before = calls.filter(command => command === "orchestrator_switch_records").length;
  await tick();
  expect(calls.filter(command => command === "orchestrator_switch_records")).toHaveLength(before);
});

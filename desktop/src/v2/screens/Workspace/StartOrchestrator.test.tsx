// @vitest-environment happy-dom
// #14271: a project with no orchestrator starts one from the chat panel, the rail and All projects, through the one shared wake.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { PLAIN_WAKE_KICKOFF } from "../../../features/genesis/genesis";
import { useWakeStatus } from "../Projects/useWakeStatus";
import { Rail } from "../../shell/Rail";
import { AllProjects } from "../../shell/ClassicLenses";
import { liveOrchestratorProjects, useLiveProjects } from "../../shell/useShellData";
import { RightPanel } from "./RightPanel";
import { WakeLine } from "../Projects/WakeStatus";
import { type WakeProgress } from "../../../features/genesis/wakeProgress";
import { peekWorkspaceSeat, takeWorkspaceSeat, workspaceSeatFace } from "../../shell/seatIntent";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let wakeCalls: unknown[];
let wakeAnswer: () => Promise<string>;
let progress: (event: WakeProgress) => void;
let paneStatus: string;
let takeovers: unknown[];
let takeoverAnswer: () => Promise<string>;
beforeEach(() => {
  wakeCalls = [];
  wakeAnswer = async () => "woken";
  paneStatus = "blocked";
  takeovers = [];
  takeoverAnswer = async () => JSON.stringify({ ok: true, stages: ["pane hosted: demo/w1:p1"], sid: "s1" });
  progress = () => {};
  takeWorkspaceSeat("alpha");
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  mockIPC(async (command, args) => {
    if (command === "project_wake") { wakeCalls.push(args); return wakeAnswer(); }
    if (command === "takeover_now") { takeovers.push(args); return takeoverAnswer(); }
    if (command === "orchestrator_status") return paneStatus;
    if (command === "herdr_seats") return "[]";
    if (command === "plugin:event|listen") return 1;
    if (command === "sessions_list") return "[]";
    if (command === "handoff_states") return [];
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  vi.useRealTimers();
  await act(async () => { root.unmount(); });
  await act(async () => { await new Promise(r => setTimeout(r, 5)); });
  host.remove(); clearMocks(); vi.unstubAllGlobals();
});

const noListen = async (handler: (event: WakeProgress) => void) => { progress = handler; return () => {}; };
function Harness({ live }: { live: string[] }) {
  const w = useWakeStatus(invoke, noListen);
  const wake = { wakes: w.wakes, start: (p: string) => void w.retry(p), bringIn: (p: string) => void w.bringIn(p) };
  return (
    <>
      <WakeLine project="alpha" state={w.wakes.get("alpha")} startedAt={undefined} hint={false}
        onRetry={wake.start} onDismiss={w.dismiss} onDismissHint={() => {}} onNavigate={() => {}} />
      <RightPanel project="alpha" seat={undefined} orchestrator={undefined} onPickBranch={() => {}} onNavigate={() => {}} onClose={() => {}} wake={wake} />
      <Rail screen="workspace" project="alpha" live={live} needsYou={0} update={null} onNavigate={() => {}} onWake={wake.start} />
      <AllProjects projects={["alpha", "beta"]} live={live} onNavigate={() => {}} onWake={wake.start} />
    </>
  );
}
const mount = async (live: string[] = []) => {
  await act(async () => { root.render(<Harness live={live} />); });
  await act(async () => { await new Promise(r => setTimeout(r, 20)); });
};
const click = (el: Element | null) => act(async () => { if (el instanceof HTMLElement) el.click(); });
const startButton = () => [...host.querySelectorAll("button")].find(b => b.textContent?.includes("Start orchestrator")) ?? null;
const hoverStarts = () => [...host.querySelectorAll<HTMLButtonElement>('button[aria-label^="Start "]')].map(b => b.getAttribute("aria-label"));

describe("chat panel empty state", () => {
  // #17722: between "opened" and the session appearing, a second Start button read as a failed start.
  it("offers no second Start while the opened session is still appearing, and offers it again if it never does", async () => {
    await mount();
    vi.useFakeTimers();
    await click(startButton());
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    await act(async () => { progress({ project: "alpha", phase: "kickoff_landed", detail: "kickoff: prompt delivered · 1 attempt(s), 3s" }); });
    expect(wakeCalls).toHaveLength(1);
    expect(startButton()).toBeNull();
    expect(host.textContent).toContain("The orchestrator is open. Loading its chat…");
    await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
    expect(startButton()).not.toBeNull();
  });

  it.each(["idle", "working"])("keeps a live pane's dialog notice until the pane becomes %s", async answeredStatus => {
    await mount();
    await click(startButton());
    await act(async () => {
      progress({ project: "alpha", phase: "kickoff_landed", detail: "agent blocked at a dialog — answer it in the pane" });
      progress({ project: "alpha", phase: "ended", detail: null });
      root.render(<Harness live={["alpha"]} />);
    });
    expect(host.textContent).toContain("The orchestrator is waiting for you to answer a dialog in Terminal.");
    expect(startButton()).toBeNull();
    const open = [...host.querySelectorAll("button")].find(b => b.textContent === "Open Terminal");
    expect(open).toBeDefined();
    await click(open ?? null);
    expect(peekWorkspaceSeat("alpha")).toBe("__orchestrator__");
    expect(workspaceSeatFace("alpha")).toBe("terminal");
    vi.useFakeTimers();
    // Re-enter the blocked state to install the polling timer under the fake clock.
    await act(async () => { progress({ project: "alpha", phase: "kickoff_landed", detail: "agent blocked at a dialog — answer it in the pane" }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(wakeCalls).toHaveLength(1);
    expect(host.textContent).toContain("answer a dialog in Terminal");
    paneStatus = "unknown";
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(host.textContent).toContain("answer a dialog in Terminal");
    paneStatus = answeredStatus;
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(wakeCalls).toHaveLength(answeredStatus === "idle" ? 2 : 1);
    expect(host.textContent).not.toContain("answer a dialog in Terminal");
  });

  it("says no orchestrator runs and wakes the project once with the plain kickoff", async () => {
    await mount();
    expect(host.textContent).toContain("No orchestrator is running for this project.");
    expect(startButton()).not.toBeNull();
    await click(startButton());
    await click(startButton());
    expect(wakeCalls).toEqual([{ project: "alpha", kickoff: PLAIN_WAKE_KICKOFF }]);
  });

  it("shows Starting while the wake is in flight and ignores a second click", async () => {
    let release: (v: string) => void = () => {};
    wakeAnswer = () => new Promise<string>(r => { release = r; });
    await mount();
    await click(startButton());
    expect(host.textContent).toContain("Starting…");
    const busy = [...host.querySelectorAll("button")].find(b => b.textContent === "Starting…");
    expect(busy?.disabled).toBe(true);
    await click(busy ?? null);
    expect(wakeCalls).toHaveLength(1);
    await act(async () => { release("woken"); });
  });

  it("offers folder recovery when the wake cannot find a checkout", async () => {
    wakeAnswer = async () => { throw new Error("no local checkout for alpha"); };
    await mount();
    await click(startButton());
    await act(async () => { await new Promise(r => setTimeout(r, 10)); });
    expect(host.textContent).toContain("Choose the folder for alpha");
    expect(host.textContent).toContain("Projects folder setting");
  });

  it("keeps a failure in plain words until the next click", async () => {
    wakeAnswer = async () => { throw new Error("herdr is not running"); };
    await mount();
    await click(startButton());
    await act(async () => { await new Promise(r => setTimeout(r, 10)); });
    expect(host.textContent).toContain("Could not open the orchestrator: herdr is not running");
    wakeAnswer = async () => "woken";
    await click(startButton());
    expect(wakeCalls).toHaveLength(2);
  });
});

describe("a session that runs outside Trantor", () => {
  const OUTSIDE = "trantor open failed: trantor open: claude (process 4242 on ttys003) already runs in this folder outside Trantor. Nothing was started. Bring that conversation in with `trantor takeover alpha`, or end it first.";
  const settle = () => act(async () => { await new Promise(r => setTimeout(r, 10)); });
  const bringIn = () => [...host.querySelectorAll<HTMLButtonElement>("button")].filter(b => b.textContent === "Bring it in");
  beforeEach(() => { wakeAnswer = async () => { throw new Error(OUTSIDE); }; });

  it("says so in the chat, offers to bring it in, and opens it here", async () => {
    await mount();
    await click(startButton());
    await settle();
    expect(host.textContent).toContain("Claude is already running in this folder outside Trantor");
    expect(host.textContent).not.toContain("trantor takeover");
    expect(startButton()).toBeNull();
    expect(bringIn()).toHaveLength(1);
    let release: () => void = () => {};
    const done = takeoverAnswer;
    takeoverAnswer = async () => { await new Promise<void>(r => { release = r; }); return done(); };
    await click(bringIn()[0]);
    expect(host.textContent).toContain("Starting…");
    expect(bringIn()).toHaveLength(0);
    await act(async () => { release(); });
    await settle();
    expect(takeovers).toEqual([{ project: "alpha" }]);
    expect(host.textContent).toContain("The orchestrator is open. Loading its chat…");
  });

  it("answers a Start from the rail too", async () => {
    await mount([]);
    await click(host.querySelector('nav button[aria-label="Start alpha"]'));
    await settle();
    expect(bringIn()).toHaveLength(1);
  });

  it("keeps the button and says why the session was not brought in", async () => {
    takeoverAnswer = async () => { throw JSON.stringify({ ok: false, stages: [], reason: "looks MID-TURN (transcript written 4s ago, gate 15s)" }); };
    await mount();
    await click(startButton());
    await settle();
    await click(bringIn()[0]);
    await settle();
    expect(host.textContent).toContain("That session is working right now. Wait until it's done, then try again.");
    expect(bringIn().length).toBeGreaterThan(0);
  });

  it("offers only Start again for a session that can't be brought in", async () => {
    wakeAnswer = async () => { throw new Error("trantor open failed: trantor open: codex (process 77 on ttys001) already runs in this folder outside Trantor. Nothing was started. End it first."); };
    await mount();
    await click(startButton());
    await settle();
    expect(host.textContent).toContain("Codex is already running in this folder outside Trantor");
    expect(bringIn()).toHaveLength(0);
    expect(startButton()).not.toBeNull();
  });
});

describe("Start on a project row", () => {
  it("offers Start for projects without a live orchestrator and not for the live one", async () => {
    await mount(["beta"]);
    // The rail lists the active project alpha and live beta; All projects lists both again.
    expect(hoverStarts()).toEqual(["Start alpha", "Start alpha"]);
  });

  it("clicking a Start button wakes that project", async () => {
    await mount([]);
    await click(host.querySelector('nav button[aria-label="Start alpha"]'));
    expect(wakeCalls).toEqual([{ project: "alpha", kickoff: PLAIN_WAKE_KICKOFF }]);
  });
});

describe("what counts as a live orchestrator", () => {
  it("reads the single background snapshot without per-project status calls", async () => {
    const commands: string[] = [];
    mockIPC(command => {
      commands.push(command);
      return { working: "working", idle: "idle", blocked: "blocked" };
    });
    expect(await liveOrchestratorProjects()).toEqual(["blocked", "idle", "working"]);
    expect(commands).toEqual(["orchestrator_states"]);
  });
  it("does not claim a project is live when status cannot be read", async () => {
    mockIPC(() => { throw new Error("unavailable"); });
    expect(await liveOrchestratorProjects()).toEqual([]);
  });
});

it("refreshes all live projects once every ten seconds and stops on unmount", async () => {
  vi.useFakeTimers();
  let calls = 0;
  mockIPC(command => {
    if (command === "orchestrator_states") { calls += 1; return calls === 1 ? { alpha: "idle" } : {}; }
    throw new Error(`Unexpected command: ${command}`);
  });
  function Probe() { return <div>{useLiveProjects().live.join(",")}</div>; }
  try {
    await act(async () => { root.render(<Probe />); });
    expect(calls).toBe(1);
    expect(host.textContent).toBe("alpha");
    await act(async () => { await vi.advanceTimersByTimeAsync(9_999); });
    expect(calls).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(calls).toBe(2);
    expect(host.textContent).toBe("");
    await act(async () => { root.render(null); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(calls).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

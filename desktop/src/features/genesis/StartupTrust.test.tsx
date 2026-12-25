// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StartupTrust, useStartupTrust, type TrustPrompt } from "./StartupTrust";
import { applyWakeProgress, wakeProgressText } from "./wakeProgress";
import { wakeInFlight, wakeStatusLine } from "../../v2/screens/Projects/wakeModel";

const mocks = { invoke: vi.fn(), listen: vi.fn() };
// SAFETY: React act flag is scoped to the DOM test environment.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { WakeLine } from "../../v2/screens/Projects/WakeStatus";

const prompt: TrustPrompt = { project: "alpha", folder: "/home/example/new-project", id: 3 };
let host: HTMLDivElement;
let root: Root;
let event: (e: { payload: { project: string; prompt: TrustPrompt | null } }) => void;
beforeEach(() => {
  mocks.invoke.mockReset().mockResolvedValue(null);
  mocks.listen.mockReset().mockImplementation((_name, callback) => { event = callback; return Promise.resolve(() => {}); });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });
const buttons = () => [...host.querySelectorAll<HTMLButtonElement>("button")];

function ChatTrust() {
  const current = useStartupTrust("alpha", mocks.invoke, mocks.listen);
  return current && <StartupTrust key={current.id} prompt={current} invokeFn={mocks.invoke} />;
}

describe("startup folder trust", () => {
  it.each([true, false])("sends the explicit %s choice once, never on mount", async trust => {
    await act(async () => root.render(<StartupTrust prompt={prompt} invokeFn={mocks.invoke} />));
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(host.textContent).toContain(prompt.folder);
    await act(async () => buttons()[trust ? 0 : 1].click());
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("startup_trust_answer", { project: "alpha", id: 3, trust });
    expect(buttons().every(b => b.disabled)).toBe(true);
    if (!trust) expect(host.textContent).toContain("Folder not trusted. Orchestrator start cancelled.");
  });

  it("keeps a rejected stale answer visible and permits retry", async () => {
    mocks.invoke.mockRejectedValueOnce("The folder trust dialog is no longer visible.");
    await act(async () => root.render(<StartupTrust prompt={prompt} invokeFn={mocks.invoke} />));
    await act(async () => buttons()[0].click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("no longer visible");
    expect(buttons().every(b => !b.disabled)).toBe(true);
  });

  it("restores a pending prompt on mount and clears it after the backend resolves it", async () => {
    mocks.invoke.mockResolvedValue(prompt);
    await act(async () => root.render(<ChatTrust />));
    expect(buttons().map(b => b.textContent)).toEqual(["Trust this folder", "Don't trust"]);
    await act(async () => event({ payload: { project: "other", prompt: null } }));
    expect(buttons()).toHaveLength(2);
    await act(async () => event({ payload: { project: "alpha", prompt: null } }));
    expect(buttons()).toHaveLength(0);
  });

  it("shows the question and both choices in the Workspace banner instead of the idle wait", async () => {
    mocks.invoke.mockResolvedValue(prompt);
    await act(async () => root.render(<WakeLine trustInvoke={mocks.invoke} trustListen={mocks.listen} project="alpha" state={{ phase: "kickoff", step: "pending" }}
      startedAt={0} hint={false} onRetry={() => {}} onBringIn={() => {}} onDismiss={() => {}} onDismissHint={() => {}} onNavigate={() => {}} />));
    expect(host.textContent).toContain(`Trust this folder? ${prompt.folder}`);
    expect(host.textContent).not.toContain("Waiting for it to take its first prompt");
    expect(buttons()).toHaveLength(2);
  });

  it("holds the kickoff at trust and resumes only on backend progress", () => {
    let state = applyWakeProgress(new Map(), { project: "alpha", phase: "trust_required", detail: prompt.folder });
    expect(state.get("alpha")).toEqual({ phase: "trust", folder: prompt.folder });
    expect(wakeInFlight(state.get("alpha"))).toBe(false);
    expect(wakeStatusLine(state.get("alpha"))?.retry).toBe(false);
    expect(wakeProgressText("trust_required", prompt.folder)?.text).toContain(prompt.folder);
    state = applyWakeProgress(state, { project: "alpha", phase: "waiting_idle", detail: null });
    expect(state.get("alpha")).toEqual({ phase: "kickoff", step: "pending" });
    state = applyWakeProgress(state, { project: "alpha", phase: "kickoff_landed", detail: "Folder not trusted. Orchestrator start cancelled." });
    expect(wakeStatusLine(state.get("alpha"))?.text).toContain("Folder not trusted");
  });
});

const modelPrompt: TrustPrompt = { project: "alpha", folder: "", id: 9, title: "Switch model?",
  text: "Your next response will be slower and use more tokens", options: ["Switch", "Cancel"] };

describe("Claude model confirmation", () => {
  it("names each model choice independently of other Yes buttons", async () => {
    await act(async () => root.render(<StartupTrust prompt={{ ...modelPrompt, options: ["Yes", "No"] }} invokeFn={mocks.invoke} />));
    expect(buttons().map(b => b.getAttribute("aria-label"))).toEqual(["Switch model: Yes", "Switch model: No"]);
  });

  it("does not duplicate model choices in the startup banner", async () => {
    mocks.invoke.mockResolvedValue(modelPrompt);
    await act(async () => root.render(<>
      <ChatTrust />
      <WakeLine trustInvoke={mocks.invoke} trustListen={mocks.listen} project="alpha" state={undefined}
        startedAt={undefined} hint={false} onRetry={() => {}} onBringIn={() => {}} onDismiss={() => {}} onDismissHint={() => {}} onNavigate={() => {}} />
    </>));
    expect(buttons()).toHaveLength(2);
  });
  it("shows a terminal-only tool permission prompt with its real choices and never answers on its own", async () => {
    const permission: TrustPrompt = { project: "alpha", folder: "", id: 11, title: "Do you want to proceed?",
      text: "Bash command\ntouch scratch-marker.txt", options: ["Yes", "Yes, and don't ask again", "No"] };
    mocks.invoke.mockResolvedValue(permission);
    await act(async () => root.render(<><ChatTrust />
      <WakeLine trustInvoke={mocks.invoke} trustListen={mocks.listen} project="alpha" state={undefined}
        startedAt={undefined} hint={false} onRetry={() => {}} onBringIn={() => {}} onDismiss={() => {}} onDismissHint={() => {}} onNavigate={() => {}} /></>));
    expect(host.textContent).toContain("touch scratch-marker.txt");
    expect(buttons().map(b => b.getAttribute("aria-label"))).toEqual(
      ["Permission: Yes", "Permission: Yes, and don't ask again", "Permission: No"]);
    expect(mocks.invoke).not.toHaveBeenCalledWith("startup_trust_answer", expect.anything());
    await act(async () => buttons()[2].click());
    expect(mocks.invoke).toHaveBeenCalledWith("startup_trust_answer", { project: "alpha", id: 11, choice: 2 });
  });

  it.each([0, 1])("sends only the chosen option %s and waits for dismissal", async choice => {
    await act(async () => root.render(<StartupTrust prompt={modelPrompt} invokeFn={mocks.invoke} />));
    expect(host.textContent).toContain("Switch model?");
    expect(host.textContent).toContain(modelPrompt.text);
    expect(host.textContent).not.toContain("Terminal");
    expect(buttons().map(b => b.textContent)).toEqual(["Switch", "Cancel"]);
    expect(mocks.invoke).not.toHaveBeenCalled();
    await act(async () => buttons()[choice].click());
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("startup_trust_answer", { project: "alpha", id: 9, choice });
    expect(buttons().every(b => b.disabled)).toBe(true);
    expect(host.textContent).toContain("Choice sent. Waiting for Claude Code");
    expect(host.textContent).not.toContain("Folder not trusted");
  });

  it("restores the model question and clears it on dismissal through the shared event", async () => {
    mocks.invoke.mockResolvedValue(modelPrompt);
    await act(async () => root.render(<ChatTrust />));
    expect(host.textContent).toContain("Switch model?");
    await act(async () => event({ payload: { project: "alpha", prompt: null } }));
    expect(buttons()).toHaveLength(0);
  });

  it("keeps the current question answerable when the backend rejects a changed dialog", async () => {
    mocks.invoke.mockRejectedValueOnce("The Claude Code dialog is no longer visible or has changed.");
    await act(async () => root.render(<StartupTrust prompt={modelPrompt} invokeFn={mocks.invoke} />));
    await act(async () => buttons()[0].click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("has changed");
    expect(buttons().every(b => !b.disabled)).toBe(true);
  });
});

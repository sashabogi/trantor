// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { CrewNotice } from "./SeatBar";
import { useCrew } from "./useCrew";
import type { CrewApi } from "../../../features/workspace/crewControlApi";

// SAFETY: React's DOM test harness requires this flag for act.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("shows the failure reason and retries the same swap, scoped to its project", async () => {
  mockIPC(() => null);
  const action = vi.fn<CrewApi["action"]>()
    .mockResolvedValueOnce({ ok: false, action: "swap", seat: "codex-8", reason: "router refused: no candidate models" })
    .mockResolvedValue({ ok: true, action: "swap", seat: "codex-8" });
  const api: CrewApi = {
    catalog: vi.fn().mockResolvedValue({ agents: [], balances: [] }),
    why: vi.fn().mockResolvedValue(null),
    action,
  };
  function Probe({ project }: { project: string }) {
    const crew = useCrew(project, () => undefined, api);
    return <><button onClick={() => void crew.swap("codex-8", "glm")}>Swap</button><CrewNotice crew={crew} /></>;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const click = async (text: string) => {
    const button = Array.from(host.querySelectorAll("button")).find(b => b.textContent === text);
    expect(button).toBeTruthy();
    await act(async () => { button!.click(); });
  };
  try {
    await act(async () => { root.render(<Probe project="trantor" />); });
    await click("Swap");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Seat action failed");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("router refused: no candidate models");
    await click("Retry");
    expect(action.mock.calls).toEqual([
      ["trantor", "swap", "codex-8", "glm"],
      ["trantor", "swap", "codex-8", "glm"],
    ]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    action.mockResolvedValueOnce({ ok: false, action: "swap", seat: "codex-8", reason: "offline" });
    await click("Swap");
    await act(async () => { root.render(<Probe project="other" />); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(Array.from(host.querySelectorAll("button")).some(b => b.textContent === "Retry")).toBe(false);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    clearMocks();
  }
});

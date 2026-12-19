// @vitest-environment happy-dom
import { act } from "react";
import { Mark } from "./Rail";
import { NotificationBell } from "./TopBar";
import { createRoot } from "react-dom/client";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, expect, it, vi } from "vitest";
import { ShellV2 } from "../ShellV2";
import { POLICY_DEFAULTS } from "../gitPolicy";

const projects = ["alpha", "beta", "gamma"];
const host = document.createElement("div");
afterEach(() => {
  vi.restoreAllMocks();
  clearMocks();
  vi.unstubAllGlobals();
  host.remove();
});

it("keeps project badges and the bell stable across a same-hub sidebar switch", async () => {
  const marks = vi.spyOn(Mark, "type");
  const bell = vi.spyOn(NotificationBell, "type");
  const requests: string[] = [];
  const counts = [1, 2, 3];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); }, clear: () => storage.clear(), key: () => null, length: 0,
  });
  localStorage.setItem("trantor.v2.project", "alpha");
  localStorage.setItem("trantor.v2.rail.open", JSON.stringify(projects));
  mockWindows("main");
  mockIPC((command, raw) => {
    const args = Object.fromEntries(Object.entries(raw ?? {}));
    if (command === "project_lens_get") return JSON.stringify("workspace");
    if (command === "known_projects") return projects;
    if (command === "hub_for_project") return args.project === "gamma" ? "https://other.example" : "https://fleet.example";
    if (command === "identity_name") return "operator";
    if (command === "orchestrator_states") return {};
    if (command === "handoff_states" || command === "local_sessions") return [];
    if (command === "onboarding_get") return { flowVersion: 100, closedAt: Date.now() };
    if (command === "hub_request") {
      const path = String(args.path);
      requests.push(path);
      const proposals = projects.flatMap((project, i) => Array.from({ length: counts[i] }, (_, id) =>
        ({ project, id, session: "crew", scope: "review", status: "pending", ts: 1 })));
      const response = path.endsWith("/git-policy")
        ? { mode: "orchestrator", effective: POLICY_DEFAULTS.orchestrator, overrides: {}, revision: 1 }
        : { messages: [], tasks: [], peers: [], proposals, holds: [], entries: [], machines: [], events: [] };
      return { status: 200, body: JSON.stringify(response) };
    }
    return null;
  }, { shouldMockEvents: true });
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ShellV2 />));
    expect(marks.mock.calls.map(([props]) => props.count)).toEqual(expect.arrayContaining([1, 2, 3]));
    expect(bell.mock.calls[bell.mock.calls.length - 1][0].count).toBe(6);
    const badges = Array.from(host.querySelectorAll("[data-mark=decisions]"));
    expect(badges).toHaveLength(3);
    marks.mockClear();
    bell.mockClear();
    requests.length = 0;
    await act(async () => host.querySelector<HTMLButtonElement>('nav button[aria-label="beta"]')!.click());
    expect(host.querySelector('[data-open-project="beta"] [aria-current="page"]')).toBeTruthy();
    expect(marks).not.toHaveBeenCalled();
    expect(bell).not.toHaveBeenCalled();
    expect(requests).not.toContain("/proposals?status=pending");
    expect(requests).not.toContain("/intake");
    badges.forEach(badge => expect(badge.isConnected).toBe(true));

    counts[0] = 4;
    await act(async () => emit("hub-event", JSON.stringify({ type: "proposal.created", project: "alpha", ts: 2 })));
    expect(marks.mock.calls.map(([props]) => props.count)).toEqual([4]);
    expect(bell.mock.calls.map(([props]) => props.count)).toEqual([9]);

    requests.length = 0;
    await act(async () => host.querySelector<HTMLButtonElement>('nav button[aria-label="gamma"]')!.click());
    expect(host.querySelector('[data-open-project="gamma"] [aria-current="page"]')).toBeTruthy();
    expect(requests).toContain("/intake");
  } finally {
    await act(async () => root.unmount());
  }
});

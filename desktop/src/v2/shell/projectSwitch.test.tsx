// @vitest-environment happy-dom
import { act } from "react";
import { jsxDEV } from "react/jsx-dev-runtime";
import { createRoot } from "react-dom/client";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, expect, it, vi } from "vitest";
import { ShellV2 } from "../ShellV2";
import { POLICY_DEFAULTS } from "../gitPolicy";

vi.mock("react/jsx-dev-runtime", { spy: true });

const projects = ["alpha", "beta", "gamma"];
const host = document.createElement("div");
afterEach(() => {
  clearMocks();
  vi.unstubAllGlobals();
  host.remove();
});

// Count element creation inside the leaves. DOM identity alone misses React renders.
function renders() {
  return vi.mocked(jsxDEV).mock.calls.flatMap(([, props]) => {
    if (!props || typeof props !== "object" || !("title" in props)) return [];
    if ("data-mark" in props && props["data-mark"] === "decisions") return [props.title];
    if ("label" in props && props.title === "Notifications: decisions waiting on you") return [props.label];
    return [];
  });
}

it("keeps project badges and the bell stable across a same-hub sidebar switch", async () => {
  const requests: string[] = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem("trantor.v2.project", "alpha");
  localStorage.setItem("trantor.v2.rail.open", JSON.stringify(projects));
  mockWindows("main");
  mockIPC((command, raw) => {
    const args = Object.fromEntries(Object.entries(raw ?? {}));
    if (command === "project_lens_get") return JSON.stringify("workspace");
    if (command === "known_projects") return projects;
    if (command === "hub_for_project") return "https://fleet.example";
    if (command === "identity_name") return "operator";
    if (command === "orchestrator_states") return {};
    if (command === "handoff_states" || command === "local_sessions") return [];
    if (command === "onboarding_get") return { flowVersion: 100, closedAt: Date.now() };
    if (command === "hub_request") {
      const path = String(args.path);
      requests.push(path);
      const proposals = projects.flatMap((project, i) => Array.from({ length: i + 1 }, (_, id) =>
        ({ project, id, session: "crew", scope: "review", ts: 1 })));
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
    expect(renders()).toEqual(expect.arrayContaining(["1 decision", "2 decisions", "3 decisions", "Notifications, 6 need you"]));
    const badges = Array.from(host.querySelectorAll("[data-mark=decisions]"));
    expect(badges).toHaveLength(3);
    vi.mocked(jsxDEV).mockClear();
    requests.length = 0;
    await act(async () => host.querySelector<HTMLButtonElement>('nav button[aria-label="beta"]')!.click());
    expect(host.querySelector('[data-open-project="beta"] [aria-current="page"]')).toBeTruthy();
    expect(renders()).toEqual([]);
    expect(requests).not.toContain("/proposals?status=pending");
    expect(requests).not.toContain("/intake");
    badges.forEach(badge => expect(badge.isConnected).toBe(true));
  } finally {
    await act(async () => root.unmount());
  }
});

import { mockLegacyInboxIPC as mockIPC } from "../../../features/inbox/legacyInbox.testkit";
// @vitest-environment happy-dom
// #18233: Resume and Wake say why nothing started, and bring in a session that runs outside Trantor.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { HubClient } from "../../../shared/api/client";
import { TerminalPane } from "../../../features/workspace/TerminalPane";
import { makeTerminalDouble } from "../../../features/workspace/terminalDouble";
import { DashboardScreen } from "./index";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const OUTSIDE = "trantor open failed: trantor open: claude (process 4242 on ttys003) already runs in this folder outside Trantor. Nothing was started. Bring that conversation in with `trantor takeover alpha`, or end it first.";
let host: HTMLDivElement;
let root: Root;
let refusal: string;
let commands: string[];
const client = new HubClient("http://hub.test", async ({ path }) => ({ status: path === "/needs-you" ? 404 : 200, body: JSON.stringify({ tasks: [], peers: [], holds: [], proposals: [], messages: [], machines: [] }) }));
beforeEach(() => {
  const memory = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => { memory.set(k, v); }, removeItem: (k: string) => { memory.delete(k); }, clear: () => memory.clear(), key: () => null, length: 0 });
  refusal = OUTSIDE; commands = [];
  mockIPC(command => {
    if (command === "orchestrator_open") { commands.push(command); throw refusal; }
    if (command === "takeover_now") { commands.push(command); return JSON.stringify({ ok: true, stages: [], sid: "s1" }); }
    if (command === "identity_name") return "owner";
    if (command === "known_projects") return ["alpha", "beta"];
    if (command === "orch_restorables") return [{ project: "alpha", sessionId: "s1" }];
    if (command === "dismissed_sessions_list") return "[]";
    if (command === "local_sessions") return [];
    if (command === "plugin:event|listen") return 1;
    return null;
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); });
const settle = () => act(async () => { await new Promise(r => setTimeout(r, 30)); });
const mount = async (node: ReactNode) => { await act(async () => root.render(node)); await settle(); };
const buttons = (scope: Element | null, text: string) => [...(scope?.querySelectorAll<HTMLButtonElement>("button") ?? [])].filter(b => b.textContent === text);
const press = async (button: HTMLButtonElement) => { await act(async () => button.click()); await settle(); };
const dashboard = () => mount(<DashboardScreen client={client} project="alpha" onNavigate={() => {}} />);

it.each([["the main column", "main"], ["the project list", 'aside[aria-label="Projects"]']])("Resume in %s offers one button to bring the session in", async (_place, selector) => {
  await dashboard();
  const place = () => host.querySelector(selector);
  await press(buttons(place(), "Resume")[0]);
  expect(place()?.textContent).toContain("Claude is already running in this folder outside Trantor");
  expect(buttons(host, "Bring it in")).toHaveLength(1);
  await press(buttons(place(), "Bring it in")[0]);
  expect(commands).toEqual(["orchestrator_open", "takeover_now"]);
  expect(buttons(host, "Bring it in")).toHaveLength(0);
  expect(buttons(host, "Resume")).toHaveLength(0);
});
it("Resume in the main column shows any other reason", async () => {
  refusal = "trantor open failed: trantor open: herdr is not running";
  await dashboard();
  await press(buttons(host.querySelector("main"), "Resume")[0]);
  expect(host.querySelector("main")?.textContent).toContain("alpha did not start: herdr is not running");
  expect(buttons(host, "Bring it in")).toHaveLength(0);
});
it("Wake session in the project pane brings the session in", async () => {
  const double = makeTerminalDouble({ surface: null });
  const deps = { ...double.deps, orchestratorOpen: async () => { throw new Error(OUTSIDE); } };
  await mount(<TerminalPane project="alpha" agent="orchestrator" deps={deps} />);
  await press(buttons(host, "Wake session")[0]);
  expect(host.textContent).toContain("Claude is already running in this folder outside Trantor");
  await press(buttons(host, "Bring it in")[0]);
  expect(commands).toEqual(["takeover_now"]);
});

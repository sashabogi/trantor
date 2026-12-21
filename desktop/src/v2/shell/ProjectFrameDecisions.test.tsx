// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient } from "../../shared/api/client";
import { ProjectFrame } from "./ProjectFrame";
import { takeInboxProject } from "./inboxIntent";
import type { CiStatus } from "./ciStatus";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let host: HTMLDivElement;
let root: Root;
let ci: CiStatus;
let proposals: unknown[];
let holds: unknown[];
let messages: unknown[];

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
  ci = { sha: "a", tag: null, hasRemote: true, localCheckout: true, tagPublishedAt: null, ci: { state: "green" } };
  proposals = []; holds = []; messages = [];
  mockIPC(command => command === "identity_name" ? "person:operator" : command === "ci_status" ? JSON.stringify(ci) : null);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function makeClient() {
  const client = new HubClient("http://hub", async args => {
    const path = args.path.split("?")[0];
    const body = path === "/proposals" ? { proposals } : path === "/holds" ? { holds }
      : path === "/tasks" ? { tasks: [] } : path === "/peers" ? { peers: [] } : { messages };
    return { status: 200, body: JSON.stringify(body) };
  });
  vi.spyOn(client, "streamEvents").mockImplementation(() => () => undefined);
  return client;
}
const render = async (navigate = vi.fn()) => {
  await act(async () => { root.render(<ProjectFrame client={makeClient()} project="trantor" lens="board" onNavigate={navigate}><div>Body</div></ProjectFrame>); });
  return navigate;
};
const decisions = () => host.querySelector<HTMLButtonElement>('[aria-label$="review"]');

it("has no header band: the lens row is the top of the project", async () => {
  await render();
  expect(host.querySelector("h1")).toBeNull();
  expect(host.querySelector('[aria-label="Project overview"]')).toBeNull();
  // the lens band (#14591) is the frame's first child and holds the tablist
  expect(host.firstElementChild?.firstElementChild?.querySelector('[role="tablist"]')).not.toBeNull();
});

it("shows a quiet line at zero decisions and no button", async () => {
  await render();
  expect(decisions()).toBeNull();
  expect(host.textContent).toContain("no decisions in trantor");
});

it("counts this project's questions, proposals and held edits and opens the Inbox filtered to it", async () => {
  messages = [{ id: 1, ts: Date.now(), from: "a:trantor", to: "person:operator", kind: "ask", text: "go?", project: "trantor" }];
  proposals = [
    { id: 1, project: "trantor", session: "s", scope: "edit", condition: "", exclusions: "", status: "pending", ts: 1 },
    { id: 2, project: "other", session: "s", scope: "edit", condition: "", exclusions: "", status: "pending", ts: 1 },
  ];
  holds = [{ id: 1, project: "trantor", session: "a", other: "b", file: "a.ts", status: "pending", ts: 1 }];
  const navigate = await render();
  const button = decisions();
  expect(button?.textContent).toContain("3 decisions in trantor");
  expect(button?.textContent).toContain("Review");
  expect(host.textContent).not.toContain("no decisions");
  await act(async () => button?.click());
  expect(navigate).toHaveBeenCalledWith("inbox");
  expect(takeInboxProject()).toBe("trantor");
  expect(takeInboxProject()).toBeNull();
});

// #17577: the operator's session is not named "owner"; the hub routes the ask to them under its stored addressee.
it("counts an operator ask the hub routed to the signed-in operator, and opens the Inbox on it", async () => {
  mockIPC(command => command === "identity_name" ? "sasha@mac" : command === "ci_status" ? JSON.stringify(ci) : null);
  messages = [{ id: 52923, ts: Date.now(), from: "MacBook-Pro-M1:trantor", to: "owner", kind: "ask", text: "Push main to GitHub now?",
    project: "trantor", refs: [17577], inboxQuestion: { state: "open" } }];
  const navigate = await render();
  const button = decisions();
  expect(button?.textContent).toContain("1 decision in trantor");
  expect(button?.textContent).not.toContain("no decisions");
  await act(async () => button?.click());
  expect(navigate).toHaveBeenCalledWith("inbox");
  expect(takeInboxProject()).toBe("trantor");
});

it("marks the Code tab only when the project's CI failed", async () => {
  await render();
  expect(host.querySelector("[data-ci-failed]")).toBeNull();
  ci = { ...ci, ci: { state: "red", failing: "Lint" } };
  await act(async () => root.unmount());
  root = createRoot(host);
  await render();
  const code = [...host.querySelectorAll('[role="tab"]')].find(t => t.textContent?.startsWith("Code"));
  expect(code?.querySelector("[data-ci-failed]")).not.toBeNull();
});

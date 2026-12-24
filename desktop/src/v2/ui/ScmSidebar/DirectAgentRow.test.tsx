// @vitest-environment happy-dom
// #18107 drill: the Workspace row for an agent an orchestrator runs outside Trantor names the
// agent, its folder and the running time.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DirectAgentRow } from "./DirectAgentRow";
import type { DirectAgent } from "./useDirectAgents";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AGENT: DirectAgent = {
  project: "side-quest",
  agent: "codex",
  pid: 104,
  folder: "/Users/alice/development/side-quest/3d/codex-yeva",
  started_ms: Date.now() - 12 * 60_000,
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

it("names the agent, its folder and the running time, with outside Trantor on the row", () => {
  act(() => root.render(<DirectAgentRow agent={AGENT} />));
  const row = host.querySelector("[data-direct-agent]")!;
  expect(row.getAttribute("data-direct-agent")).toBe("codex");
  expect(row.textContent).toContain("Codex");
  expect(row.textContent).toContain("outside Trantor");
  expect(row.textContent).toContain("/Users/alice/development/side-quest/3d/codex-yeva");
  expect(row.textContent).toContain("12m ago");
  expect(row.getAttribute("title")).toContain("no branch, commits or usage are recorded");
});

it("a null start shows it just started, an empty folder says so", () => {
  act(() => root.render(<DirectAgentRow agent={{ ...AGENT, started_ms: null, folder: "" }} />));
  const row = host.querySelector("[data-direct-agent]")!;
  expect(row.textContent).toContain("just started");
  expect(row.textContent).toContain("folder unread");
  expect(row.textContent).not.toContain("12m ago");
});

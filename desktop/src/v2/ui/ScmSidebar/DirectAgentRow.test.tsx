// @vitest-environment happy-dom
// #18107 drill: the Workspace row for an agent an orchestrator runs outside Trantor names the
// agent, its folder and the running time, and the dot carries the directAgents policy.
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

function render(policy: "block" | "warn" | "allow") {
  act(() => root.render(<DirectAgentRow agent={AGENT} policy={policy} />));
}

it("names the agent, its folder and the running time", () => {
  render("allow");
  const row = host.querySelector("[data-direct-agent]")!;
  expect(row.getAttribute("data-direct-agent")).toBe("codex");
  expect(row.textContent).toContain("codex");
  expect(row.textContent).toContain("/Users/alice/development/side-quest/3d/codex-yeva");
  expect(row.textContent).toContain("12m ago");
  expect(row.getAttribute("title")).toContain("allowed by your direct agents setting");
});

it("a null start shows it just started, an empty folder says so", () => {
  act(() => root.render(<DirectAgentRow agent={{ ...AGENT, started_ms: null, folder: "" }} policy="warn" />));
  const row = host.querySelector("[data-direct-agent]")!;
  expect(row.textContent).toContain("just started");
  expect(row.textContent).toContain("folder unread");
  expect(row.textContent).not.toContain("12m ago");
});

it("the dot carries the policy: block red, warn amber, allow green", () => {
  // SAFETY: the row renders the dot on every policy; the queries above assert it exists first.
  const dot = () => host.querySelector("[data-policy-dot]") as HTMLElement;
  act(() => root.render(<DirectAgentRow agent={AGENT} policy="block" />));
  expect(dot().style.background).toBe("var(--v2-bad)");
  expect(dot().getAttribute("aria-label")).toBe("blocked by your direct agents setting");
  act(() => root.render(<DirectAgentRow agent={AGENT} policy="warn" />));
  expect(dot().style.background).toBe("var(--v2-warn)");
  act(() => root.render(<DirectAgentRow agent={AGENT} policy="allow" />));
  expect(dot().style.background).toBe("var(--v2-ok)");
});

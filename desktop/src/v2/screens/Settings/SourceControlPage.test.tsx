// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HubClient } from "../../../shared/api/client";
import { POLICY_DEFAULTS, type PolicyOverrides } from "../../gitPolicy";
import { SourceControlPage, type SourceControlClient } from "./SourceControlPage";
import { readGitAiPreferences } from "../../ui/ScmSidebar/GitAiAction";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
type Client = SourceControlClient;
type Patch = Parameters<HubClient["gitPolicyPut"]>[1];
let host: HTMLDivElement;
let root: Root;
let revision: number;
let overrides: PolicyOverrides;
let puts: Patch[];
let client: Client;
const project = `source-${Math.random()}`;
const reply = () => ({ mode: "orchestrator" as const, overrides, revision, effective: { ...POLICY_DEFAULTS.orchestrator, ...overrides.orchestrator } });

beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  revision = 1; overrides = {}; puts = [];
  client = {
    gitPolicy: () => Promise.resolve(reply()),
    gitPolicyPut: (_project, patch) => {
      puts.push(patch); overrides = patch.overrides; revision += 1;
      return Promise.resolve(reply());
    },
    peers: () => Promise.resolve([{ session: "MacBook-Pro-M1:trantor", project }, { session: "codex-2:trantor", project }]),
  };
});
afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); });
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
const render = async (query = "") => { await act(async () => { root.render(<SourceControlPage client={client} project={project} query={query} />); }); await flush(); };
const row = (label: string) => host.querySelector(`[data-dial="${label}"]`);
const radio = (label: string, choice: string) => [...(row(label)?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? [])].find(button => button.textContent === choice);

describe("Source control settings", () => {
  it("edits one mode's override through the revisioned hub route and resets it to the default", async () => {
    await render();
    const label = "Mixed: Land a seat's work in your checkout";
    expect(row(label)?.textContent).toContain("Effective: Review-gated");
    await act(async () => { radio(label, "Your click")?.click(); });
    await flush();
    expect(puts[0]).toEqual({ mode: "orchestrator", overrides: { mixed: { land: "click" } }, revision: 1 });
    expect(row(label)?.textContent).toContain("Effective: Your click");
    expect(row(label)?.textContent).toContain("changed");
    await act(async () => { radio(label, "Default")?.click(); });
    await flush();
    expect(puts[1]).toEqual({ mode: "orchestrator", overrides: {}, revision: 2 });
    expect(row(label)?.textContent).toContain("Effective: Review-gated");
  });

  it("shows only matching rows and keeps strict fallback controls disabled", async () => {
    await render("Developer Push the operator's branch");
    expect(host.querySelectorAll("[data-dial]")).toHaveLength(1);
    expect(host.querySelector("[data-dial]")?.getAttribute("data-dial")).toBe("Developer: Push the operator's branch");
    await act(async () => { root.render(<SourceControlPage client={{ gitPolicy: () => Promise.reject(new Error("offline")), gitPolicyPut: () => Promise.reject(new Error("offline")) }} project={`${project}-offline`} query="" />); });
    await flush();
    expect(host.textContent).toContain("Strict Developer defaults are shown");
    expect(host.querySelector<HTMLButtonElement>('[role="radio"]')?.disabled).toBe(true);
  });

  it("persists the AI action visibility and chosen seat per project", async () => {
    await render("AI git assistance");
    expect(host.querySelectorAll("[data-dial]")).toHaveLength(0);
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-label="Show Fix and Resolve with AI actions"]');
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Default AI git recipient"]');
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(select?.value).toBe("orchestrator");
    expect([...select?.options ?? []].some(option => option.value === "codex-2:trantor")).toBe(true);
    await act(async () => {
      if (select) { select.value = "codex-2:trantor"; select.dispatchEvent(new Event("change", { bubbles: true })); }
    });
    await flush();
    await act(async () => { toggle?.click(); });
    expect(readGitAiPreferences(project)).toEqual({ enabled: false, target: "codex-2:trantor" });
    expect(host.textContent).toContain("AI git assistance settings saved.");
    await render("AI git assistance");
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Show Fix and Resolve with AI actions"]')?.getAttribute("aria-checked")).toBe("false");
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="Default AI git recipient"]')?.value).toBe("codex-2:trantor");
  });
});

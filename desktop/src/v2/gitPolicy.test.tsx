// @vitest-environment happy-dom
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { loggedInvoke } from "./ui/BottomPanel/gitLog";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubClient } from "../shared/api/client";
import type { Mode } from "./shell/shellMode";
import { refreshGitPolicy, effectivePolicy, parseGitPolicy, parsePolicyOverrides, POLICY_DEFAULTS, putGitPolicyMode, useGitPolicy, writeGitOverride, type GitPolicyState, type PolicyOverrides } from "./gitPolicy";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
type Transport = Pick<HubClient, "gitPolicy" | "gitPolicyPut">;
const envelope = (mode: Mode = "mixed", overrides: PolicyOverrides = {}, revision = 1) => ({
  mode, overrides, revision, effective: { ...POLICY_DEFAULTS[mode], ...overrides[mode] }, updatedBy: "op", updatedAtMs: 1,
});

afterEach(() => { vi.restoreAllMocks(); });

describe("policy defaults", () => {
  it("matches the approved schema for every mode", () => {
    expect(POLICY_DEFAULTS).toEqual({
      orchestrator: { land: "auto", integrate: "auto", push: "autonomy" },
      mixed: { land: "review", integrate: "review", push: "click" },
      developer: { land: "click", integrate: "click", push: "click" },
    });
  });

  it("uses only the selected mode's override and strict Developer defaults when unavailable", () => {
    const overrides: PolicyOverrides = { mixed: { land: "click" } };
    expect(effectivePolicy({ overrides, source: "hub" }, "mixed")).toEqual({ land: "click", integrate: "review", push: "click" });
    expect(effectivePolicy({ overrides, source: "hub" }, "orchestrator")).toEqual(POLICY_DEFAULTS.orchestrator);
    expect(effectivePolicy({ overrides, source: "defaults" }, "orchestrator")).toEqual(POLICY_DEFAULTS.developer);
  });
});

describe("hub schema", () => {
  it("parses per-mode overrides and the effective policy for the stored mode", () => {
    const raw = envelope("mixed", { mixed: { land: "click" }, orchestrator: { push: "click" } }, 3);
    expect(parseGitPolicy(raw)).toEqual({
      mode: "mixed", overrides: raw.overrides, revision: 3, source: "hub", effective: { land: "click", integrate: "review", push: "click" },
    });
  });

  it("rejects unknown rows, modes, values and malformed effective answers", () => {
    expect(parsePolicyOverrides({ land: { mixed: "click" } })).toBeNull();
    expect(parsePolicyOverrides({ mixed: { land: "refuse" } })).toBeNull();
    expect(parsePolicyOverrides({ boss: { land: "click" } })).toBeNull();
    for (const raw of [null, {}, envelope("mixed", {}, -1), { ...envelope(), effective: { land: "auto" } }]) {
      expect(parseGitPolicy(raw)).toBeNull();
    }
  });
});

describe("revisioned PUTs", () => {
  it("writes the complete override set while preserving the hub's mode and revision", async () => {
    const puts: unknown[] = [];
    const client: Transport = {
      gitPolicy: () => Promise.resolve(envelope("mixed", { mixed: { land: "click" } }, 4)),
      gitPolicyPut: (_project, patch) => {
        puts.push(patch);
        return Promise.resolve(envelope(patch.mode, patch.overrides, patch.revision + 1));
      },
    };
    await expect(writeGitOverride(client, "write-project", "developer", "push", "autonomy")).resolves.toBe("hub");
    expect(puts).toEqual([{ mode: "mixed", overrides: { mixed: { land: "click" }, developer: { push: "autonomy" } }, revision: 4 }]);
  });

  it("clears one cell and removes an empty mode without inventing a local write", async () => {
    const client: Transport = {
      gitPolicy: () => Promise.resolve(envelope("developer", { developer: { land: "review" } }, 7)),
      gitPolicyPut: (_project, patch) => Promise.resolve(envelope(patch.mode, patch.overrides, patch.revision + 1)),
    };
    await writeGitOverride(client, "clear-project", "developer", "land", null);
    const failing: Transport = { gitPolicy: () => Promise.resolve(envelope()), gitPolicyPut: () => Promise.reject(new Error("PUT 403")) };
    await expect(writeGitOverride(failing, "clear-project", "mixed", "land", "click")).rejects.toThrow("PUT 403");
  });

  it("PUTs the mode with the latest overrides and revision on every switch", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const puts: unknown[] = [];
    const client: Transport = {
      gitPolicy: () => Promise.resolve(envelope("orchestrator", { mixed: { land: "auto" } }, 8)),
      gitPolicyPut: (_project, patch) => { puts.push(patch); return Promise.resolve(envelope(patch.mode, patch.overrides, patch.revision + 1)); },
    };
    await expect(putGitPolicyMode(client, "mode-project", "developer")).resolves.toBe(true);
    expect(puts).toEqual([{ mode: "developer", overrides: { mixed: { land: "auto" } }, revision: 8 }]);
    await expect(putGitPolicyMode({ ...client, gitPolicyPut: () => Promise.reject(new Error("PUT 409")) }, "mode-project", "mixed")).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("useGitPolicy", () => {
  let host: HTMLDivElement;
  let root: Root;
  let seen: GitPolicyState | null;
  beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); seen = null; });
  afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); });

  function Probe({ client, project }: { client: Transport; project: string }) {
    const state = useGitPolicy(project, client);
    seen = state;
    return <div data-policy-source={state.source} />;
  }

  it("loads the hub once per mounted reader and re-renders on a later write", async () => {
    const client: Transport = {
      gitPolicy: () => Promise.resolve(envelope("mixed", { mixed: { land: "auto" } }, 1)),
      gitPolicyPut: (_project, patch) => Promise.resolve(envelope(patch.mode, patch.overrides, patch.revision + 1)),
    };
    const project = `probe-${Math.random()}`;
    await act(async () => { root.render(<Probe client={client} project={project} />); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    expect(seen?.overrides).toEqual({ mixed: { land: "auto" } });
    await act(async () => { await writeGitOverride(client, project, "developer", "push", "autonomy"); });
    expect(seen?.overrides).toEqual({ mixed: { land: "auto" }, developer: { push: "autonomy" } });
  });

  it("refreshes at 60 seconds and immediately after a refusal", async () => {
    vi.useFakeTimers();
    try {
      let mode: Mode = "orchestrator";
      let revision = 1;
      const client: Transport = {
        gitPolicy: vi.fn(async () => envelope(mode, {}, revision)),
        gitPolicyPut: vi.fn(),
      };
      const project = "refresh-policy";
      await act(async () => { root.render(<Probe client={client} project={project} />); });
      mode = "developer"; revision++;
      await act(async () => { vi.advanceTimersByTime(59_999); });
      expect(seen?.mode).toBe("orchestrator");
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(seen?.mode).toBe("developer");
      mode = "mixed"; revision++;
      mockIPC(() => { throw new Error("Mixed mode: land requires every hunk approved"); });
      await act(async () => { await expect(loggedInvoke("git_branch_merge", { project })).rejects.toThrow("Mixed mode:"); });
      expect(seen?.mode).toBe("mixed");
      expect(client.gitPolicy).toHaveBeenCalledTimes(3);
      await act(async () => { root.unmount(); });
      root = createRoot(host);
      window.dispatchEvent(new Event("focus"));
      refreshGitPolicy(project);
      vi.advanceTimersByTime(60_000);
      expect(client.gitPolicy).toHaveBeenCalledTimes(3);
    } finally { clearMocks(); vi.useRealTimers(); }
  });

  it("falls back to strict Developer policy when the hub is unreachable", async () => {
    const client: Transport = { gitPolicy: () => Promise.reject(new Error("offline")), gitPolicyPut: () => Promise.reject(new Error("offline")) };
    const project = `offline-${Math.random()}`;
    await act(async () => { root.render(<Probe client={client} project={project} />); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(seen?.mode).toBe("developer");
    expect(effectivePolicy(seen!, "orchestrator")).toEqual(POLICY_DEFAULTS.developer);
  });
});

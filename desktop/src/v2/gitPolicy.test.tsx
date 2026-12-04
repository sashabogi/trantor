// @vitest-environment happy-dom
// #14731: the git landing policy model — contract defaults, tolerant parsing of the hub's answer,
// the PUT seam (hub first, local while the route is not there) and the mode PUT on switch.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubClient } from "../shared/api/client";
import type { Mode } from "./shell/shellMode";
import { effectiveValue, parsePolicyOverrides, POLICY_DEFAULTS, putGitPolicyMode, useGitPolicy, writeGitOverride, type GitPolicyState, type PolicyOverrides } from "./gitPolicy";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The module keeps one session cache, so each test works on its own project.
type Transport = Pick<HubClient, "gitPolicy" | "gitPolicyPut">;

beforeEach(() => {
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("policy defaults", () => {
  it("matches the contract's table for every row and mode", () => {
    const expected: Record<string, [string, string, string]> = {
      land: ["auto", "review", "click"],
      push: ["auto", "click", "click"],
      integrate: ["auto", "review", "refuse"],
    };
    const modes: Mode[] = ["orchestrator", "mixed", "developer"];
    for (const [row, values] of Object.entries(expected)) {
      for (const [i, mode] of modes.entries()) {
        expect(POLICY_DEFAULTS[row as keyof typeof POLICY_DEFAULTS][mode]).toBe(values[i]);
      }
    }
  });

  it("an override wins for its mode only; other modes keep the default", () => {
    const overrides: PolicyOverrides = { land: { mixed: "click" } };
    expect(effectiveValue(overrides, "land", "mixed")).toBe("click");
    expect(effectiveValue(overrides, "land", "orchestrator")).toBe("auto");
    expect(effectiveValue(overrides, "push", "developer")).toBe("click");
  });
});

describe("parsePolicyOverrides", () => {
  it("keeps only known rows, modes and values", () => {
    const parsed = parsePolicyOverrides({
      land: { mixed: "click", developer: "auto", orchestrator: 7, boss: "click" },
      push: { developer: "refuse" },
      integrate: { orchestrator: "refuse" },
      deploy: { orchestrator: "auto" },
    });
    expect(parsed).toEqual({
      land: { mixed: "click", developer: "auto" },
      integrate: { orchestrator: "refuse" },
    });
  });

  it("counts malformed answers as absent, never as a loosening", () => {
    for (const raw of [null, 7, "auto"]) expect(parsePolicyOverrides(raw)).toBeNull();
    for (const raw of [{}, { land: "auto" }, { push: { mixed: [] } }]) expect(parsePolicyOverrides(raw)).toEqual({});
  });
});

describe("the PUT seam", () => {
  it("writes through the hub and takes its echoed overrides back", async () => {
    const puts: { project: string; patch: { mode?: string; overrides?: unknown } }[] = [];
    const client: Transport = {
      gitPolicy: () => Promise.reject(new Error("GET 404")),
      gitPolicyPut: (project, patch) => {
        puts.push({ project, patch });
        return Promise.resolve({ overrides: patch.overrides as PolicyOverrides, revision: 3, updatedBy: "op" });
      },
    };
    const source = await writeGitOverride(client, "hub-project", "mixed", "land", "click");
    expect(source).toBe("hub");
    expect(puts).toEqual([{ project: "hub-project", patch: { overrides: { land: { mixed: "click" } } } }]);
    expect(effectiveValue(parsePolicyOverrides(puts[0].patch.overrides) ?? {}, "land", "mixed")).toBe("click");
  });

  it("a failed PUT keeps the local seam, and clearing removes the cell there too", async () => {
    const failing: Transport = {
      gitPolicy: () => Promise.reject(new Error("GET 404")),
      gitPolicyPut: () => Promise.reject(new Error("PUT 404: no such route")),
    };
    const written = await writeGitOverride(failing, "local-project", "mixed", "land", "click");
    expect(written).toBe("local");
    expect(localStorage.getItem("trantor.v2.gitPolicy.local-project")).toBe(JSON.stringify({ land: { mixed: "click" } }));
    const cleared = await writeGitOverride(failing, "local-project", "mixed", "land", null);
    expect(cleared).toBe("local");
    expect(JSON.parse(localStorage.getItem("trantor.v2.gitPolicy.local-project") ?? "null")).toEqual({});
  });

  it("the mode PUT reports a route that is not there without throwing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const puts: { patch: { mode?: string } }[] = [];
    const ok = { gitPolicyPut: (project: string, patch: { mode?: string }) => { puts.push({ patch }); return Promise.resolve({}); } } as unknown as Transport;
    await expect(putGitPolicyMode(ok, "mode-project", "developer")).resolves.toBe(true);
    expect(puts).toEqual([{ patch: { mode: "developer" } }]);
    const missing = { gitPolicyPut: () => Promise.reject(new Error("PUT 404")) } as unknown as Transport;
    await expect(putGitPolicyMode(missing, "mode-project", "mixed")).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("useGitPolicy", () => {
  let host: HTMLDivElement;
  let root: Root;
  let seen: GitPolicyState | null;
  beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); seen = null; });
  afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); });

  function Probe({ client }: { client: Transport }) {
    const state = useGitPolicy("probe-project", client);
    seen = state;
    return <div data-policy-source={state.source} />;
  }

  it("loads the hub's overrides once and re-renders on a later write", async () => {
    const client: Transport = {
      gitPolicy: () => Promise.resolve({ overrides: { land: { mixed: "auto" } }, revision: 1, updatedBy: "op" }),
      gitPolicyPut: (_project, patch) => Promise.resolve({ overrides: patch.overrides as PolicyOverrides, revision: 2 }),
    };
    await act(async () => { root.render(<Probe client={client} />); });
    expect(seen?.overrides).toEqual({});
    await act(async () => { await new Promise(r => setTimeout(r, 10)); });
    expect(seen?.source).toBe("hub");
    expect(seen?.overrides).toEqual({ land: { mixed: "auto" } });
    await act(async () => { await writeGitOverride(client, "probe-project", "developer", "push", "auto"); });
    expect(seen?.overrides).toEqual({ land: { mixed: "auto" }, push: { developer: "auto" } });
  });
});

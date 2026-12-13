// @vitest-environment happy-dom
// #13993: live Open VSX mapping, debounce, error state and the disabled install reason.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HubClient } from "../../../shared/api/client";
import {
  onTrantorCliCompatibilityFailure,
  publishTrantorCliCompatibility,
} from "../../../shared/api/trantorCliCompatibility";
import { ExtensionsScreen } from ".";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { ActionArgs, Inventory, InventoryFailure } from "./inventory";
import { mapSearch, type RawExt, type RawSearch } from "./openvsx";

// A schema-1 inventory until trantor extensions lands (#14825).
const INVENTORY: Inventory & { marketplaces: unknown[] } = {
  schema: 1, machine: "MacBook-Example", readAt: 1796526000000, project: "/x/trantor",
  harnesses: [{ id: "claude", label: "Claude Code", installed: true, version: null }, { id: "codex", label: "Codex", installed: true, version: null }],
  mcp: [
    { id: "claude:mcp:user:mobbin", name: "mobbin", harness: "claude", scope: "user", plugin: null, transport: "http", command: null, args: [], url: "https://api.mobbin.com/mcp", envKeys: ["MOBBIN_KEY"], enabled: true, health: "unknown", source: "/Users/x/.claude.json" },
    { id: "codex:mcp:user:graft", name: "graft", harness: "codex", scope: "user", plugin: null, transport: "stdio", command: "graft", args: ["mcp"], url: null, envKeys: [], enabled: true, health: "failed", source: "/Users/x/.codex/config.toml" },
  ],
  skills: [{ id: "claude:skill:user:grilling", name: "grilling", harness: "claude", scope: "user", plugin: null, description: "Grill the user about a plan", path: "/Users/x/.claude/skills/grilling/SKILL.md", linkedFrom: null }],
  plugins: [{ id: "claude:plugin:context7@claude-plugins-official", name: "context7", marketplace: "claude-plugins-official", harness: "claude", version: "27d2b86d72da", enabled: false, scope: "user", description: "Library docs", installPath: "/Users/x/.claude/plugins/cache/context7", installedAt: null, lastUpdated: null, provides: { skills: 0, commands: 2, agents: 0, hooks: false, mcp: 1 } }],
  marketplaces: [],
  errors: [{ source: "/Users/x/.kimi/mcp.json", message: "Unexpected token at line 3" }],
};
type Call = { command: string; args: { project?: string | null; health?: boolean; target?: string; kind?: string; args?: ActionArgs & { project: string | null } } };
let calls: Call[] = [];
let finishLogin: (() => void) | null = null;
let actionFailure: InventoryFailure | null = null;
let inventoryReply: { ok: typeof INVENTORY } | { fail: InventoryFailure } = { ok: INVENTORY };
const called = (command: string, args: Call["args"]) => calls.some(c => c.command === command && JSON.stringify(c.args) === JSON.stringify(args));
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BODY = {
  totalSize: 124,
  extensions: [
    { namespace: "rust-lang", name: "rust-analyzer", displayName: "rust-analyzer", description: "Rust language support", version: "0.4.3131", downloadCount: 7800000, averageRating: 4.5, files: { icon: "https://open-vsx.org/i.png" }, verified: true },
    { namespace: "acme", name: "plain", description: "No frills", version: "1.0.0", downloadCount: 12, averageRating: 0 },
  ],
};

const GITLENS_DETAIL_URL = "https://open-vsx.org/api/eamodio/gitlens";
const GITLENS_README_URL = "https://open-vsx.org/api/eamodio/gitlens/1.0.0/file/readme.md";
const GITLENS_NLS_URL = "https://open-vsx.org/api/eamodio/gitlens/1.0.0/file/package.nls.json";
const GITLENS_LICENSE_URL = "https://open-vsx.org/api/eamodio/gitlens/1.0.0/file/LICENSE.txt";
const GITLENS: RawExt = {
  namespace: "eamodio", name: "gitlens", displayName: "GitLens", description: "Git supercharged",
  version: "1.0.0", downloadCount: 20_000_000, license: "%gitlens.license%", verified: true,
  files: {
    readme: GITLENS_README_URL, license: GITLENS_LICENSE_URL,
    manifest: "https://open-vsx.org/api/eamodio/gitlens/1.0.0/file/package.json",
  },
};
const GITLENS_README = `# GitLens &mdash; Supercharge Git

<figure align="center"><a href="https://gitkraken.com/gitlens"><img src="https://images.test/gitlens.png" alt="GitLens diagram" onclick="alert(1)"></a></figure>

[Open GitLens](https://gitkraken.com/gitlens) &mdash; ![local badge](data:image/png;base64,AAEC)

<script>window.gitlens = "bad"</script>`;

const row = (provider: string, kind = "quota") => ({ provider, label: provider.toUpperCase(), kind, ok: true, low: false, plan: "max" });
// #14826: the hub's unkeyed /balances is whichever machine pushed last (2 rows); this machine's
// keyed read is what the bottom bar shows (7 rows). Extensions must list the keyed set.
const MINE = ["claude", "codex", "glm", "kimi", "deepseek", "openrouter", "qwen"].map(p => row(p, p === "codex" ? "subscription" : "quota"));
const HUB = {
  "/peers": { peers: [{ session: "codex-8", machine: "remotehost" }] },
  "/balances": { ts: 0, entries: [row("glm"), row("kimi")], lowCount: 0, stale: false },
  "/balances?machine=mac": { ts: 0, entries: MINE, lowCount: 0, stale: false },
};
const client = new HubClient("http://hub.test", async ({ path }) => ({
  status: 200,
  body: JSON.stringify(path.startsWith("/peers") ? HUB["/peers"] : path === "/balances?machine=mac" ? HUB["/balances?machine=mac"] : HUB["/balances"]),
}));

let host: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  calls = [];
  inventoryReply = { ok: structuredClone(INVENTORY) };
  actionFailure = null;
  finishLogin = null;
  mockIPC((command, payload) => {
    // SAFETY: mockIPC types payload as unknown; these commands are invoked with an object of named args.
    const args = (payload ?? {}) as Call["args"];
    calls.push({ command, args });
    if (command === "machine_id") return "mac";
    if (command === "extensions_inventory") {
      if ("fail" in inventoryReply) throw inventoryReply.fail;
      return inventoryReply.ok;
    }
    if (command === "extensions_action") {
      if (actionFailure) throw actionFailure;
      if (!("ok" in inventoryReply) || !args.args) throw new Error("Missing test inventory or action args");
      const a = args.args;
      const inv = inventoryReply.ok;
      if (args.kind === "plugin") {
        const plugin = inv.plugins.find(p => `${p.name}@${p.marketplace}` === a.name);
        if (!plugin) throw new Error("Plugin not found");
        plugin.enabled = a.operation === "enable";
        return plugin;
      }
      if (a.operation === "login") {
        const server = inv.mcp.find(m => (m.plugin ? `plugin:${m.plugin.split("@")[0]}:${m.name}` : m.name) === a.name);
        if (!server) throw new Error("Server not found");
        return new Promise(resolve => { finishLogin = () => resolve({ ...server, health: "ok" }); });
      }
      if (a.operation === "remove") {
        const prior = inv.mcp.find(m => m.name === a.name && m.scope === a.scope);
        inv.mcp = inv.mcp.filter(m => m !== prior);
        return { ...prior, removed: true };
      }
      const row = { ...inv.mcp[0], id: `claude:mcp:${a.scope}:${a.name}`, name: a.name, scope: a.scope ?? "user", command: a.command?.[0] ?? null, args: a.command?.slice(1) ?? [], url: a.url ?? null, transport: a.url ? a.transport ?? "http" : "stdio" };
      inv.mcp.push(row);
      return row;
    }
    return null;
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const render = (node: ReactNode) => act(() => { root.render(node); });
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(400); });
type MockJson = RawSearch | RawExt | Record<string, string>;
const ok = (body: MockJson) => ({ ok: true, status: 200, json: async (): Promise<MockJson> => body, text: async () => "" });
const mount = (project = "") => render(<ExtensionsScreen client={client} project={project} onNavigate={() => {}} />);
const openGitLens = async (nls: Record<string, string> | null) => {
  fetchMock.mockImplementation((input: string | URL) => {
    const url = String(input);
    if (url.startsWith("https://open-vsx.org/api/-/search?")) return Promise.resolve(ok({ totalSize: 1, extensions: [GITLENS] }));
    if (url === GITLENS_DETAIL_URL) return Promise.resolve(ok(GITLENS));
    if (url === GITLENS_README_URL) return Promise.resolve({ ok: true, status: 200, text: async () => GITLENS_README });
    if (url === GITLENS_NLS_URL) return Promise.resolve(nls ? ok(nls) : { ok: false, status: 404, json: async (): Promise<null> => null });
    return Promise.reject(new Error(`Unexpected fetch: ${url}`));
  });
  mount();
  await flush();
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open GitLens"]')?.click());
  await flush();
};

describe("mapSearch", () => {
  it("maps real fields and treats a zero rating as no rating", () => {
    const { total, items } = mapSearch(BODY);
    expect(total).toBe(124);
    expect(items[0]).toMatchObject({ id: "rust-lang.rust-analyzer", downloads: 7800000, rating: 4.5, verified: true });
    expect(items[1]).toMatchObject({ displayName: "plain", rating: null, iconUrl: null, verified: false });
  });
  it("rejects an unexpected body", () => { expect(() => mapSearch({})).toThrow(); });
});

describe("ExtensionsScreen", () => {
  it("debounces typing into one search and renders mapped rows", async () => {
    fetchMock.mockResolvedValue(ok(BODY));
    mount();
    await flush();
    fetchMock.mockClear();
    const input = host.querySelector<HTMLInputElement>("#ext-search");
    for (const v of ["r", "ru", "rust"]) {
      act(() => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        set?.call(input, v);
        input?.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain("https://open-vsx.org/api/-/search?");
    expect(url).toContain("query=rust");
    expect(url).toContain("sortBy=relevance");
    expect(host.textContent).toContain("rust-analyzer");
    expect(host.textContent).toContain("7.8 M installs");
    expect(host.textContent).toContain("124 results");
  });

  it("shows an honest error when Open VSX fails", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));
    mount();
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("network down");
    fetchMock.mockResolvedValue(ok(BODY));
    act(() => [...host.querySelectorAll("button")].find(b => b.textContent === "Retry")?.click());
    await flush();
    expect(host.textContent).toContain("124 results");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("explains unavailable installation without offering impossible primary actions", async () => {
    fetchMock.mockResolvedValue(ok(BODY));
    mount();
    await flush();
    const rowInstall = [...host.querySelectorAll("button")].find(b => b.textContent === "Install");
    expect(rowInstall).toBeUndefined();
    expect(host.textContent).toContain("Browse only");
    fetchMock.mockResolvedValue(ok({ reviewCount: 23, license: "MIT", timestamp: "2026-11-20T00:00:00Z" }));
    const open = host.querySelector<HTMLButtonElement>('button[aria-label="Open rust-analyzer"]');
    act(() => open?.click());
    await flush();
    const detailInstall = [...host.querySelectorAll("button")].find(b => b.textContent === "Install for this project");
    expect(detailInstall).toBeUndefined();
    expect(host.textContent).toContain("Editor extension installation is not available in this version");
    expect(host.querySelector('button[data-variant="primary"]')).toBeNull();
    expect(host.textContent).toContain("23 reviews");
    expect(host.textContent).toContain("Extensions cannot be installed for seats yet");
  });

  it("renders a GitLens README safely and resolves its license from package.nls.json (#14941)", async () => {
    await openGitLens({ "gitlens.license": "MIT" });
    const detail = host.querySelector('section[aria-label="GitLens"]');
    expect(detail?.textContent).toContain("GitLens — Supercharge Git");
    expect(detail?.textContent).not.toContain("&mdash;");
    expect(detail?.textContent).not.toContain("<figure");
    expect(detail?.textContent).not.toContain("[Open GitLens]");
    expect(detail?.textContent).not.toContain("window.gitlens");
    expect(detail?.querySelector("script")).toBeNull();
    const image = detail?.querySelector("figure img");
    expect(image?.getAttribute("src")).toBe("https://images.test/gitlens.png");
    expect(image?.getAttribute("alt")).toBe("GitLens diagram");
    expect(image?.getAttribute("loading")).toBe("lazy");
    expect(image?.getAttribute("onclick")).toBeNull();
    expect(detail?.querySelector('a[href="https://gitkraken.com/gitlens"]')).not.toBeNull();
    expect(detail?.querySelector('img[src^="data:"]')).toBeNull();
    expect(detail?.textContent).toContain("local badge");
    expect(detail?.textContent).not.toContain("%gitlens.license%");
    const license = [...(detail?.querySelectorAll("dt") ?? [])].find(dt => dt.textContent === "License")?.nextElementSibling;
    expect(license?.textContent).toBe("MIT");
    expect(license?.querySelector("a")?.getAttribute("href")).toBe(GITLENS_LICENSE_URL);
  });

  it("links the published license when package.nls.json is unavailable (#14941)", async () => {
    await openGitLens(null);
    const detail = host.querySelector('section[aria-label="GitLens"]');
    expect(detail?.textContent).not.toContain("%gitlens.license%");
    const license = [...(detail?.querySelectorAll("dt") ?? [])].find(dt => dt.textContent === "License")?.nextElementSibling;
    expect(license?.textContent).toBe("See license");
    expect(license?.querySelector("a")?.getAttribute("href")).toBe(GITLENS_LICENSE_URL);
  });

  it("Model providers lists this machine's providers, the same set as the bottom bar (#14826)", async () => {
    fetchMock.mockResolvedValue(ok(BODY));
    mount();
    await flush();
    const providers = [...host.querySelectorAll("button")].find(b => b.textContent?.startsWith("Model providers"));
    expect(providers?.textContent).toBe("Model providers7");
    for (const p of MINE) expect(host.textContent).toContain(p.label);
  });
});

describe("Installed extensions (#14826)", () => {
  const button = (text: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.startsWith(text));
  const go = async (page: string) => { fetchMock.mockResolvedValue(ok(BODY)); mount("trantor"); await flush(); act(() => button(page)?.click()); await flush(); };

  it("lists MCP servers grouped by harness with scope, error dot and a rail count", async () => {
    await go("Agent tools (MCP)");
    expect(called("extensions_inventory", { project: "trantor", health: false })).toBe(true);
    expect(button("Agent tools (MCP)")?.textContent).toBe("Agent tools (MCP)2");
    expect(button("Skills")?.textContent).toBe("Skills1");
    expect(button("Plugins")?.textContent).toBe("Plugins1");
    const page = host.querySelector('section[aria-label="Agent tools (MCP)"]');
    expect(page?.textContent).toContain("CLAUDE CODE");
    expect(page?.textContent).toContain("CODEX");
    expect(page?.querySelectorAll('[aria-label="has an error"]').length).toBe(1);
    expect(page?.textContent).toContain("Could not read /Users/x/.kimi/mcp.json: Unexpected token at line 3");
    expect(host.textContent).not.toContain("not readable from the hub yet");
  });

  it("opens a detail pane with the source, env key names and a working reveal", async () => {
    await go("Agent tools (MCP)");
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open mobbin"]')?.click());
    const detail = host.querySelector('section[aria-label="mobbin detail"]');
    expect(detail?.textContent).toContain("/Users/x/.claude.json");
    expect(detail?.textContent).toContain("https://api.mobbin.com/mcp");
    expect(detail?.textContent).toContain("MOBBIN_KEY");
    act(() => button("Reveal in Finder")?.click());
    await flush();
    expect(called("open_code", { target: "/Users/x/.claude.json", kind: "reveal" })).toBe(true);
  });

  it("Check health re-reads with health on", async () => {
    await go("Agent tools (MCP)");
    act(() => button("Check health")?.click());
    await flush();
    expect(called("extensions_inventory", { project: "trantor", health: true })).toBe(true);
  });

  it("shows plugin provides counts and the off state", async () => {
    await go("Plugins");
    expect(host.querySelector('section[aria-label="Plugins"]')?.textContent).toContain("off");
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open context7"]')?.click());
    const detail = host.querySelector('section[aria-label="context7 detail"]');
    expect(detail?.textContent).toContain("0 skills, 2 commands, 0 agents, 1 MCP servers, no hooks");
    expect(detail?.textContent).toContain("Library docs");
  });

  it("an old CLI says to update, triggers a compatibility recheck, and clears once compatible", async () => {
    const failures = vi.fn();
    const stop = onTrantorCliCompatibilityFailure(failures);
    try {
      inventoryReply = { fail: { kind: "cli-too-old", installed: "0.18.166", needs: "0.18.167" } };
      await go("Skills");
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("Update the Trantor CLI to read installed extensions. This needs 0.18.167 or newer; 0.18.166 is installed.");
      expect(failures).toHaveBeenCalledTimes(1);

      inventoryReply = { ok: INVENTORY };
      await act(async () => {
        publishTrantorCliCompatibility({ installed: "0.18.167", minimum: "0.18.167", compatible: true, reason: null });
        await Promise.resolve();
      });
      await flush();
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(host.textContent).toContain("grilling");
    } finally {
      stop();
    }
  });

  it("keys rows by kind plus id: repeated and cross-kind ids never bleed between pages (#14826)", async () => {
    const inv = structuredClone(INVENTORY);
    const slack = (plugin: string) => ({ ...inv.mcp[0], id: "claude:mcp:plugin:slack", name: "slack", scope: "plugin", plugin, source: `/Users/x/.claude/plugins/${plugin}/.mcp.json` });
    // An older CLI gave every plugin's slack the same id, and one MCP row the same id as the plugin row.
    inv.mcp.push(slack("engineering@knowledge-work"), slack("legal@knowledge-work"), { ...inv.mcp[0], id: inv.plugins[0].id, name: "context7-server" });
    inventoryReply = { ok: inv };
    await go("Agent tools (MCP)");
    const mcp = host.querySelector('section[aria-label="Agent tools (MCP)"]');
    expect(mcp?.querySelectorAll("li").length).toBe(5);
    expect(mcp?.textContent).toContain("slack · engineering");
    expect(mcp?.textContent).toContain("slack · legal");
    act(() => button("Plugins")?.click());
    await flush();
    const plugins = host.querySelector('section[aria-label="Plugins"]');
    expect(plugins?.querySelectorAll("li").length).toBe(1);
    expect(plugins?.textContent).not.toContain("slack");
    expect(plugins?.textContent).not.toContain("mobbin");
  });

  it("the INSTALLED rail shows a count per kind and only what needs attention (#14826)", async () => {
    await go("Agent tools (MCP)");
    const rail = host.querySelector('aside[aria-label="Extension categories"]');
    const installed = [...(rail?.querySelectorAll("ul li") ?? [])].map(li => li.textContent);
    expect(installed).toContain("Agent tools (MCP)2");
    expect(installed).toContain("Skills1");
    expect(installed).toContain("Plugins1");
    expect(installed.some(t => t?.includes("graftFailed"))).toBe(true);
    expect(installed.some(t => t?.includes("mcp.jsonunreadable"))).toBe(true);
    expect(installed.some(t => t?.includes("mobbin") || t?.includes("context7"))).toBe(false);
  });

  it("Model providers is a real list, not a placeholder", async () => {
    await go("Model providers");
    const page = host.querySelector('section[aria-label="Model providers"]');
    expect(page?.querySelectorAll("li").length).toBe(7);
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open GLM"]')?.click());
    expect(host.querySelector('section[aria-label="GLM detail"]')?.textContent).toContain("quota");
  });
});


describe("Extension actions (#14828)", () => {
  const button = (text: string) => [...host.querySelectorAll("button")].find(b => b.textContent === text);
  const actions = () => calls.filter(c => c.command === "extensions_action");
  const go = async (page: string) => {
    fetchMock.mockResolvedValue(ok(BODY)); mount("trantor"); await flush();
    act(() => [...host.querySelectorAll("button")].find(b => b.textContent?.startsWith(page))?.click());
    await flush();
  };
  const open = (name: string) => act(() => host.querySelector<HTMLButtonElement>(`button[aria-label="Open ${name}"]`)?.click());
  const fill = (label: string, value: string) => {
    const wrapper = [...host.querySelectorAll("label")].find(l => l.textContent?.startsWith(label));
    const control = wrapper?.control;
    if (!control) throw new Error(`No control for ${label}`);
    act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), "value")?.set?.call(control, value);
      control.dispatchEvent(new Event(control.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    });
  };

  it.each([null, "tools@official"])("signs in a needs-auth server owned by %s and keeps other health results", async plugin => {
    const inv = structuredClone(INVENTORY);
    inv.mcp[0] = { ...inv.mcp[0], health: "needs-auth", plugin, scope: plugin ? "plugin" : "user" };
    inventoryReply = { ok: inv };
    await go("Agent tools (MCP)"); open("mobbin");
    expect(host.querySelector('[aria-label="mobbin detail"]')?.textContent).toContain("Needs sign-in");
    const rail = host.querySelector('aside');
    expect(rail?.textContent).toContain("1 need sign-in · 1 failed");
    const failed = [...(rail?.querySelectorAll("span") ?? [])].find(s => s.textContent === "1 failed");
    expect(failed?.className).toContain("--v2-bad");
    expect(host.querySelector('[aria-label="Open mobbin"] [aria-label="has an error"]')).toBeNull();
    act(() => button("Sign in")?.click()); await flush();
    const waiting = host.querySelector<HTMLButtonElement>('button[aria-busy="true"]');
    expect(waiting?.textContent).toContain("Waiting for sign-in…");
    expect(waiting?.getAttribute("aria-disabled")).toBe("true");
    act(() => waiting?.click());
    expect(actions()).toHaveLength(1);
    expect(actions()[0].args.args).toEqual({ operation: "login", name: plugin ? "plugin:tools:mobbin" : "mobbin", harness: "claude", project: "trantor" });
    act(() => finishLogin?.()); await flush();
    expect(host.querySelector('[aria-label="mobbin detail"]')?.textContent).toContain("OK");
    expect(button("Sign in")).toBeUndefined();
    expect(rail?.textContent).not.toContain("need sign-in");
    expect(rail?.textContent).toContain("1 failed");
    expect(calls.filter(c => c.command === "extensions_inventory")).toHaveLength(1);
  });

  it("keeps Sign in available after a failed login", async () => {
    const inv = structuredClone(INVENTORY);
    inv.mcp[0].health = "needs-auth";
    inventoryReply = { ok: inv };
    actionFailure = { kind: "failed", message: "Sign-in timed out" };
    await go("Agent tools (MCP)"); open("mobbin");
    act(() => button("Sign in")?.click()); await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Sign-in timed out");
    expect(button("Retry sign-in")?.disabled).toBe(false);
    expect(button("Add MCP server")?.dataset.variant).toBe("secondary");
    expect(host.querySelectorAll('button[data-variant="primary"]')).toHaveLength(1);
    expect(host.querySelector('[aria-label="mobbin detail"]')?.textContent).toContain("Needs sign-in");
  });

  it("enables and disables reversibly with quiet visible actions", async () => {
    await go("Plugins"); open("context7");
    expect(actions()).toHaveLength(0);
    act(() => button("Enable")?.click()); await flush();
    expect(actions()[0].args).toEqual({ kind: "plugin", args: { operation: "enable", name: "context7@claude-plugins-official", project: "trantor" } });
    expect(host.textContent).toContain("Enabled context7@claude-plugins-official.");
    expect(button("Disable")).toBeDefined();
    expect(button("Disable")?.dataset.variant).toBe("quiet");
    act(() => button("Disable")?.click()); await flush();
    expect(host.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
    expect(actions()[1].args.args?.operation).toBe("disable");
    expect(button("Enable")).toBeDefined();
    expect(calls.filter(c => c.command === "extensions_inventory")).toHaveLength(3);
  });

  it("confirms removal, cancels with Escape, and keeps the result after the row disappears", async () => {
    await go("Agent tools (MCP)"); open("mobbin");
    act(() => button("Remove")?.click());
    expect(actions()).toHaveLength(0);
    expect(button("Remove")?.dataset.variant).toBe("danger");
    expect(button("Remove MCP server")?.dataset.variant).toBe("danger-confirm");
    expect(document.activeElement).toBe(button("Cancel"));
    act(() => button("Cancel")?.click());
    expect(actions()).toHaveLength(0);
    act(() => button("Remove")?.click());
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(button("Remove MCP server")).toBeUndefined();
    act(() => button("Remove")?.click());
    act(() => button("Remove MCP server")?.click()); await flush();
    expect(actions()[0].args).toEqual({ kind: "mcp", args: { operation: "remove", name: "mobbin", harness: "claude", scope: "user", project: "trantor" } });
    expect(host.querySelector('button[aria-label="Open mobbin"]')).toBeNull();
    expect(host.textContent).toContain("Removed mobbin.");
    expect(host.querySelector('[aria-label="Installed detail"]')).not.toBeNull();
  });

  it("leaves non-Claude servers read-only with their source file", async () => {
    await go("Agent tools (MCP)"); open("graft");
    expect(button("Remove")).toBeUndefined();
    expect(host.querySelector('[aria-label="graft detail"]')?.textContent).toContain("edit /Users/x/.codex/config.toml");
    expect(button("Reveal in Finder")).toBeDefined();
    expect(actions()).toHaveLength(0);
  });

  it("shows one primary Add action, secondary health, and separated destructive removal", async () => {
    await go("Agent tools (MCP)"); open("mobbin");
    expect(button("Add MCP server")?.dataset.variant).toBe("primary");
    expect(button("Check health")?.dataset.variant).toBe("secondary");
    expect(host.querySelectorAll('button[data-variant="primary"]')).toHaveLength(1);
    expect(button("Remove")?.parentElement?.className).toContain("border-t");
  });

  it("recovers from failed inventory by retrying the read", async () => {
    inventoryReply = { fail: { kind: "failed", message: "Connection lost" } };
    await go("Agent tools (MCP)");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Connection lost");
    inventoryReply = { ok: structuredClone(INVENTORY) };
    act(() => button("Retry")?.click()); await flush();
    expect(host.querySelector('button[aria-label="Open mobbin"]')).not.toBeNull();
    expect(called("extensions_inventory", { project: "trantor", health: true })).toBe(true);
  });

  it("retains a failed removal in its dialog for recovery", async () => {
    await go("Agent tools (MCP)"); open("mobbin");
    actionFailure = { kind: "failed", message: "Permission denied" };
    act(() => button("Remove")?.click());
    act(() => button("Remove MCP server")?.click()); await flush();
    const dialog = host.querySelector('[role="dialog"], [role="alertdialog"]');
    expect(dialog?.textContent).toContain("Permission denied");
    expect(host.querySelector('button[aria-label="Open mobbin"]')).not.toBeNull();
    actionFailure = null;
    act(() => button("Remove MCP server")?.click()); await flush();
    expect(host.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Open mobbin"]')).toBeNull();
  });

  it("rejects a non-HTTP URL without losing its draft", async () => {
    await go("Agent tools (MCP)");
    act(() => button("Add MCP server")?.click());
    fill("Name", "local-file"); fill("Connection", "url"); fill("URL", "file:///tmp/tool");
    act(() => button("Add server")?.click()); await flush();
    expect(actions()).toHaveLength(0);
    expect(host.querySelector<HTMLInputElement>('input[aria-invalid="true"]')?.value).toBe("file:///tmp/tool");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("HTTP or HTTPS");
    act(() => button("Cancel")?.click());
    act(() => button("Add MCP server")?.click());
    expect(host.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe("file:///tmp/tool");
  });

  it("adds a command with argument boundaries and refreshes the list", async () => {
    await go("Agent tools (MCP)");
    act(() => button("Add MCP server")?.click());
    expect(button("Add server")?.disabled).toBe(true);
    fill("Name", "local-tools"); fill("Scope", "local"); fill("Command", '"/path with spaces/server"');
    fill("Arguments", "--project\n/path with spaces\n--json");
    act(() => button("Add server")?.click()); await flush();
    expect(actions()[0].args).toEqual({ kind: "mcp", args: { operation: "add", name: "local-tools", harness: "claude", scope: "local", command: ["/path with spaces/server", "--project", "/path with spaces", "--json"], project: "trantor" } });
    expect(host.querySelector('button[aria-label="Open local-tools"]')).not.toBeNull();
    expect(host.textContent).toContain("Added local-tools.");
  });

  it.each([
    ["/bin/echo hello world", ["/bin/echo", "hello", "world"]],
    ['node "my file.js"', ["node", "my file.js"]],
  ])("splits the command field %s before invoking the action", async (command, expected) => {
    await go("Agent tools (MCP)");
    act(() => button("Add MCP server")?.click());
    fill("Name", "local-tools"); fill("Command", command);
    act(() => button("Add server")?.click()); await flush();
    expect(actions()[0].args.args?.command).toEqual(expected);
  });

  it("keeps malformed commands in the form without invoking the action", async () => {
    await go("Agent tools (MCP)");
    act(() => button("Add MCP server")?.click());
    fill("Name", "local-tools"); fill("Command", 'node "unfinished');
    act(() => button("Add server")?.click()); await flush();
    expect(actions()).toHaveLength(0);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Close the quote");
    const invalid = host.querySelector<HTMLInputElement>('input[aria-invalid="true"]');
    expect(invalid?.value).toBe('node "unfinished');
    expect(document.getElementById(invalid?.getAttribute("aria-describedby") ?? "")?.textContent).toContain("Close the quote");
    fill("Command", 'node "finished.js"');
    act(() => button("Add server")?.click()); await flush();
    expect(actions()[0].args.args?.command).toEqual(["node", "finished.js"]);
  });

  it("adds a URL with transport and displays native failures without claiming success", async () => {
    await go("Agent tools (MCP)");
    act(() => button("Add MCP server")?.click());
    fill("Name", "remote-tools"); fill("Connection", "url"); fill("URL", "https://example.test/mcp"); fill("Transport", "sse");
    actionFailure = { kind: "failed", message: "Claude could not add this server" };
    act(() => button("Add server")?.click()); await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Claude could not add this server");
    expect(host.querySelector('button[aria-label="Open remote-tools"]')).toBeNull();
    expect(button("Retry")).toBeDefined();
    expect(host.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe("https://example.test/mcp");
    actionFailure = null;
    act(() => button("Retry")?.click()); await flush();
    expect(actions()[1].args).toEqual({ kind: "mcp", args: { operation: "add", name: "remote-tools", harness: "claude", scope: "user", url: "https://example.test/mcp", transport: "sse", project: "trantor" } });
    expect(host.querySelector('button[aria-label="Open remote-tools"]')).not.toBeNull();
  });
});

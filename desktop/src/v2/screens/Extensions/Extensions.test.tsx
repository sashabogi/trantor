// @vitest-environment happy-dom
// #13993: live Open VSX mapping, debounce, error state and the disabled install reason.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HubClient } from "../../../shared/api/client";
import { ExtensionsScreen } from ".";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { ActionArgs, Inventory, InventoryFailure } from "./inventory";
import { mapSearch, type RawExt, type RawSearch } from "./openvsx";

// A schema-1 inventory (docs/CONTRACT-EXTENSIONS.md) until trantor extensions lands (#14825).
const INVENTORY: Inventory & { marketplaces: unknown[] } = {
  schema: 1, machine: "MacBook-Pro-M1", readAt: 1796526000000, project: "/x/trantor",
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

const row = (provider: string, kind = "quota") => ({ provider, label: provider.toUpperCase(), kind, ok: true, low: false, plan: "max" });
// #14826: the hub's unkeyed /balances is whichever machine pushed last (2 rows); this machine's
// keyed read is what the bottom bar shows (7 rows). Extensions must list the keyed set.
const MINE = ["claude", "codex", "glm", "kimi", "deepseek", "openrouter", "qwen"].map(p => row(p, p === "codex" ? "subscription" : "quota"));
const HUB = {
  "/peers": { peers: [{ session: "codex-8", machine: "netcup" }] },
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
const ok = (body: RawSearch | RawExt) => ({ ok: true, status: 200, json: async () => body, text: async () => "" });
const mount = (project = "") => render(<ExtensionsScreen client={client} project={project} onNavigate={() => {}} />);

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
  });

  it("keeps every install control disabled with the spike reason", async () => {
    fetchMock.mockResolvedValue(ok(BODY));
    mount();
    await flush();
    const rowInstall = [...host.querySelectorAll("button")].find(b => b.textContent === "Install");
    expect(rowInstall?.disabled).toBe(true);
    expect(rowInstall?.title).toBe("Installs open after the extension-host spike (#13985)");
    fetchMock.mockResolvedValue(ok({ reviewCount: 23, license: "MIT", timestamp: "2026-11-20T00:00:00Z" }));
    const open = host.querySelector<HTMLButtonElement>('button[aria-label="Open rust-analyzer"]');
    act(() => open?.click());
    await flush();
    const detailInstall = [...host.querySelectorAll("button")].find(b => b.textContent === "Install for this project");
    expect(detailInstall?.disabled).toBe(true);
    expect(detailInstall?.title).toContain("#13985");
    expect(host.textContent).toContain("23 reviews");
    expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.disabled).toBe(true);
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

  it("an old CLI says to update and names the version it needs", async () => {
    inventoryReply = { fail: { kind: "cli-too-old", installed: "0.18.166", needs: "0.18.167" } };
    await go("Skills");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Update the Trantor CLI to read installed extensions. This needs 0.18.167 or newer; 0.18.166 is installed.");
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
    expect(installed.some(t => t?.endsWith("graftfailed"))).toBe(true);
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
    const control = wrapper?.querySelector("input, textarea, select");
    if (!control) throw new Error(`No control for ${label}`);
    act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), "value")?.set?.call(control, value);
      control.dispatchEvent(new Event(control.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    });
  };

  it("enables on click, refreshes the row, and requires confirmation before disabling", async () => {
    await go("Plugins"); open("context7");
    expect(actions()).toHaveLength(0);
    act(() => button("Enable")?.click()); await flush();
    expect(actions()[0].args).toEqual({ kind: "plugin", args: { operation: "enable", name: "context7@claude-plugins-official", project: "trantor" } });
    expect(host.textContent).toContain("Enabled context7@claude-plugins-official.");
    expect(button("Disable")).toBeDefined();
    act(() => button("Disable")?.click());
    expect(actions()).toHaveLength(1);
    act(() => button("Cancel")?.click());
    expect(actions()).toHaveLength(1);
    act(() => button("Disable")?.click());
    act(() => button("Confirm disable")?.click()); await flush();
    expect(actions()[1].args.args?.operation).toBe("disable");
    expect(button("Enable")).toBeDefined();
    expect(calls.filter(c => c.command === "extensions_inventory")).toHaveLength(3);
  });

  it("confirms removal, cancels with Escape, and keeps the result after the row disappears", async () => {
    await go("Agent tools (MCP)"); open("mobbin");
    act(() => button("Remove")?.click());
    expect(actions()).toHaveLength(0);
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(button("Confirm remove")).toBeUndefined();
    act(() => button("Remove")?.click());
    act(() => button("Confirm remove")?.click()); await flush();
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

  it("adds a command with argument boundaries and refreshes the list", async () => {
    await go("Agent tools (MCP)");
    act(() => button("Add MCP server")?.click());
    expect(button("Add server")?.disabled).toBe(true);
    fill("Name", "local-tools"); fill("Scope", "local"); fill("Command", "/path with spaces/server");
    fill("Arguments", "--project\n/path with spaces\n--json");
    act(() => button("Add server")?.click()); await flush();
    expect(actions()[0].args).toEqual({ kind: "mcp", args: { operation: "add", name: "local-tools", harness: "claude", scope: "local", command: ["/path with spaces/server", "--project", "/path with spaces", "--json"], project: "trantor" } });
    expect(host.querySelector('button[aria-label="Open local-tools"]')).not.toBeNull();
    expect(host.textContent).toContain("Added local-tools.");
  });

  it("adds a URL with transport and displays native failures without claiming success", async () => {
    await go("Agent tools (MCP)");
    act(() => button("Add MCP server")?.click());
    fill("Name", "remote-tools"); fill("Connection", "url"); fill("URL", "https://example.test/mcp"); fill("Transport", "sse");
    actionFailure = { kind: "failed", message: "Claude could not add this server" };
    act(() => button("Add server")?.click()); await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Claude could not add this server");
    expect(host.querySelector('button[aria-label="Open remote-tools"]')).toBeNull();
    actionFailure = null;
    act(() => button("Add server")?.click()); await flush();
    expect(actions()[1].args).toEqual({ kind: "mcp", args: { operation: "add", name: "remote-tools", harness: "claude", scope: "user", url: "https://example.test/mcp", transport: "sse", project: "trantor" } });
    expect(host.querySelector('button[aria-label="Open remote-tools"]')).not.toBeNull();
  });
});

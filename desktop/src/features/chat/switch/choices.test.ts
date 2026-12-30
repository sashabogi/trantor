import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../../settings/agents/agentSettings";
import type { ProviderStatus } from "../../settings/providers/providerStatus";
import { modelsForAgent, selectedModel, switchChoices, SWITCH_FRESH_MS, type SwitchInventory } from "./choices";
import { mayDeliver, parseRuns, parseSettings } from "./state";

const now = 1_800_000_000_000;
function agent(id = "glm", over: Partial<AgentStatus> = {}): AgentStatus {
  return { id, label: id, launch: id === "glm" ? "glm:zai-coding-plan" : id, cli: "opencode", installed: true,
    enabled: true, isDefault: false, homepage: "", install: "", ...over };
}
function provider(over: Partial<ProviderStatus> = {}): ProviderStatus {
  return { provider: "zai", label: "GLM", state: "connected", reason: "Connected", kind: "quota", connect: "api-key",
    binary: { name: "opencode", installed: true, path: null }, auth: { present: true, artifact: "key", mode: "api-key" },
    usage: null, actions: [], ...over };
}
function inventory(over: Partial<SwitchInventory> = {}): SwitchInventory {
  return { agents: [agent()], providers: [provider()], machines: ["mac", "machine-id"], checkedAt: now, error: "",
    capacity: { ts: now, budgets: { providers: [{ provider: "zai", machine: "MAC", ageMs: 0, ok: true, remainingPct: 61 }] } }, ...over };
}
const glmModel = modelsForAgent(agent())[0].value;
const settings = { enabled: true, ask: true, models: { glm: glmModel } };
const choice = (input: SwitchInventory) => switchChoices(input, settings, now)[0];

it("reads provider-qualified model IDs from the catalog, never an unrelated global default", () => {
  expect(modelsForAgent(agent()).every(model => model.value.startsWith("zai-coding-plan/"))).toBe(true);
  expect(selectedModel(agent(), settings)).toBe(glmModel);
  expect(selectedModel(agent(), { ...settings, models: {} })).toBeNull();
  expect(selectedModel(agent(), { ...settings, models: { glm: modelsForAgent(agent("deepseek"))[0].value } })).toBeNull();
  expect(switchChoices(inventory(), { ...settings, models: {} }, now)[0].disabledReason).toContain("Choose a catalog model");
  expect(modelsForAgent(agent("claude"))[0].value).toBe("");
});
it("joins only the orchestrator host, case-insensitively, and never takes an aggregate or remote quota", () => {
  const input = inventory({ capacity: { ts: now, budgets: { providers: [
    { provider: "zai", machine: "", ageMs: 0, ok: true, remainingPct: 98 },
    { provider: "zai", machine: "linuxbox", ageMs: 0, ok: true, remainingPct: 99 },
    { provider: "zai", machine: "MAC", ageMs: 0, ok: true, remainingPct: 61 },
  ] } } });
  expect(choice(input).description).toContain("61%");
  expect(choice(input).description).not.toMatch(/98%|99%/);
  expect(choice({ ...input, machines: ["unseen"] }).description).toContain("Availability unknown");
  expect(choice({ ...input, machines: ["unseen"] }).disabledReason).toBeUndefined();
});
it("keeps a configured roster member visible when capacity omits it", () => {
  const row = choice(inventory({ capacity: null }));
  expect(row.value).toBe("glm"); expect(row.disabledReason).toBeUndefined();
  expect(row.description).toContain("Availability unknown");
});
it("unknown quota alone never disables an installed and configured provider", () => {
  for (const budget of [
    { ageMs: SWITCH_FRESH_MS + 1, remainingPct: 0 },
    { ageMs: null, remainingPct: 0 },
    { ageMs: 0, remainingPct: 0, resetTime: now - 1 },
    { ageMs: 0, ok: false, error: "network timeout" },
  ]) {
    const row = choice(inventory({ capacity: { ts: now, budgets: { providers: [{ provider: "zai", machine: "mac", ok: true, ...budget }] } } }));
    expect(row.disabledReason).toBeUndefined(); expect(row.description).toContain("Availability unknown");
    expect(row.description).not.toContain("0% left");
  }
});
it("ages an old response even when its original ageMs was fresh", () => {
  const row = choice(inventory({ capacity: { ts: now - SWITCH_FRESH_MS - 1, budgets: { providers: [
    { provider: "zai", machine: "mac", ok: true, ageMs: 0, remainingPct: 61 },
  ] } } }));
  expect(row.description).not.toContain("61%"); expect(row.disabledReason).toBeUndefined();
});
it("low-but-positive quota and prepaid balance remain enabled, with reset information", () => {
  for (const budget of [{ remainingPct: 2, resetTime: now + 3_600_000 }, { remaining: 0.25, currency: "USD" }]) {
    const row = choice(inventory({ capacity: { ts: now, budgets: { providers: [{ provider: "zai", machine: "mac", ageMs: 0, ok: true, low: true, ...budget }] } } }));
    expect(row.disabledReason).toBeUndefined(); expect(row.description).toContain("low");
    if (budget.resetTime) expect(row.description).toContain("resets in 1h");
  }
});
it("disables exhausted quotas, core windows, or empty prepaid balance", () => {
  for (const budget of [{ remainingPct: 0 }, { remaining: 0 }, { windows: [{ name: "week", usedPct: 100, resetsAt: now + 10_000 }] }]) {
    const row = choice(inventory({ capacity: { ts: now, budgets: { providers: [{ provider: "zai", machine: "mac", ageMs: 0, ok: true, ...budget }] } } }));
    expect(row.disabledReason).toMatch(/exhausted/i);
  }
});
it("ignores a scoped tool limit and refuses to present stale usage windows as current", () => {
  const input = inventory({ capacity: { ts: now, budgets: { providers: [{ provider: "zai", machine: "mac", ageMs: 0, ok: true,
    windows: [{ name: "core", usedPct: 20 }, { name: "search", scoped: true, usedPct: 100 }] }] } } });
  expect(choice(input).disabledReason).toBeUndefined(); expect(choice(input).description).toContain("80%");
  const stale = inventory({ capacity: { ts: now, budgets: { providers: [{ provider: "zai", machine: "mac", ageMs: 0, ok: true,
    windows: [{ name: "core", usedPct: 100, stale: true }] }] } } });
  expect(choice(stale).disabledReason).toBeUndefined(); expect(choice(stale).description).toContain("Availability unknown");
});
describe("Kimi local login and host state", () => {
  it("suppresses even fresh quota when local login is expired and preserves the remote-host hint", () => {
    const reason = "Kimi signed out here; run kimi login. Signed in on linuxbox";
    const input = inventory({ agents: [agent("kimi")], providers: [provider({ provider: "kimi", state: "expired", reason })],
      capacity: { ts: now, budgets: { providers: [{ provider: "kimi", machine: "mac", ageMs: 0, ok: true, remainingPct: 2 }] } } });
    const row = choice(input);
    expect(row.disabledReason).toBe(reason); expect(row.description).not.toContain("2%"); expect(row.description).toContain("linuxbox");
  });
  it("reconciles auth errors with ok:true without trusting a leftover quota number", () => {
    const input = inventory({ capacity: { ts: now, budgets: { providers: [
      { provider: "zai", machine: "mac", ageMs: 0, ok: true, remainingPct: 61, error: "token refresh rejected invalid_grant" },
    ] } } });
    expect(choice(input).disabledReason).toContain("invalid_grant"); expect(choice(input).description).not.toContain("61%");
  });
});
it("shows concrete disabled preference, missing CLI, missing auth and adapter reasons", () => {
  expect(choice(inventory({ agents: [agent("glm", { enabled: false })] })).disabledReason).toContain("Disabled in Settings");
  expect(choice(inventory({ agents: [agent("glm", { installed: false })] })).disabledReason).toContain("Install opencode");
  expect(choice(inventory({ providers: [provider({ state: "not_logged_in", reason: "Configure a Z.ai key" })] })).disabledReason).toBe("Configure a Z.ai key");
  const rows = switchChoices(inventory({ agents: [agent("kimi"), agent("custom")] }), settings, now);
  expect(rows.map(row => row.value)).toEqual(["kimi", "custom"]);
  expect(rows[0].disabledReason).toBeUndefined();
  expect(rows[1].disabledReason).toContain("no orchestrator launch adapter");
});
it("migrates old Claude/Codex settings, preserves map precedence, and rejects malformed maps", () => {
  expect(parseSettings({ enabled: true, ask: false, claude: "legacy-claude", codex: "legacy-codex" })).toEqual({
    enabled: true, ask: false, models: { claude: "legacy-claude", codex: "legacy-codex" },
  });
  expect(parseSettings({ ...settings, claude: "old", models: { claude: "new", glm: glmModel } }).models).toEqual({ claude: "new", glm: glmModel });
  for (const models of [[], "typed", { glm: 12 }, { "../glm": "x" }]) expect(() => parseSettings({ ...settings, models })).toThrow();
});
it("reads all valid logical agents in history and requires their exact live identity to drain", () => {
  const rows = parseRuns(["kimi", "glm", "deepseek", "custom", "../bad"].map(agent => ({
    id: agent, project: "demo", agent, startedAt: now, stages: [], result: { ok: true },
  })), "demo");
  expect(rows.map(row => row.agent)).toEqual(["kimi", "glm", "deepseek", "custom"]);
  expect(mayDeliver(rows[1], "opencode", true)).toBe(false);
  expect(mayDeliver(rows[1], "glm", false)).toBe(false);
  expect(mayDeliver(rows[1], "glm", true)).toBe(true);
});

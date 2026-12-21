// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { ComposerAdapter } from "../../../v2/screens/Workspace/ComposerAdapter";
import { ChatPage } from "../../../v2/screens/Settings/ChatPage";
import { draftSlots } from "../composerDraft";
import { agentName } from "./state";
import { modelsForAgent } from "./choices";
import type { AgentStatus } from "../../settings/agents/agentSettings";
import { DEFAULT_SWITCH_SETTINGS, object, parseRuns, parseSettings, readQueue, type SwitchSettings } from "./state";

const agents: AgentStatus[] = ["claude", "codex", "kimi", "glm", "deepseek", "custom"].map(id => ({
  id, label: agentName(id), launch: id === "glm" ? "glm:zai-coding-plan" : id,
  cli: ["claude", "codex", "kimi"].includes(id) ? id : "opencode", installed: true, enabled: true,
  isDefault: false, homepage: "", install: "",
}));
const catalogModel = (id: string) => modelsForAgent(agents.find(agent => agent.id === id)!)[id === "claude" || id === "codex" ? 1 : 0].value;
let started: { agent: string; model: string }[];
let kimiState: "not_logged_in" | "connected" | "expired";
let host: HTMLDivElement, root: Root;
let settings: SwitchSettings;
let records: ReturnType<typeof parseRuns>;
let calls: string[];
let sends: string[];
let projects: string[];
let refuseStart: boolean;
let refuseSend: boolean;
let refuseHistory: boolean;
const prefs = new Map<string, SwitchSettings>();
const props = (over: Partial<ComponentProps<typeof ComposerAdapter>> = {}): ComponentProps<typeof ComposerAdapter> => ({
  project: "demo", target: "w1:p1", agent: "codex", live: true, liveWhy: "No live agent", model: "gpt-6.3-astra", modelSource: "reported",
  working: false, userTexts: [], context: { tokens: null, window: 200000, frac: null }, fontStep: "m",
  onFontStep: () => {}, onSent: () => {}, onLongRunChange: () => {}, onDispatch: () => {}, ...over,
});
function running(id = "run-1") {
  return { id, project: "demo", agent: "claude", model: "opus", previousAgent: "codex", startedAt: Date.now(),
    stages: [{ stage: "waiting for turn", ts: Date.now(), rollback: false }], result: null };
}
async function mount(over: Partial<ComponentProps<typeof ComposerAdapter>> = {}) {
  await act(async () => root.render(<ComposerAdapter {...props(over)} />));
}
const click = async (text: string) => {
  const button = [...host.querySelectorAll<HTMLElement>('button,[role="menuitem"]')].find(el => el.textContent?.trim() === text || (el.getAttribute("aria-label") === text || el.getAttribute("data-menu-label") === text));
  if (!button) throw new Error(`Missing button ${text}: ${host.textContent}`);
  await act(async () => button.click());
};
const tick = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(1100); }); };
async function choose() {
  await act(async () => host.querySelector<HTMLButtonElement>('[data-group="model"] button')?.click());
  await click("Switch to Claude");
}
async function typeAndSend(text: string) {
  const box = host.querySelector<HTMLTextAreaElement>("textarea");
  if (!box) throw new Error("Missing composer");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(box, text); box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
}
beforeEach(() => {
  vi.useFakeTimers();
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  settings = { ...DEFAULT_SWITCH_SETTINGS, models: { claude: catalogModel("claude"), codex: catalogModel("codex"), glm: catalogModel("glm"), deepseek: catalogModel("deepseek") } };
  started = []; kimiState = "not_logged_in";
  records = []; calls = []; sends = []; projects = []; refuseStart = false; refuseSend = false; refuseHistory = false; prefs.clear(); draftSlots.reset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  mockIPC((cmd, raw) => {
    calls.push(cmd);
    const args = object(raw) ? raw : {};
    const project = String(args.project ?? "demo");
    if (cmd === "orchestrator_switch_settings") {
      if (args.settings) prefs.set(project, parseSettings(args.settings));
      return prefs.get(project) ?? settings;
    }
    if (cmd === "orchestrator_switch_records") { if (refuseHistory) throw new Error("History temporarily unavailable"); return records.filter(r => r.project === project); }
    if (cmd === "orchestrator_switch_start") {
      if (refuseStart) throw new Error("already switching");
      projects.push(project);
      started.push({ agent: String(args.agent), model: String(args.model) });
      records = parseRuns([{ ...running(`run-${projects.length}`), agent: args.agent, model: args.model }], "demo");
      return records[0].id;
    }
    if (cmd === "orchestrator_switch_log") return "The successor did not recap before the deadline";
    if (cmd === "hub_for_project") return "http://hub.test";
    if (cmd === "handoff_states") return [];
    if (cmd === "machine_id") return "studio";
    if (cmd === "trantor_cli_compatibility") return { compatible: true, installed: "2.1.132", minimum: "2.1.0", reason: null };
    if (cmd === "own_machine_names") return ["studio", "studio-id"];
    if (cmd === "agent_settings_status") return JSON.stringify({ default: null, agents });
    if (cmd === "provider_status") return JSON.stringify(agents.map(agent => ({ provider: agent.id === "glm" ? "zai" : agent.id,
      state: agent.id === "kimi" ? kimiState : "connected", auth: { present: agent.id !== "kimi" || kimiState !== "not_logged_in", artifact: "login" },
      reason: agent.id !== "kimi" || kimiState === "connected" ? "Connected"
        : kimiState === "expired" ? "Kimi token expired; run kimi login on this host" : "Run kimi login on this host; signed in on linuxbox" })));
    if (cmd === "hub_request" && args.path === "/capacity") return { status: 200, body: JSON.stringify({ ts: Date.now(), budgets: { providers: [
      { machine: "linuxbox", provider: "kimi", ageMs: 0, ok: true, remainingPct: 99 },
      ...agents.map(agent => ({ machine: "studio", provider: agent.id === "glm" ? "zai" : agent.id, ageMs: 0, ok: true, remainingPct: 42 })),
    ] } }) };
    if (cmd === "hub_request") return { status: 200, body: JSON.stringify({ ts: Date.now(), entries: [{ provider: "claude", windows: [{ name: "7d", usedPct: 58 }] }] }) };
    if (cmd === "autonomy_get") return JSON.stringify({ resolved: { harness: "prompt", baton: "ask" } });
    if (cmd === "pane_mode_get") return { mode: "default", prompt_showing: false };
    if (cmd === "chat_models") return [{ value: "gpt-6.3-astra", label: "GPT 6.3 Astra" }];
    if (cmd === "pane_send") { sends.push(String(args.text)); return { outcome: refuseSend ? "stalled" : "sent", error: refuseSend ? "Session changed" : undefined }; }
    return null;
  });
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); clearMocks(); vi.useRealTimers(); vi.unstubAllGlobals();
});
it("keeps both menus, model first, with other agents between models and effort and unavailable reasons", async () => {
  await mount({ agent: "claude", model: "claude-opus-5-5" });
  expect([...host.querySelectorAll("[data-group]")].map(el => el.getAttribute("data-group"))).toEqual(["model", "agent"]);
  await act(async () => host.querySelector<HTMLButtonElement>('[data-group="model"] button')?.click());
  const text = host.textContent ?? "";
  expect(text.indexOf("Switch orchestrator to")).toBeGreaterThan(text.indexOf("Sonnet"));
  expect(text.indexOf("Switch orchestrator to")).toBeLessThan(text.lastIndexOf("Effort"));
  expect(host.querySelector('[data-menu-label="Switch to Codex"]')).not.toBeNull();
  expect(host.querySelector('[data-menu-label="Switch to Claude"]')).toBeNull();
  expect(host.querySelector('[data-menu-label="Switch to Kimi"]')?.getAttribute("aria-disabled")).toBe("true");
  expect(host.querySelector('[data-menu-label="Switch to GLM"]')?.getAttribute("aria-disabled")).not.toBe("true");
  for (const name of ["Codex", "Kimi", "GLM", "DeepSeek"]) expect(host.querySelector(`[data-menu-label="Switch to ${name}"] [data-brand]`)).not.toBeNull();
  expect(text).toContain("Run kimi login on this host");
  expect(text).not.toContain("99%");
});
it("confirms inline with the same host capacity and cancel never launches", async () => {
  await mount(); await choose();
  expect(host.textContent).toContain("Codex finishes its current turn first");
  expect(host.textContent).toContain("Codex comes back on its own");
  expect(host.textContent).toContain("42% left");
  expect(calls).not.toContain("orchestrator_switch_start");
  await click("Cancel");
  expect(host.querySelector('[aria-label="Confirm agent switch"]')).toBeNull();
  expect(calls).not.toContain("orchestrator_switch_start");
});
it("owns the background request, streams progress and queues until recap AND the new binding", async () => {
  await mount(); await choose(); await click("Switch to Claude");
  expect(projects).toEqual(["demo"]);
  expect(host.textContent).toContain("waiting for turn");
  await typeAndSend("Keep building");
  expect(sends).toEqual([]); expect(readQueue("demo").map(m => m.text)).toEqual(["Keep building"]);
  records = parseRuns([{ ...running(), finishedAt: Date.now() + 52000, result: { ok: true } }], "demo");
  await tick(); expect(sends).toEqual([]);
  expect(host.textContent).toContain("Switched to Claude · 52 s");
  await mount({ agent: "claude", model: "claude-opus-5-5" }); await tick();
  expect(sends).toEqual(["Keep building"]); expect(readQueue("demo")).toEqual([]);
  expect(host.querySelector('[data-group="model"]')?.textContent).toContain("Opus");
  expect(calls.some(c => /terminal|script/.test(c))).toBe(false);
});
it("keeps queued text on rollback, reports the real outcome, opens logs, and retries the same destination", async () => {
  await mount(); await choose(); await click("Switch to Claude"); await typeAndSend("Next task");
  records = parseRuns([{ ...running(), finishedAt: Date.now(), result: { ok: false, rolledBack: true, restoredAgent: "codex", reason: "No recap before deadline" } }], "demo");
  await tick();
  expect(host.textContent).toContain("Codex is back in charge"); expect(sends).toEqual([]);
  expect(host.textContent).not.toContain("Switching to Claude");
  await click("Show the log"); expect(host.textContent).toContain("successor did not recap");
  await click("Try again"); await click("Switch to Claude");
  expect(readQueue("demo")[0].runId).toBe("run-2");
});
it("does not offer switching in a crew composer or when the project setting is off", async () => {
  await mount({ orchestrator: false });
  await act(async () => host.querySelector<HTMLButtonElement>('[data-group="model"] button')?.click());
  expect(host.textContent).not.toContain("Switch orchestrator to");
  settings.enabled = false; await mount({ project: "other" });
  await act(async () => host.querySelector<HTMLButtonElement>('[data-group="model"] button')?.click());
  expect(host.textContent).not.toContain("Switch orchestrator to");
});
it("honors Ask before switching off and isolates records and queued messages by project", async () => {
  settings.ask = false; await mount(); await choose();
  expect(calls.filter(c => c === "orchestrator_switch_start")).toHaveLength(1);
  expect(host.querySelector('[aria-label="Confirm agent switch"]')).toBeNull();
  await typeAndSend("For demo"); await mount({ project: "other" });
  expect(host.textContent).not.toContain("For demo"); expect(readQueue("demo")).toHaveLength(1);
  expect(readQueue("other")).toEqual([]);
});
it("saves chat preferences for only the selected project", async () => {
  await act(async () => root.render(<ChatPage project="demo" projects={["demo", "other"]} />));
  await click("Ask before switching");
  expect(prefs.get("demo")?.ask).toBe(false); expect(prefs.has("other")).toBe(false);
  const project = host.querySelector<HTMLSelectElement>('select');
  if (!project) throw new Error("Missing project picker");
  await act(async () => { project.value = "other"; project.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(host.querySelector('[aria-label="Ask before switching"]')?.getAttribute("aria-checked")).toBe("true");
});
it("parses boundary data and rejects settings with invented shapes", () => {
  expect(() => parseSettings({ enabled: "yes" })).toThrow();
  expect(parseRuns([null, {}, { ...running(), project: "other" }], "demo")).toEqual([]);
});

it("refuses a concurrent switch and keeps the confirm card actionable after the refusal", async () => {
  refuseStart = true;
  await mount(); await choose(); await click("Switch to Claude");
  expect(host.textContent).toContain("already switching");
  expect(host.querySelector('[aria-label="Confirm agent switch"]')).not.toBeNull();
  expect(projects).toEqual([]);
  refuseStart = false; await click("Switch to Claude");
  expect(projects).toEqual(["demo"]);
});
it("does not clear a queued message on a failed delivery or retry it on every poll", async () => {
  await mount(); await choose(); await click("Switch to Claude"); await typeAndSend("Do not lose this");
  records = parseRuns([{ ...running(), finishedAt: Date.now(), result: { ok: true } }], "demo");
  refuseSend = true;
  await mount({ agent: "claude", model: "claude-opus-5-5" }); await tick(); await tick();
  expect(sends).toEqual(["Do not lose this"]); expect(readQueue("demo")).toHaveLength(1);
  refuseSend = false; await click("Retry queued message");
  expect(sends).toEqual(["Do not lose this", "Do not lose this"]); expect(readQueue("demo")).toEqual([]);
});
it("queues while the old pane is absent and retains messages through a failed switch", async () => {
  await mount(); await choose(); await click("Switch to Claude");
  await mount({ live: false, target: null }); await typeAndSend("Wait for the successor");
  expect(sends).toEqual([]); expect(readQueue("demo")).toHaveLength(1);
  records = parseRuns([{ ...running(), finishedAt: Date.now(), result: { ok: false, reason: "rollback failed" } }], "demo");
  await tick();
  expect(host.textContent).toContain("Switch failed. Check the running agent before retrying.");
  expect(host.textContent).not.toContain("back in charge");
  expect(readQueue("demo")).toHaveLength(1);
});

it("the picker brand follows the actual agent even while the model report is from its predecessor", async () => {
  await mount({ agent: "claude", model: "gpt-6.3-astra" });
  expect(host.querySelector('[data-group="model"] [data-brand]')?.getAttribute("data-brand")).toBe("Claude");
  await mount({ agent: "codex", model: "claude-opus-5-5" });
  expect(host.querySelector('[data-group="model"] [data-brand]')?.getAttribute("data-brand")).toBe("Codex");
});

it("holds new messages when a started job cannot yet be read back", async () => {
  await mount(); await choose(); refuseHistory = true; await click("Switch to Claude");
  await typeAndSend("Wait through the read failure");
  expect(sends).toEqual([]); expect(readQueue("demo")).toHaveLength(1);
  expect(host.textContent).toContain("History temporarily unavailable");
});
it("delivers queued messages in order and makes the finished run log readable", async () => {
  await mount(); await choose(); await click("Switch to Claude");
  await typeAndSend("First"); await typeAndSend("Second");
  records = parseRuns([{ ...running(), finishedAt: Date.now(), result: { ok: true } }], "demo");
  await mount({ agent: "claude", model: "claude-opus-5-5" }); await tick(); await tick();
  expect(sends).toEqual(["First", "Second"]); expect(readQueue("demo")).toEqual([]);
  expect(host.textContent).toContain("Switch history");
  await click("Show log"); expect(calls).toContain("orchestrator_switch_log");
});

it("renders switch cards in the chat transcript instead of the composer when hosted", async () => {
  const transcript = document.createElement("div"); document.body.append(transcript);
  try {
    await mount({ switchHost: transcript }); await choose();
    expect(transcript.querySelector('[aria-label="Confirm agent switch"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="Confirm agent switch"]')).toBeNull();
    const cancel = [...transcript.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Cancel");
    await act(async () => cancel?.click());
    expect(transcript.querySelector('[aria-label="Confirm agent switch"]')).toBeNull();
  } finally { transcript.remove(); }
});

it("reports switch state to Chat and omits only its inline-owned success footer", async () => {
  const onSwitchState = vi.fn();
  records = parseRuns([{ ...running(), finishedAt: Date.now() + 67000, result: { ok: true } }], "demo");
  await mount({ switchSuccessInTranscript: true, onSwitchState });
  expect(host.textContent).not.toContain("Switched to Claude");
  expect(host.textContent).toContain("Switch history");
  expect(onSwitchState).toHaveBeenLastCalledWith({ project: "demo", runs: records, switching: false });
  records = parseRuns([{ ...running("failed"), result: { ok: false, rolledBack: true, restoredAgent: "codex", reason: "failed recap" } }], "demo");
  await tick();
  expect(host.textContent).toContain("Switch to Claude didn’t finish");
  expect(host.textContent).toContain("failed recap");
  expect(host.textContent).toContain("Try again");
});

it("starts GLM with its saved catalog model and records its logical identity", async () => {
  await mount();
  await act(async () => host.querySelector<HTMLButtonElement>('[data-group="model"] button')?.click());
  await click("Switch to GLM"); await click("Switch to GLM");
  expect(started).toEqual([{ agent: "glm", model: catalogModel("glm") }]);
  expect(records[0].agent).toBe("glm");
  await typeAndSend("For GLM");
  records = parseRuns([{ ...records[0], result: { ok: true } }], "demo");
  await mount({ agent: "opencode" }); await tick(); expect(sends).toEqual([]);
  await mount({ agent: "glm" }); await tick(); expect(sends).toEqual(["For GLM"]);
});
it("uses catalog selects for every roster agent and persists an explicit GLM choice", async () => {
  settings.models.glm = "";
  await act(async () => root.render(<ChatPage project="demo" projects={["demo"]} />));
  expect(host.querySelector('input')).toBeNull();
  const label = [...host.querySelectorAll('label')].find(node => node.textContent === "GLM starts with");
  const select = document.getElementById(label?.htmlFor ?? "");
  if (!(select instanceof HTMLSelectElement)) throw new Error("Missing GLM select");
  expect([...select.options].slice(1).map(option => option.value)).toEqual(modelsForAgent(agents.find(agent => agent.id === "glm")!).map(model => model.value));
  await act(async () => { select.value = catalogModel("glm"); select.dispatchEvent(new Event("change", { bubbles: true })); });
  await click("Save starting models");
  expect(prefs.get("demo")?.models.glm).toBe(catalogModel("glm"));
});
it("refreshes Kimi login state on focus and enables its configured adapter", async () => {
  await mount(); kimiState = "connected";
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => host.querySelector<HTMLButtonElement>('[data-group="model"] button')?.click());
  const row = host.querySelector('[data-menu-label="Switch to Kimi"]');
  expect(row).not.toBeNull();
  expect(row?.textContent).not.toContain("no orchestrator launch adapter");
  expect(row?.textContent).not.toContain("Run kimi login");
  expect(row?.getAttribute("aria-disabled")).not.toBe("true");
  await click("Switch to Kimi");
  expect(host.querySelector('[aria-label="Confirm agent switch"]')).not.toBeNull();
  await click("Switch to Kimi");
  expect(started).toEqual([{ agent: "kimi", model: "" }]);
});
it("disables Kimi with its login reason when focus refresh finds an expired token", async () => {
  kimiState = "connected";
  await mount();
  await act(async () => host.querySelector<HTMLButtonElement>('[data-group="model"] button')?.click());
  expect(host.querySelector('[data-menu-label="Switch to Kimi"]')?.getAttribute("aria-disabled")).not.toBe("true");
  kimiState = "expired";
  await act(async () => window.dispatchEvent(new Event("focus")));
  const row = host.querySelector('[data-menu-label="Switch to Kimi"]');
  expect(row).not.toBeNull();
  expect(row?.textContent).toContain("Kimi token expired; run kimi login on this host");
  expect(row?.getAttribute("aria-disabled")).toBe("true");
  await click("Switch to Kimi");
  expect(host.querySelector('[aria-label="Confirm agent switch"]')).toBeNull();
  expect(started).toEqual([]);
});

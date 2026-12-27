// @vitest-environment happy-dom
import { act } from "react";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionsPage } from "./SessionsPage";
import { REMEMBER_PROJECT_KEY, REVIEW_PREVIEWS_KEY, REVIEWS_RIGHT_KEY } from "../Workspace/chatColumnState";
import { SEAT_IDLE_CUTOFF_KEY } from "../Workspace/seatVisibility";
import { configFixture, field, fill, click, submit } from "./CrewConfig.testkit";
import { filterSections } from "./sections";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
let fixture: ReturnType<typeof configFixture>;
let mem: Map<string, string>;
beforeEach(() => {
  mem = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); fixture = configFixture();
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); });
const render = (query = "") => act(async () => root.render(<SessionsPage query={query} project="alpha" projects={["alpha", "beta"]} api={fixture.api} />));

it.each([
  ["review", "Use review tabs for changes and commits", REVIEWS_RIGHT_KEY],
  ["preview", "Open reviews as a preview tab", REVIEW_PREVIEWS_KEY],
  ["memory", "Remember per project", REMEMBER_PROJECT_KEY],
  ["local servers", "Find local servers automatically", "trantor.v2.workspace.findServers"],
])("shows and saves the %s session preference", async (query, label, key) => {
  await render(query);
  const toggle = host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await act(async () => toggle.click());
  expect(mem.get(key)).toBe("false");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => toggle.click());
  expect(mem.get(key)).toBe("true");
});

it("persists Show system messages as all, compact or hide", async () => {
  await render("Show system messages");
  const select = field(host, "Show system messages");
  if (!(select instanceof HTMLSelectElement)) throw new Error("Show system messages must be a select");
  expect(select.value).toBe("compact");
  expect([...select.options].map(option => option.value)).toEqual(["all", "compact", "hide"]);
  await act(async () => { select.value = "hide"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(localStorage.getItem("trantor.chat.systemMessages")).toBe("hide");
  expect(select.value).toBe("hide");
});

it("defaults long-idle seat hiding to two hours and saves each allowed cutoff", async () => {
  await render("Hide seats idle longer than");
  const select = field(host, "Hide seats idle longer than");
  if (!(select instanceof HTMLSelectElement)) throw new Error("Idle cutoff must be a select");
  expect(select.value).toBe("2h");
  expect([...select.options].map(option => option.value)).toEqual(["off", "30m", "1h", "2h", "4h"]);
  await fill(host, "Hide seats idle longer than", "30m");
  expect(localStorage.getItem(SEAT_IDLE_CUTOFF_KEY)).toBe("30m");
  await fill(host, "Hide seats idle longer than", "off");
  expect(localStorage.getItem(SEAT_IDLE_CUTOFF_KEY)).toBe("off");
  expect(fixture.calls).toEqual([]);
});

it.each([["resumeOnRestore", "Restore after reboot"], ["frozenProjects", "Frozen projects"]])("reads and saves %s as a project multi-select", async (key, title) => {
  fixture.values.set(key, ["alpha", "stored-project"]); await render(key);
  const boxes = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  expect(boxes.filter(box => box.checked)).toHaveLength(2);
  expect(host.textContent).toContain("stored-project");
  const beta = field(host, "beta"); await act(async () => beta.click());
  await click(host, `Save ${title.toLowerCase()}`);
  expect(fixture.values.get(key)).toEqual(["alpha", "stored-project", "beta"]);
  expect(fixture.calls).toContainEqual(["get", key]);
});

it("shows an unset pane retirement as off and writes hours or unsets it", async () => {
  await render("paneRetireHours");
  const label = "Retire idle orchestrator panes (hours)";
  expect(field(host, label).value).toBe("off");
  await fill(host, label, "12"); await submit(host, label);
  expect(fixture.calls).toContainEqual(["set", "paneRetireHours", "12"]);
  await fill(host, label, "off"); await submit(host, label);
  expect(fixture.calls).toContainEqual(["unset", "paneRetireHours"]);
  expect(field(host, label).value).toBe("off");
});

it("converts the handoff fraction to percent and rejects values over 90", async () => {
  fixture.values.set("contextWarnFrac", 0.8); await render("contextWarnFrac");
  const label = "Handoff threshold (%)"; expect(field(host, label).value).toBe("80");
  await fill(host, label, "85"); await submit(host, label);
  expect(fixture.calls).toContainEqual(["set", "contextWarnFrac", "0.85"]);
  await fill(host, label, "91"); await submit(host, label);
  expect(host.textContent).toContain("at most 90");
  expect(fixture.calls.filter(call => call[0] === "set")).toHaveLength(1);
});

it("reads auto context and saves an explicit window then auto", async () => {
  await render("contextWindow"); const label = "Context window (tokens)";
  expect(field(host, label).value).toBe("auto");
  await fill(host, label, "200000"); await submit(host, label);
  expect(fixture.calls).toContainEqual(["set", "contextWindow", "200000"]);
  await fill(host, label, "auto"); await submit(host, label);
  expect(fixture.calls).toContainEqual(["set", "contextWindow", "0"]);
  expect(field(host, label).value).toBe("auto");
});

it("reads and writes the handoff prompt timeout in seconds", async () => {
  fixture.values.set("handoffPromptTimeout", 40); await render("handoffPromptTimeout");
  const label = "Handoff prompt timeout (seconds)"; expect(field(host, label).value).toBe("40");
  await fill(host, label, "60"); await submit(host, label);
  expect(fixture.calls).toContainEqual(["set", "handoffPromptTimeout", "60"]);
});

it.each([["autoHandoffPrompt", "Automatic handoff prompt"], ["batonSpawn", "Open a successor session"], ["batonClose", "Close the predecessor"], ["autoCloseOriginal", "Close the original window"]])("reads and writes %s", async (key, label) => {
  fixture.values.set(key, true); await render(key);
  const toggle = host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await act(async () => toggle.click());
  expect(fixture.calls).toContainEqual(["set", key, "false"]);
  expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
});

it("reads, edits and clears operator names", async () => {
  fixture.values.set("operatorNames", ["Alice"]); await render("operatorNames");
  expect(field(host, "Operator names").value).toBe("Alice");
  await fill(host, "Operator names", "Alice\nBob\nAlice"); await submit(host, "Operator names");
  expect(fixture.calls).toContainEqual(["set", "operatorNames", '["Alice","Bob"]']);
  await fill(host, "Operator names", ""); await submit(host, "Operator names");
  expect(fixture.values.get("operatorNames")).toEqual([]);
});

it("shows per-project probes and their edit path without executing or editing commands", async () => {
  await render("probes");
  expect(host.textContent).toContain("/bus/handoff-probes/alpha.json");
  expect(host.textContent).toContain("git status --short"); expect(host.textContent).toContain("5000 ms");
  await fill(host, "Handoff probes project", "beta");
  expect(host.textContent).toContain("/bus/handoff-probes/beta.json");
  expect(host.textContent).not.toContain("/alpha.json");
  expect(fixture.calls).toEqual([["probes", "alpha"], ["probes", "beta"]]);
  expect(host.querySelector("textarea, input, button")).toBeNull();
});

it.each(["review", "memory", "Show system messages", "hide seats idle", "resumeOnRestore", "frozenProjects", "paneRetireHours", "contextWarnFrac", "contextWindow", "autoHandoffPrompt", "handoffPromptTimeout", "batonSpawn", "batonClose", "autoCloseOriginal", "operatorNames", "probes"])("search finds Sessions and handoffs for %s", query => {
  expect(filterSections(query).map(section => section.id)).toContain("sessions");
});

it("finds the history controls and saves the Mac preference", async () => {
  for (const query of ["history.enabled", "Keep past chats for search", "Delete saved chats"]) {
    expect(filterSections(query).map(section => section.id)).toContain("sessions");
    await render(query);
    expect(host.querySelector('[data-settings-key="history.enabled"]')).toBeTruthy();
    expect(host.textContent).not.toContain("Terminal prompts in Chat");
  }
  const toggle = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Keep past chats for search"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await act(async () => toggle.click());
  expect(fixture.calls).toContainEqual(["set", "history.enabled", "false"]);
  expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
});

it("confirms deletion for the open project, even with history off", async () => {
  const calls: unknown[] = [];
  mockIPC((command, args) => { calls.push([command, args]); });
  fixture.values.set("history.enabled", false);
  await render("Delete saved chats");
  await click(host, "Delete saved chats");
  expect(host.textContent).toContain("Delete saved chats for alpha?");
  await click(host, "Cancel");
  expect(calls).toEqual([]);
  await click(host, "Delete saved chats");
  await click(host, "Delete");
  expect(calls).toEqual([["history_forget", { project: "alpha" }]]);
  expect(host.textContent).toContain("Deleted saved chats for alpha.");
});

it("drops an open confirmation on project switch and never falls back to the first project", async () => {
  await render("history.enabled");
  await click(host, "Delete saved chats");
  await act(async () => root.render(<SessionsPage query="history.enabled" project="" projects={["alpha"]} api={fixture.api} />));
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(host.querySelector<HTMLButtonElement>('button[data-variant="danger"]')?.disabled).toBe(true);
});

it("keeps the confirmation open on failure without echoing CLI details", async () => {
  mockIPC(() => { throw new Error("private diagnostic"); });
  await render("history.enabled");
  await click(host, "Delete saved chats");
  await click(host, "Delete");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not delete");
  expect(host.textContent).not.toContain("private diagnostic");
  await click(host, "Cancel");
});

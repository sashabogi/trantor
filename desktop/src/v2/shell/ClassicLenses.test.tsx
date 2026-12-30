// @vitest-environment happy-dom
// #13984 drill: an embedded classic lens must not draw a second title and lens row under the 2.0 tabs.
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HubClient, type HubEvent } from "../../shared/api/client";
import { AllProjects, ClassicLens, MessagesLens } from "./ClassicLenses";
import { clearGraphBack, currentGraphBack } from "./graphBack";
import { takeOpenIntent } from "./openIntent";
import { openMessagesWith, takeMessagesFocus } from "./messagesFocus";
import shop from "../../../../test/fixtures/project-map.json";
import { takeSavedPrompt } from "./savedPromptIntent";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { Screen } from "../routes";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let style: HTMLStyleElement;
beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
    clear: () => storage.clear(),
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  style = document.createElement("style");
  style.textContent = readFileSync(new NodeURL("../theme.css", import.meta.url), "utf8");
  document.head.append(style);
});
afterEach(() => { act(() => root.unmount()); host.remove(); style.remove(); clearMocks(); clearGraphBack(); takeMessagesFocus(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("embedded classic lenses", () => {
  it("has one empty-project primary and keeps ordinary project starts visible", () => {
    const start = vi.fn();
    const wake = vi.fn();
    act(() => root.render(<AllProjects projects={[]} live={[]} onNavigate={() => {}} onStartProject={start} />));
    expect(host.querySelectorAll('[data-variant="primary"]')).toHaveLength(1);
    expect(host.textContent).toContain("No projects yet");
    act(() => host.querySelector<HTMLButtonElement>('[data-variant="primary"]')?.click());
    expect(start).toHaveBeenCalledTimes(1);
    act(() => root.render(<AllProjects projects={["trantor"]} live={[]} onNavigate={() => {}} onStartProject={start} onWake={wake} />));
    const launch = host.querySelector<HTMLButtonElement>('[aria-label="Start trantor"]');
    expect(launch).not.toBeNull();
    expect(launch?.className).not.toContain("opacity-0");
    act(() => launch?.click());
    expect(wake).toHaveBeenCalledWith("trantor");
  });

  it("shows missing identity as unavailable, separate from empty success", () => {
    act(() => root.render(<MessagesLens client={new HubClient("http://test")} me="" />));
    expect(host.textContent).toContain("Messages unavailable");
    expect(host.textContent).toContain("signed identity");
    expect(host.textContent).not.toContain("Nothing waiting");
  });

  it("hides the classic header (title + lens row) but keeps the Feed's own filters", async () => {
    const client = new HubClient("http://127.0.0.1:1");
    vi.spyOn(client, "events").mockResolvedValue({ events: [] });
    vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
    act(() => root.render(<ClassicLens client={client} project="trantor" me="operator" lens="feed" onNavigate={() => {}} />));
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    const header = host.querySelector("[data-v2-embed] header");
    if (!header) throw new Error("the classic lens drew no header at all");
    expect(getComputedStyle(header).display).toBe("none");
    expect([...host.querySelectorAll("button")].some(b => b.textContent === "all")).toBe(true);
  });

  it.each(["feed", "bus"] as const)("%s shows a delayed skeleton instead of empty success while its first read is pending", async lens => {
    vi.useFakeTimers();
    try {
      const client = new HubClient("http://127.0.0.1:1");
      vi.spyOn(client, "events").mockReturnValue(new Promise(() => {}));
      vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
      vi.spyOn(client, "peers").mockResolvedValue([]);
      vi.spyOn(client, "tasks").mockResolvedValue([]);
      await act(async () => { root.render(<ClassicLens client={client} project="trantor" me="operator" lens={lens} onNavigate={() => {}} />); await Promise.resolve(); await Promise.resolve(); });
      expect(host.querySelector('[aria-busy="true"]')).not.toBeNull();
      expect(host.textContent).not.toContain("No events yet");
      expect(host.textContent).not.toContain("This is the beginning");
      act(() => { vi.advanceTimersByTime(1000); });
      expect(host.querySelector('[data-loading-phase="loading"] [aria-hidden="true"]')).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  // #14495, #19034: what the map opens must land in the Workspace with the intent and the way back recorded.
  it.each(["trantor", "other"])("the map's file, commit and question each reach the Workspace of %s", async project => {
    mockIPC(command => command === "workspace_cli" ? JSON.stringify({ state: "ready", map: { ...shop, project } }) : null);
    const gone: Screen[] = [];
    act(() => root.render(<ClassicLens client={new HubClient("http://127.0.0.1:1")} project={project} me="operator" lens="graph" onNavigate={s => gone.push(s)} />));
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    const press = (text: string) => act(() => { [...host.querySelectorAll("button")].find(b => b.textContent?.includes(text))?.click(); });
    press("What changed"); press("Sold-out treats"); press("The order book");
    expect(takeOpenIntent(project)).toEqual({ kind: "file", path: "server/orders.mjs", fromGraph: true });
    expect(currentGraphBack()).toEqual({ project, path: "server/orders.mjs" });
    press("Commit 2222222");
    expect(takeOpenIntent(project)).toEqual({ kind: "commit", sha: "2222222", fromGraph: true });
    expect(currentGraphBack()).toEqual({ project, sha: "2222222" });
    press("The parts");
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Ask about this project"]');
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "What is slow?"); input?.dispatchEvent(new Event("input", { bubbles: true })); });
    act(() => { input?.form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(takeSavedPrompt(project)?.text).toBe("On the project map: What is slow?");
    expect(currentGraphBack()).toEqual({ project, question: true });
    expect(gone).toEqual(["workspace", "workspace", "workspace"]);
  });
});

describe("MessagesLens focus (#14495)", () => {
  const ev = (by: string, text: string, id: number): HubEvent => ({ id, ts: id * 1000, type: "message", by, toSession: "operator", text, project: "trantor", msgId: id });

  it("an Inbox jump opens the sender's thread, and a later jump switches threads", async () => {
    const client = new HubClient("http://127.0.0.1:1");
    vi.spyOn(client, "events").mockResolvedValue({
      events: [ev("glm-5:trantor", "the glm thread", 1), ev("codex-8:trantor", "ship the ring", 2)],
    });
    vi.spyOn(client, "peers").mockResolvedValue([]);
    vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
    openMessagesWith("codex-8:trantor");
    act(() => root.render(<StrictMode><MessagesLens client={client} me="operator" /></StrictMode>));
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    const thread = host.querySelector("section");
    expect(thread?.textContent).toContain("codex-8:trantor");
    expect(thread?.textContent).toContain("ship the ring");
    expect(thread?.textContent).not.toContain("the glm thread");
    expect(takeMessagesFocus()).toBeNull();
    // A second jump while Messages is already on screen retargets the open thread.
    await act(async () => { openMessagesWith("glm-5:trantor"); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(host.querySelector("section")?.textContent).toContain("the glm thread");
  });
});

it("opens the question's thread when its sender also has a newer operator conversation", async () => {
  const client = new HubClient("http://127.0.0.1:1");
  vi.spyOn(client, "events").mockResolvedValue({ events: [
    { id: 1, msgId: 71, ts: 1000, type: "message", by: "codex:trantor", toSession: "person:owner", text: "the inbox question", project: "trantor" },
    { id: 2, msgId: 72, ts: 2000, type: "message", by: "codex:trantor", toSession: "operator", text: "another conversation", project: "trantor" },
  ] });
  vi.spyOn(client, "peers").mockResolvedValue([]);
  vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
  openMessagesWith("codex:trantor", 71);
  await act(async () => root.render(<MessagesLens client={client} me="operator" />));
  expect(host.querySelector('button[aria-current="true"]')?.textContent).toContain("the inbox question");
});

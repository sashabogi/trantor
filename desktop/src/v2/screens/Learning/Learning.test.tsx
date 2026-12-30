// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HubClient, type LessonRec } from "../../../shared/api/client";
import { takeMessagesFocus } from "../../shell/messagesFocus";
import { LearningScreen } from "./index";

// SAFETY: React test-only flag enables act diagnostics for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
const navigate = vi.fn();
const lessons: LessonRec[] = Array.from({ length: 8 }, (_, i) => ({
  text: `Lesson ${i}\nFull lesson text about ${i % 2 ? "testing" : "shipping"}.`,
  scope: i % 2 ? "codex" : "global", by: i % 2 ? "codex:trantor" : "claude:other",
  project: i % 2 ? "trantor" : "other", ts: new Date(2026, 11, i + 1, 12).getTime(),
}));
const client = new HubClient("http://test", async () => ({ status: 200, body: JSON.stringify({ lessons: {
  global: lessons.filter(l => l.scope === "global"), byAgent: { codex: lessons.filter(l => l.scope === "codex") },
  byProject: { trantor: lessons.filter(l => l.project === "trantor") },
} }) }));
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); navigate.mockClear(); });
afterEach(() => { act(() => root.unmount()); host.remove(); takeMessagesFocus(); });
const mount = async (hub = client) => { await act(async () => root.render(<LearningScreen client={hub} project="trantor" onNavigate={navigate} />)); };
function control(label: string) {
  const field = [...host.querySelectorAll("label")].find(el => el.textContent?.includes(label));
  const element = document.getElementById(field?.htmlFor ?? "");
  if (!(element instanceof HTMLInputElement || element instanceof HTMLSelectElement)) throw new Error(`Missing ${label}`);
  return element;
}
async function change(label: string, value: string) {
  const element = control(label);
  const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}
const rows = () => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Lessons"] button')];
it("lists every global and agent lesson once, newest first, and opens full text and its author session", async () => {
  await mount();
  expect(rows()).toHaveLength(8);
  expect(rows().map(b => b.textContent?.match(/Lesson \d/)?.[0])).toEqual(["Lesson 7", "Lesson 6", "Lesson 5", "Lesson 4", "Lesson 3", "Lesson 2", "Lesson 1", "Lesson 0"]);
  await act(async () => rows()[0].click());
  const detail = host.querySelector('[aria-label="Lesson details"]');
  expect(detail?.textContent).toContain(lessons[7].text);
  await act(async () => detail?.querySelector<HTMLButtonElement>("button")?.click());
  expect(takeMessagesFocus()).toEqual({ session: "codex:trantor" });
  expect(navigate).toHaveBeenCalledWith("messages", "trantor");
});
it("combines text, project, author and inclusive date filters without leaving hidden details open", async () => {
  await mount();
  await act(async () => rows()[0].click());
  await change("Search lessons", "TESTING");
  expect(rows()).toHaveLength(4);
  await change("Project", "trantor");
  await change("Agent", "codex:trantor");
  await change("From date", "2026-12-02");
  await change("Through date", "2026-12-04");
  expect(rows().map(b => b.textContent?.match(/Lesson \d/)?.[0])).toEqual(["Lesson 3", "Lesson 1"]);
  expect(host.querySelector('[aria-label="Lesson details"]')).toBeNull();
  await change("Agent", "claude:other");
  expect(rows()).toHaveLength(0);
  expect(host.textContent).toContain("No matching lessons.");
});
it("distinguishes pending, error, retry and empty responses", async () => {
  let resolve: ((value: { status: number; body: string }) => void) | undefined;
  let calls = 0;
  const hub = new HubClient("http://test", () => {
    calls++;
    if (calls === 1) return new Promise(r => { resolve = r; });
    return Promise.resolve({ status: 200, body: JSON.stringify({ lessons: { global: [], byAgent: {} } }) });
  });
  await mount(hub);
  expect(host.querySelector('[aria-label="Loading lessons"]')).not.toBeNull();
  expect(host.textContent).not.toContain("No lessons yet.");
  await act(async () => resolve?.({ status: 500, body: "unavailable" }));
  expect(host.textContent).toContain("Lessons unavailable");
  const retry = [...host.querySelectorAll("button")].find(b => b.textContent === "Retry");
  expect(retry).toBeDefined();
  await act(async () => retry?.click());
  expect(host.textContent).toContain("No lessons yet.");
});

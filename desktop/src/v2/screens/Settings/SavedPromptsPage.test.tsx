// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { getSavedPrompts, SAVED_PROMPTS_STORAGE_KEY, writeSavedPrompts } from "../../../features/chat/savedPrompts";
import { stubMemoryStorage } from "../../ui/memoryStorage.testkit";
import { SavedPromptsPage } from "./SavedPromptsPage";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  stubMemoryStorage();
  writeSavedPrompts([]);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  writeSavedPrompts([]);
});

function button(text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find(item => item.textContent === text);
  if (!found) throw new Error(`No button: ${text}`);
  return found;
}

function input(label: string, value: string): void {
  const field = [...host.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")].find(item => item.labels?.[0]?.textContent?.startsWith(label));
  if (!field) throw new Error(`No field: ${label}`);
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("adds, edits and deletes named prompts in app settings", async () => {
  await act(async () => { root.render(<SavedPromptsPage />); });
  expect(host.textContent).toContain("No saved prompts yet");
  act(() => button("Add prompt").click());
  input("Prompt name", "Review diff");
  input("Prompt text", "Review the current diff for regressions.");
  act(() => button("Save prompt").click());
  const saved = getSavedPrompts();
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ name: "Review diff", text: "Review the current diff for regressions." });
  expect(JSON.parse(localStorage.getItem(SAVED_PROMPTS_STORAGE_KEY) ?? "[]")).toEqual(saved);

  act(() => button("Edit").click());
  input("Prompt text", "Review the current diff and run its focused tests.");
  act(() => button("Save prompt").click());
  expect(getSavedPrompts()).toEqual([{ id: saved[0].id, name: "Review diff", text: "Review the current diff and run its focused tests." }]);

  act(() => button("Delete").click());
  expect(getSavedPrompts()).toEqual([]);
  expect(JSON.parse(localStorage.getItem(SAVED_PROMPTS_STORAGE_KEY) ?? "null")).toEqual([]);
});

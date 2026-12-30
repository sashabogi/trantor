import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSavedPrompt, takeSavedPrompt } from "./savedPromptIntent";

const question = (text: string) => ({ id: "map-question", name: "Question on the map", text });
let kept: Map<string, string>;
beforeEach(() => { kept = new Map(); vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) }); });
afterEach(() => { vi.unstubAllGlobals(); });

it("keeps a question for each project over a restart, and hands it out once", async () => {
  runSavedPrompt("shop", question("What is slow?")); runSavedPrompt("bakery", question("Who bakes?"));
  vi.resetModules();
  const later = await import("./savedPromptIntent");
  expect(later.takeSavedPrompt("shop")?.text).toBe("What is slow?"); expect(later.takeSavedPrompt("shop")).toBeNull();
  expect(later.takeSavedPrompt("bakery")?.text).toBe("Who bakes?"); expect(kept.size).toBe(0);
});
it("adds a second question to the one that waits; another prompt takes its place", () => {
  runSavedPrompt("shop", question("One?")); runSavedPrompt("shop", question("Two?"));
  expect(takeSavedPrompt("shop")?.text).toBe("One?\n\nTwo?");
  runSavedPrompt("shop", question("One?")); runSavedPrompt("shop", { id: "p", name: "P", text: "/status" });
  expect(takeSavedPrompt("shop")?.text).toBe("/status");
});
it("still works where nothing can be stored", () => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new Error("full"); }, removeItem: () => {} });
  runSavedPrompt("shop", question("One?")); expect(takeSavedPrompt("shop")?.text).toBe("One?"); expect(takeSavedPrompt("shop")).toBeNull();
});

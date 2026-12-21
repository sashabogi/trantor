import { expect, it } from "vitest";
import { assistantActivityKey } from "./assistantActivity";
import type { Turn } from "./streaming";

it("tracks streamed text, appended blocks and new assistant turns without serializing content", () => {
  const turns: Turn[] = [{ role: "assistant", blocks: [{ kind: "text", text: "a" }] }];
  const initial = assistantActivityKey(turns);
  turns[0].blocks[0].text += "b";
  const text = assistantActivityKey(turns);
  expect(text).not.toBe(initial);
  turns[0].blocks.push({ kind: "tool", text: "pwd" });
  const tool = assistantActivityKey(turns);
  expect(tool).not.toBe(text);
  turns.push({ role: "user", blocks: [{ kind: "text", text: "continue" }] });
  expect(assistantActivityKey(turns)).toBe(tool);
  turns.push({ role: "assistant", blocks: [] });
  expect(assistantActivityKey(turns)).not.toBe(tool);
  expect(assistantActivityKey([])).toBe("");
});

it("does not read old block contents or copy large assistant text", () => {
  const turns: Turn[] = [{ role: "assistant", blocks: [
    { kind: "tool", get text(): string { throw new Error("old block was read"); } },
    { kind: "text", text: "x".repeat(100_000) },
  ] }];
  expect(assistantActivityKey(turns)).toBe("0:::2:100000");
});

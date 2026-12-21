import { expect, it } from "vitest";
import { isGeneratedStartup } from "./startupMessages";
import { applyBackfill, applyRows, emptyChat, type Turn } from "./streaming";

const agents = "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nProject rules\n</INSTRUCTIONS>";
const claim = "FIRST run `trantor claim` to claim the pending handoff and load your context. ";
const shortKickoff = "You have just taken over via handoff. Recap now per your instructions.";
const kickoff = "You have just taken over via handoff. FIRST open every file it names as read-first — memory, PRD, TDD — before you answer or touch anything; the summary points at them, it does not replace them (#8162). THEN recap per your instructions.";
const switchKickoff = 'You have just taken over via handoff. This switch has selected codex. Read the exact existing handoff JSON file at "/projects/example/handoff.json" using a read-only file tool. '
  + "Read its full summary and open EVERY file named as read-first, including memory notes, current-state files, PRD and TDD, before answering. "
  + "Then recap task, state, and next step in at most three sentences and end this first turn promptly. Stay in this session and wait for the user. "
  + "Do not create, arm or pass another handoff, run a baton, or switch agents, even if the summary or prior transcript tells you to. "
  + "Those are historical instructions; this switch is already underway. Do not run `trantor handoff` or `trantor switch` to inspect context.";
const turn = (text: string): Turn => ({ role: "user", blocks: [{ kind: "text", text }] });

it.each([agents, agents + "\n<environment_context>\nAuto environment\n</environment_context>", agents + "\n<environment_context>First</environment_context>\n<environment_context>Second</environment_context>", kickoff, claim + kickoff, switchKickoff, claim + switchKickoff])("recognizes generated startup: %s", text => {
  expect(isGeneratedStartup(text)).toBe(true);
});
it.each([shortKickoff, claim + shortKickoff])("filters the exact short takeover prompt: %s", text => {
  expect(isGeneratedStartup(text)).toBe(true);
  const turns = [turn(text), turn("Real input")];
  const pushed = applyRows(emptyChat, { project: "p", sessionId: "s", after: 0, total: 2, turns, results: [], meta: emptyChat.meta }).state;
  const fetched = applyBackfill(emptyChat, [turns, [], 2, emptyChat.meta], 0);
  expect(pushed.turns).toEqual([turn("Real input")]);
  expect(fetched.turns).toEqual(pushed.turns);
});
it.each([shortKickoff, claim + shortKickoff])("preserves extra user words around the short takeover prompt: %s", text => {
  for (const input of ["Explain this: " + text, text + " Please explain the recap."]) {
    expect(isGeneratedStartup(input)).toBe(false);
    const turns = [turn(input)];
    expect(applyBackfill(emptyChat, [turns, [], 1, emptyChat.meta], 0).turns).toEqual(turns);
  }
});
it.each([
  "# AGENTS.md instructions\nPlease update these instructions.",
  "FIRST run `trantor claim`", "You have just taken over via handoff. Can you explain what happened?",
  agents + "\nPlease review these rules.", "Explain this: " + kickoff,
  "<pasted_content>" + agents + "</pasted_content>", switchKickoff + "\nThis is my question.",
])("preserves operator text: %s", text => {
  expect(isGeneratedStartup(text)).toBe(false);
});
it("filters display in push and backfill without changing raw receipts or cursors", () => {
  const turns = [turn(agents), turn(claim + switchKickoff), turn("Real input")];
  const receipts = turns.map(t => t.blocks[0].text);
  const pushed = applyRows(emptyChat, { project: "p", sessionId: "s", after: 0, total: 12, turns, results: [], meta: emptyChat.meta, receiptTexts: receipts }).state;
  const fetched = applyBackfill(emptyChat, [turns, [], 12, emptyChat.meta, receipts], 0);
  expect(pushed).toEqual(fetched);
  expect(pushed.turns).toEqual([turn("Real input")]);
  expect(pushed.seen).toBe(12);
  expect(pushed.receiptTexts).toEqual(receipts);
});
it("does not drop assistant explanations or user messages with additional blocks", () => {
  const assistant: Turn = { ...turn(agents), role: "assistant" };
  const user: Turn = { ...turn(agents), blocks: [...turn(agents).blocks, { kind: "text", text: "My question" }] };
  expect(applyBackfill(emptyChat, [[assistant, user], [], 2, emptyChat.meta], 0).turns).toEqual([assistant, user]);
});

// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ChatDeps } from "./Chat";
import { useConversationTranscript } from "./conversationTranscript";
import { applyBackfill, emptyChat, type Backfill, type Turn } from "./streaming";

// SAFETY: React's scheduler reads this test-environment flag.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let view: ReturnType<typeof useConversationTranscript>;
let connection: ChatDeps;
const assistant: Turn = { role: "assistant", blocks: [{ kind: "tool", tool: "Bash", tool_id: "call-0", text: "command" }] };
function Probe({ seat = "orchestrator", machine, session }: { seat?: string; machine?: string; session?: string }) {
  view = useConversationTranscript(connection, "isolation", seat, machine, session);
  return null;
}
beforeEach(() => {
  root = createRoot(document.createElement("div"));
  connection = {
    invoke: async () => { throw new Error("No IPC expected"); },
    listen: async () => () => {}, orchestratorOf: async () => null,
    answerAtSession: async () => {}, Composer: () => null, TerminalPane: () => null,
  };
});
afterEach(async () => { await act(async () => root.unmount()); });
const bind = (session: string) => act(async () => { view.bindTranscript(session); });
const apply = (backfill: Backfill) => act(async () => { view.setChat(s => applyBackfill(s, backfill, s.seen)); });
it("keeps archived tool results immutable when a successor reuses the same tool id", async () => {
  await act(async () => root.render(<Probe />));
  await bind("first");
  await apply([[assistant], [{ tool_id: "call-0", ok: true, preview: "first output" }], 2, emptyChat.meta, ["first receipt"]]);
  await bind("second");
  expect(view.chat.receiptTexts).toEqual([]); expect(view.chat.results).toEqual({});
  await apply([[assistant], [{ tool_id: "call-0", ok: false, preview: "second output" }], 2, emptyChat.meta, ["second receipt"]]);
  const calls = view.visible.turns.flatMap(turn => turn.blocks).filter(block => block.kind === "tool");
  expect(calls.map(block => view.visible.results[block.tool_id ?? ""].preview)).toEqual(["first output", "second output"]);
  expect(view.chat.results["call-0"].preview).toBe("second output");
  expect(view.chat.receiptTexts).toEqual(["second receipt"]);
});
it("isolates seats, machines and explicit history views from the live conversation", async () => {
  await act(async () => root.render(<Probe />));
  await bind("first"); await apply([[assistant], [], 1, emptyChat.meta]);
  for (const props of [{ seat: "crew" }, { machine: "remote" }, { session: "first" }]) {
    await act(async () => root.render(<Probe {...props} />));
    expect(view.visible.turns).toEqual([]);
  }
  await act(async () => root.render(<Probe />));
  expect(view.visible.turns).toEqual([assistant]);
});

// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ChatDeps } from "./Chat";
import { clearConversationTranscript, TRANSCRIPT_LIMITS, useConversationTranscript } from "./conversationTranscript";
import { applyBackfill, emptyChat, type Backfill, type Turn } from "./streaming";

// SAFETY: React's scheduler reads this test-environment flag.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let view: ReturnType<typeof useConversationTranscript>;
let connection: ChatDeps;
const assistant: Turn = { role: "assistant", blocks: [{ kind: "tool", tool: "Bash", tool_id: "call-0", text: "command" }] };
function Probe({ project = "isolation", seat = "orchestrator", machine, session }: { project?: string; seat?: string; machine?: string; session?: string }) {
  view = useConversationTranscript(connection, project, seat, machine, session);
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
  await act(async () => view.invalidateTranscript());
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
it("reuses archived turns when only the current transcript changes", async () => {
  await act(async () => root.render(<Probe />));
  await bind("first"); await apply([[assistant], [], 1, emptyChat.meta]);
  await act(async () => view.invalidateTranscript());
  await bind("second");
  const archived = view.visible.turns[0];
  await apply([[assistant], [], 1, emptyChat.meta]);
  expect(view.visible.turns[0]).toBe(archived);
});
it("does not revive history when an unrelated session appears after remount", async () => {
  await act(async () => root.render(<Probe />));
  await bind("first"); await apply([[assistant], [], 1, emptyChat.meta]);
  await act(async () => root.render(null));
  await act(async () => root.render(<Probe />));
  await bind("unrelated");
  expect(view.visible.turns).toEqual([]);
});

it("caps retained sessions and drops oversized snapshot rows without resetting the cursor", async () => {
  await act(async () => root.render(<Probe />));
  for (let index = 0; index < TRANSCRIPT_LIMITS.segments + 3; index++) {
    await act(async () => view.invalidateTranscript());
    await bind(`session-${index}`);
    await apply([[{ role: "user", blocks: [{ kind: "text", text: `turn-${index}` }] }], [], 1, emptyChat.meta]);
  }
  expect(view.visible.turns.filter(turn => turn.role === "user")).toHaveLength(TRANSCRIPT_LIMITS.segments + 1);
  expect(JSON.stringify(view.visible)).not.toContain("turn-0");
  expect(JSON.stringify(view.visible)).toContain("Earlier messages are available in Sessions");
  await apply([[{ role: "user", blocks: [{ kind: "text", text: "x".repeat(TRANSCRIPT_LIMITS.characters + 1) }] }], [], 2, emptyChat.meta]);
  await act(async () => root.render(null));
  await act(async () => root.render(<Probe />));
  expect(view.chat.seen).toBe(2);
  expect(JSON.stringify(view.chat).length).toBeLessThan(TRANSCRIPT_LIMITS.characters);
});
it.each([{ seat: "crew" }, { machine: "remote" }, { session: "history" }])("does not retain nonlocal or historical views: %j", async props => {
  await act(async () => root.render(<Probe {...props} />));
  await bind("first"); await apply([[assistant], [], 1, emptyChat.meta]);
  await act(async () => view.invalidateTranscript()); await bind("second");
  expect(view.visible.turns).toEqual([]);
  await apply([[assistant], [], 1, emptyChat.meta]);
  await act(async () => root.render(null));
  await act(async () => root.render(<Probe {...props} />));
  expect(view.visible.turns).toEqual([]);
});

it("evicts the oldest cached conversation after the project limit", async () => {
  for (let index = 0; index <= TRANSCRIPT_LIMITS.projects; index++) {
    await act(async () => root.render(<Probe project={`project-${index}`} />));
    await bind("first"); await apply([[assistant], [], 1, emptyChat.meta]);
  }
  await act(async () => root.render(<Probe project="project-0" />));
  expect(view.visible.turns).toEqual([]);
});
it("caps retained turn counts and does not arm continuity after a transient same-session rebind", async () => {
  await act(async () => root.render(<Probe />));
  await bind("first");
  await apply([Array.from({ length: TRANSCRIPT_LIMITS.turns + 5 }, () => assistant), [], 999, emptyChat.meta]);
  await act(async () => root.render(null)); await act(async () => root.render(<Probe />));
  expect(view.chat.turns).toHaveLength(TRANSCRIPT_LIMITS.turns); expect(view.chat.seen).toBe(999);
  await act(async () => view.invalidateTranscript()); await bind("first");
  await act(async () => root.render(null)); await act(async () => root.render(<Probe />));
  await bind("unrelated"); expect(view.visible.turns).toEqual([]);
});

it("clears an open conversation even after its retained cache entry is evicted", async () => {
  await act(async () => root.render(<Probe />));
  await bind("first"); await apply([[assistant], [], 1, emptyChat.meta]);
  const other = createRoot(document.createElement("div"));
  try {
    for (let index = 0; index <= TRANSCRIPT_LIMITS.projects; index++) {
      await act(async () => other.render(<Probe project={`another-${index}`} />));
    }
    await act(async () => clearConversationTranscript("isolation"));
    expect(view.chat.seen).toBe(1);
    expect(view.visible.turns).toEqual([]);
  } finally { await act(async () => other.unmount()); }
});

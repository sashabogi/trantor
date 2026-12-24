import { expect, it } from "vitest";
import type { FileHold, Message, Proposal } from "../../shared/api/client";
import { makeInboxItems } from "../screens/Inbox/model";
import { decisionsByProject } from "./decisions";

const proposal = (id: number, project: string): Proposal => ({ id, project, session: "codex:p", scope: "edit", condition: "t", exclusions: "none", status: "pending", ts: id });
const hold = (id: number, project: string): FileHold => ({ id, project, session: "a:p", other: "b:p", file: "a.ts", status: "pending", ts: id });
const question = (id: number, from: string, project?: string, refs?: number[]): Message => ({ id, ts: Date.now(), from, to: "owner", kind: "ask", text: "ok?", project, refs });

it("counts questions, proposals and held edits per project, one source for rail, bell and button", () => {
  const items = makeInboxItems({
    messages: [question(1, "a:trantor", "trantor"), question(2, "b:example-project-e", "example-project-e"), question(3, "c", undefined)],
    proposals: [proposal(1, "trantor"), proposal(2, "example-project-e")], holds: [hold(1, "trantor")], peers: [], cards: [],
  });
  expect(decisionsByProject(items)).toEqual({ trantor: 3, "example-project-e": 2 });
});

it("leaves stale questions out: one the hub has settled is safe to clear, not a decision", () => {
  const items = makeInboxItems({
    messages: [{ ...question(1, "a:trantor", "trantor"), inboxQuestion: { state: "resolved", reason: "Withdrawn" } }, question(2, "a:trantor", "trantor")],
    proposals: [], holds: [], peers: [], cards: [],
  });
  expect(decisionsByProject(items)).toEqual({ trantor: 1 });
});

// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { SessionHeader } from "./SessionHeader";
import type { SessionRow } from "../../../features/code/sessionsApi";
import type { HandoffState } from "../../../features/workspace/handoffState";
import type { ChatHeaderState } from "./ChatHeader";

let host: HTMLDivElement;
let root: Root;
let records: HandoffState[];
const state: ChatHeaderState = { title: "trantor", model: "gpt-6.3-astra", agent: "codex", sessionId: "successor", branch: "", text: null, tone: "doing", handoff: null, onBack: null };
const past: SessionRow = { id: "past", harness: "claude", title: "Repair the session switch", lastMessage: "", messageCount: 4, model: "", branch: "fix/switch", updatedAt: 1, cwd: "/project" };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  records = [];
  mockIPC(cmd => cmd === "handoff_states" ? records : null);
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); clearMocks(); vi.unstubAllGlobals(); });

it("keeps accepted history titles and their branch instead of the live project-only title", async () => {
  records = [{ project: "trantor", id: "trantor-1", state: "CLAIMED", task: "Live handoff task", claimantSessionId: "successor" }];
  await act(async () => root.render(<SessionHeader project="trantor" session={past} state={state} />));
  expect(host.querySelector('[title="trantor · Repair the session switch"]')).not.toBeNull();
  expect(host.textContent).toContain("on fix/switch");
});

it("rejects a boilerplate history title without borrowing the live focus card", async () => {
  await act(async () => root.render(<SessionHeader project="trantor" session={{ ...past, title: "You have just taken over via handoff" }} state={state}
    card={{ id: 1, project: "trantor", title: "Current work", summary: "Current focus", status: "doing" }} />));
  expect(host.querySelector('[title="trantor"]')).not.toBeNull();
  expect(host.textContent).not.toContain("Current focus");
});

it.each(["CLAIMED", "RECAPPED"] as const)("uses the actual %s handoff task for an unsummarized session card", async status => {
  records = [{ project: "trantor", id: "trantor-1", state: status, task: "Repair session switching", claimantSessionId: "successor" }];
  await act(async () => root.render(<SessionHeader project="trantor" session={null} state={state}
    card={{ id: 17476, project: "trantor", title: "Alright, well, again, we switched from Codex", status: "doing", source: "session" }} />));
  expect(host.querySelector('[title="trantor · Repair session switching"]')).not.toBeNull();
  expect(host.textContent).not.toContain("Alright");
});

it("prefers the focus summary and never lends a previous session's handoff to its successor", async () => {
  records = [{ project: "trantor", id: "trantor-1", state: "RECAPPED", task: "Previous task", claimantSessionId: "predecessor" }];
  await act(async () => root.render(<SessionHeader project="trantor" session={null} state={state} />));
  expect(host.querySelector('[title="trantor"]')).not.toBeNull();
  expect(host.textContent).not.toContain("Previous task");
  await act(async () => root.render(<SessionHeader project="trantor" session={null} state={state}
    card={{ id: 17476, project: "trantor", title: "Raw operator words", summary: "Current focus task", status: "doing", source: "session" }} />));
  expect(host.querySelector('[title="trantor · Current focus task"]')).not.toBeNull();
});

it("uses a current focus summary ahead of the same session's handoff task", async () => {
  records = [{ project: "trantor", id: "trantor-1", state: "RECAPPED", task: "Earlier handoff task", claimantSessionId: "successor" }];
  await act(async () => root.render(<SessionHeader project="trantor" session={null} state={state}
    card={{ id: 17476, project: "trantor", title: "Raw operator text", summary: "Current focus task", status: "doing", source: "capture" }} />));
  expect(host.querySelector('[title="trantor · Current focus task"]')).not.toBeNull();
  expect(host.textContent).not.toContain("Earlier handoff task");
});

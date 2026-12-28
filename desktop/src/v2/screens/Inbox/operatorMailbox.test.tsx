import { mockLegacyInboxIPC as mockIPC } from "../../../features/inbox/legacyInbox.testkit";
// @vitest-environment happy-dom
// #17577: the hub routes an owner or person ask to the operator's session but keeps its stored
// addressee, so the Inbox reads it as the reader's own — or every needs-you count misses the ask.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { HubClient, type Message } from "../../../shared/api/client";
import { hasAnswered } from "../../../shared/seen";
import { InboxScreen } from "./index";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORCH = "studio-mac:trantor";
const mail = (id: number, to: string, text: string, over: Partial<Message> = {}): Message => ({ id, ts: Date.now() - id, from: ORCH, to,
  project: "trantor", kind: "ask", text, refs: [42], inboxQuestion: { state: "open" }, ...over });

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  mockIPC(command => command === "identity_name" ? "sasha@mac" : command === "plugin:event|listen" ? 1 : null);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); clearMocks(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("lists the owner and person asks the hub routed to the signed-in operator, and not a broadcast", async () => {
  const client = new HubClient("http://test");
  const inbox = vi.spyOn(client, "inbox").mockResolvedValue({ cursor: 52925, messages: [
    mail(52923, "owner", "Push main to GitHub now?", { options: ["Push now", "Wait for review"] }),
    mail(52924, "person:sasha", "Which region should the leads land in?"),
    mail(52925, "all", "Heads up: main moved.", { kind: "status", inboxQuestion: undefined }),
  ] });
  vi.spyOn(client, "tasks").mockResolvedValue([]);
  vi.spyOn(client, "peers").mockResolvedValue([]);
  vi.spyOn(client, "proposals").mockResolvedValue({ proposals: [], pendingCount: 0 });
  vi.spyOn(client, "holds").mockResolvedValue({ holds: [] });
  vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
  const send = vi.spyOn(client, "send").mockResolvedValue({ ok: true, id: 52930 });
  vi.spyOn(client, "delivered").mockResolvedValue();
  await act(async () => { root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />); });

  expect(inbox).toHaveBeenCalledWith("sasha@mac");
  expect(host.querySelector("[data-page-header] p")?.textContent).toBe("2 need you");
  expect(host.querySelector('[data-inbox-key="message-52923"]')).not.toBeNull();
  expect(host.querySelector('[data-inbox-key="message-52924"]')).not.toBeNull();
  expect(host.querySelector('[data-inbox-key="message-52925"]')).toBeNull();

  const answer = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Quick answers"] button')].find(button => button.textContent === "Push now");
  expect(answer).toBeDefined();
  await act(async () => { answer?.click(); });
  expect(send).toHaveBeenCalledWith(ORCH, "Push now", "trantor", 52923);
  expect(hasAnswered(52923)).toBe(true);
  expect(host.querySelector('[data-inbox-key="message-52923"]')).toBeNull();
  expect(host.querySelector("[data-page-header] p")?.textContent).toBe("1 needs you");
});

it("still leaves another session's asks and a relay to the recorder out", async () => {
  const client = new HubClient("http://test");
  vi.spyOn(client, "inbox").mockResolvedValue({ cursor: 3, messages: [
    mail(1, "owner", "Push?", { from: "codex-3:trantor" }),
    mail(2, "recorder", "Which ticket is this about?"),
    mail(3, "codex-3:trantor", "Need more scope?"),
  ] });
  vi.spyOn(client, "tasks").mockResolvedValue([]);
  vi.spyOn(client, "peers").mockResolvedValue([]);
  vi.spyOn(client, "proposals").mockResolvedValue({ proposals: [], pendingCount: 0 });
  vi.spyOn(client, "holds").mockResolvedValue({ holds: [] });
  vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
  await act(async () => { root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />); });
  expect(host.querySelector('[data-inbox-key="message-1"]')).not.toBeNull();
  expect(host.querySelector('[data-inbox-key="message-2"]')).toBeNull();
  expect(host.querySelector('[data-inbox-key="message-3"]')).toBeNull();
});

import { mockLegacyInboxIPC as mockIPC } from "../../../features/inbox/legacyInbox.testkit";
// @vitest-environment happy-dom
// #13990/#14053: rank by what an answer unblocks, group stale questions, and answer without leaving the inbox.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { HubClient, type Card, type HubEvent, type Message, type Proposal } from "../../../shared/api/client";
import { hasSeen } from "../../../shared/seen";
import { openInboxItem, takeInboxItem } from "../../shell/inboxIntent";
import { takeMessagesFocus } from "../../shell/messagesFocus";
import { captureWake, useCaptureEvents } from "../../shell/capture";
import { useOpenProjects } from "../../shell/openProjects";
import { InboxScreen } from "./index";
import { asksSomething, makeInboxItems, questionWaits, rankInboxItems, splitStaleItems } from "./model";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const message = (id: number, from: string, refs: number[] = [], ts = Date.now() - 10_000 + id): Message => ({
  id, from, to: "owner", kind: "ask", project: "trantor", text: `Question ${id}`, refs, ts,
});
const card = (id: number, status: string): Card => ({ id, status, project: "trantor", title: `Card ${id}` });

describe("Inbox model", () => {
  it("ranks live questions with operator approvals even when the sender is offline", () => {
    const items = makeInboxItems({ messages: [message(1, "codex-8", [11]), message(2, "glm-5", [11])],
      proposals: [], holds: [], peers: [], cards: [card(11, "blocked")] });
    expect(rankInboxItems(items, "ranked", [{ session: "glm-5", online: false }]).map(item => item.key))
      .toEqual(["message-2", "message-1"]);
  });

  it("groups questions the hub has settled as stale with their reasons", () => {
    const items = makeInboxItems({
      messages: [{ ...message(10, "codex-8"), inboxQuestion: { state: "resolved", reason: "codex-8 asked again since" } }, message(11, "codex-8"),
        { ...message(12, "kimi-9", [20]), inboxQuestion: { state: "resolved", reason: "#20 is done" } }, message(13, "glm-5", [21])],
      proposals: [], holds: [], peers: [], cards: [card(20, "done"), card(21, "testing")],
    });
    const groups = splitStaleItems(items);
    expect(groups.live.map(item => item.key)).toEqual(["message-11", "message-13"]);
    expect(groups.stale.map(item => item.key)).toEqual(["message-10", "message-12"]);
    expect(groups.stale[0]?.stale).toEqual({ stale: true, reason: "codex-8 asked again since" });
    expect(groups.stale[1]?.stale).toEqual({ stale: true, reason: "#20 is done" });
  });

  // #15751: the guardian's dry-run notice reached Needs you as a Question with Go ahead / No / Hold off.
  it("files a message as a Question only when it asks something; a no-action alert never waits on you", () => {
    const dryRun: Message = { ...message(30, "claude:trantor-duty"), project: "ibkr", kind: "alert",
      text: "DRY RUN: nothing was stopped. No action needed; the guardian is observing. resource guardian: observed 6465 ibkr-app" };
    const statusNote: Message = { ...message(31, "codex-8"), kind: "status", text: "Rebased onto main, tests green." };
    const askingAlert: Message = { ...message(32, "codex-8"), kind: "alert", text: "ibkr-app holds 9 GiB. Stop it?" };
    const plain: Message = { ...message(33, "glm-5"), kind: undefined, text: "Ship the fix behind the flag or wait for review" };
    const noReply: Message = { ...message(34, "glm-5"), kind: "status", text: "FYI the hub restarted; no reply needed." };
    expect([dryRun, statusNote, askingAlert, plain, noReply].map(asksSomething)).toEqual([false, false, false, false, false]);
    const items = makeInboxItems({ messages: [dryRun, statusNote, askingAlert, plain, noReply], proposals: [], holds: [], peers: [], cards: [] });
    expect(items).toEqual([]);
    expect(questionWaits(dryRun, [dryRun], [])).toBe(false);
    expect(questionWaits(askingAlert, [askingAlert], [])).toBe(false);
  });
});

describe("InboxScreen", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); }, clear: () => storage.clear(), key: () => null, length: 0,
    });
    mockIPC(command => command === "identity_name" ? "owner" : command === "plugin:event|listen" ? 1 : null);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    clearMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("groups a hand-off, scopes File to its IDs and leaves other sessions waiting", async () => {
    const client = new HubClient("http://test");
    mockIPC(command => command === "identity_name" ? "owner" : command === "known_projects" ? ["demo"] : null);
    vi.spyOn(client, "inbox").mockResolvedValue({ messages: [], cursor: 0 });
    vi.spyOn(client, "tasks").mockResolvedValue([]);
    vi.spyOn(client, "policy").mockResolvedValue({ autonomy: { "*": 4 }, links: [] });
    vi.spyOn(client, "peers").mockResolvedValue([]);
    vi.spyOn(client, "proposals").mockResolvedValue({ proposals: [], pendingCount: 0 });
    vi.spyOn(client, "holds").mockResolvedValue({ holds: [] });
    vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
    vi.spyOn(client, "events").mockResolvedValue({ events: [] });
    const tickets = [1, 2, 3].map(id => ({ intake_id: id, ts: 10 - id, title: `Ticket ${id}`, recorded_by: { name: "Sam" }, machine: "relay-mac",
      session: { id: id === 3 ? "other" : "first", title: "Recording" } }));
    vi.spyOn(client, "intake").mockResolvedValueOnce(tickets).mockResolvedValue(tickets.slice(2));
    const file = vi.spyOn(client, "fileIntake").mockResolvedValue({ project: "demo", started: false, tickets: [], errors: [], approval: "ask" });
    await act(async () => root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />));
    const click = async (label: string) => {
      const button = [...host.querySelectorAll("button")].find(b => b.textContent === label);
      expect(button).toBeDefined();
      await act(async () => button?.click());
    };
    expect(host.textContent).toContain("Sam recorded 2 tickets via relay-mac");
    await click("Start new project");
    expect(host.textContent).toContain("Project name");
    await click("File into…");
    const select = host.querySelector("select");
    if (!select) throw new Error("Missing project picker");
    await act(async () => { select.value = "demo"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await click("File");
    expect(file).toHaveBeenCalledWith(false, "demo", [1, 2]);
    expect(host.textContent).toContain("Ticket 3");
    await click("Leave");
    expect(file).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Nothing waiting on you.");
  });

  it("opens a started project in the rail and wakes only on release or explicit AUTO", async () => {
    const client = new HubClient("http://test");
    const wake = vi.fn().mockResolvedValue(true);
    const add = vi.fn();
    const report = vi.fn();
    const events = vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
    vi.spyOn(client, "tasks").mockResolvedValue([]);
    vi.spyOn(client, "policy").mockResolvedValue({ autonomy: { "*": 4 }, links: [] });
    mockIPC(command => command === "orchestrator_states" ? {} : null);
    function Shell() {
      useCaptureEvents(client, add, wake, report);
      const rail = useOpenProjects("", false, []);
      return <div>{rail.open.join(",")}</div>;
    }
    await act(async () => root.render(<Shell />));
    const push = events.mock.calls[0][0];
    const ticket = { ts: 10, project: "demo", taskId: 123, type: "created", source: "capture" };
    await act(async () => {
      push({ ...ticket, needsApproval: true });
      push({ ts: 11, project: "demo", type: "intake.filed", started: true });
    });
    expect(add).toHaveBeenCalledWith("demo");
    expect(host.textContent).toBe("demo");
    expect(wake).not.toHaveBeenCalled();
    await act(async () => push({ ...ticket, type: "capture.approved" }));
    await act(async () => push({ ...ticket, type: "capture.approved" }));
    expect(wake.mock.calls).toEqual([["demo", 123]]);
    await act(async () => push({ ...ticket, taskId: 124, needsApproval: false }));
    expect(wake).toHaveBeenCalledWith("demo", 124);
    expect(report).not.toHaveBeenCalled();
  });

  it("never interrupts a live orchestrator and coalesces simultaneous releases", async () => {
    mockIPC(command => command === "orchestrator_states" ? { live: "idle" } : "http://pinned");
    const wake = vi.fn().mockResolvedValue(true);
    const release = captureWake(wake, vi.fn(), async () => ({ autonomy: { "*": 4 }, links: [] }));
    await release("live", 81);
    await release("cold", 82, "http://other");
    expect(wake).not.toHaveBeenCalled();
    await Promise.all([release("cold", 82), release("cold", 83)]);
    expect(wake.mock.calls).toEqual([["cold", 82]]);
  });

  it("starts a missing Capture session only when project autonomy permits it", async () => {
    mockIPC(command => command === "orchestrator_states" ? {} : null);
    for (const level of [1, 2, 3, 4]) {
      const wake = vi.fn().mockResolvedValue(true);
      const release = captureWake(wake, vi.fn(), async () => ({ autonomy: { "*": 4, demo: level }, links: [] }));
      await release("demo", 90);
      expect(wake).toHaveBeenCalledTimes(level === 4 ? 1 : 0);
    }
  });

  it("starts only the selected hand-off, then opens and approves the resulting cards", async () => {
    const client = new HubClient("http://test");
    const navigate = vi.fn();
    vi.spyOn(client, "inbox").mockResolvedValue({ messages: [], cursor: 0 });
    vi.spyOn(client, "peers").mockResolvedValue([]);
    vi.spyOn(client, "proposals").mockResolvedValue({ proposals: [], pendingCount: 0 });
    vi.spyOn(client, "holds").mockResolvedValue({ holds: [] });
    vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
    const tickets = [40, 41].map(card => ({ card, intake_id: card - 30, needs_approval: true }));
    vi.spyOn(client, "intake").mockResolvedValueOnce(tickets.map(row => ({ ...row, ts: 10, title: "Ticket",
      session: { id: "a", title: "Session" } }))).mockResolvedValue([]);
    vi.spyOn(client, "events").mockResolvedValueOnce({ events: [] }).mockResolvedValue({
      events: [{ type: "intake.filed", started: true, project: "demo", tickets, ts: 12, id: 1 }] });
    const file = vi.spyOn(client, "fileIntake").mockResolvedValue({ project: "demo", started: true, approval: "ask", tickets, errors: [] });
    const approve = vi.spyOn(client, "approveCapture").mockImplementation(async card => ({ project: "demo", card }));
    vi.spyOn(client, "tasks").mockResolvedValueOnce([]).mockResolvedValueOnce(tickets.map(row => ({
      ...card(row.card, "todo"), project: "demo", needsApproval: true }))).mockResolvedValue([]);
    await act(async () => root.render(<InboxScreen client={client} project="" onNavigate={navigate} />));
    const click = async (label: string) => {
      const button = [...host.querySelectorAll("button")].find(b => b.textContent === label);
      expect(button).toBeDefined();
      await act(async () => button?.click());
    };
    await click("Start new project");
    const field = host.querySelector('form input');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "demo");
      field?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Start");
    expect(file).toHaveBeenCalledWith(true, "demo", [10, 11]);
    expect(host.textContent).toContain("demo started: 2 tickets waiting for your approval");
    await click("Open");
    expect(navigate).toHaveBeenCalledWith("workspace", "demo");
    expect(approve).not.toHaveBeenCalled();
    await click("Approve");
    expect(approve.mock.calls).toEqual([[40], [41]]);
    expect(host.textContent).toContain("Nothing waiting on you.");
  });

  it("credits the recorder on waiting cards and falls back to the signer on legacy cards", () => {
    const cards = [
      { ...card(20, "todo"), needsApproval: true, by: "owner", recorded_by: { name: "Sam" }, machine: "relay-mac" },
      { ...card(21, "todo"), needsApproval: true, by: "Alex" },
    ];
    const items = makeInboxItems({ cards, peers: [], proposals: [], holds: [], messages: [] });
    expect(items.map(item => item.title)).toEqual(expect.arrayContaining([
      expect.stringContaining("Sam recorded this ticket via relay-mac"),
      expect.stringContaining("Alex recorded this ticket"),
    ]));
  });

  it("counts only still-gated cards in the started project", () => {
    const waiting = { ...card(20, "todo"), needsApproval: true };
    const items = makeInboxItems({ cards: [waiting, card(21, "todo")], peers: [], proposals: [], holds: [], messages: [],
      filings: [{ id: 100, ts: 10, type: "intake.filed", started: true, project: "trantor",
        tickets: [{ intake_id: 1, card: 20 }, { intake_id: 2, card: 21 }] }] });
    expect(items).toMatchObject([{ title: "trantor started: 1 ticket waiting for your approval", waiting: [waiting] }]);
  });

  it("opens the requested item after loading and retargets an already mounted Inbox", async () => {
    const client = new HubClient("http://test");
    vi.spyOn(client, "inbox").mockResolvedValue({ messages: [message(162664, "first"), message(162665, "second")], cursor: 0 });
    vi.spyOn(client, "tasks").mockResolvedValue([]);
    vi.spyOn(client, "policy").mockResolvedValue({ autonomy: { "*": 4 }, links: [] });
    vi.spyOn(client, "peers").mockResolvedValue([]);
    vi.spyOn(client, "proposals").mockResolvedValue({ proposals: [], pendingCount: 0 });
    vi.spyOn(client, "holds").mockResolvedValue({ holds: [] });
    vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
    const delivered = vi.spyOn(client, "delivered").mockResolvedValue();
    openInboxItem("message-162664");
    await act(async () => root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />));
    expect(delivered).toHaveBeenCalledWith(162664);
    expect(delivered).not.toHaveBeenCalledWith(162665);
    await act(async () => openInboxItem("message-162665"));
    expect(delivered).toHaveBeenCalledWith(162665);
    expect(takeInboxItem()).toBeNull();
  });

  it("threads the operator's quick answer to the ask, acknowledges it and removes it from Needs you", async () => {
    const client = new HubClient("http://test");
    const mail = { ...message(7001, "codex-8:trantor", [42], Date.now()), kind: "ask", text: "Ship the fix?", options: ["Ship to staging", "Wait for review"] };
    const inbox = vi.spyOn(client, "inbox").mockResolvedValue({ messages: [mail], cursor: 7001 });
    vi.spyOn(client, "tasks").mockResolvedValue([card(42, "doing")]);
    vi.spyOn(client, "peers").mockResolvedValue([]);
    vi.spyOn(client, "proposals").mockResolvedValue({ proposals: [], pendingCount: 0 });
    vi.spyOn(client, "holds").mockResolvedValue({ holds: [] });
    vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
    const send = vi.spyOn(client, "send").mockResolvedValue({ ok: true, id: 7002 });
    const delivered = vi.spyOn(client, "delivered").mockResolvedValue();

    await act(async () => { root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />); });
    expect(inbox).toHaveBeenCalledWith("owner");
    expect(host.querySelector("[data-page-header] h1")?.textContent).toBe("Inbox");
    expect(host.querySelector("[data-page-header] p")?.textContent).toBe("1 needs you");
    const answer = [...host.querySelectorAll("button")].find(button => button.textContent === "Ship to staging");
    expect(answer).toBeDefined();
    expect([...host.querySelectorAll('[aria-label="Quick answers"] button')].map(button => button.textContent))
      .toEqual(mail.options);
    await act(async () => { answer?.click(); });

    expect(send).toHaveBeenCalledWith("codex-8:trantor", "Ship to staging", "trantor", mail.id);
    expect(delivered).toHaveBeenCalledWith(7001);
    expect(hasSeen(7001)).toBe(true);
    expect(host.querySelector('[data-inbox-key="message-7001"]')).toBeNull();
    expect(host.textContent).toContain("Nothing waiting on you.");
  });

  it("refreshes question resolution when its card moves", async () => {
    const client = new HubClient("http://test");
    const mail = message(7050, "seat:trantor");
    stub(client, { messages: [mail] });
    await act(async () => root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />));
    expect(host.querySelector('[data-inbox-key="message-7050"]')).not.toBeNull();
    vi.mocked(client.inbox).mockResolvedValue({ messages: [{ ...mail,
      inboxQuestion: { state: "resolved", reason: "#42 moved since this question" } }], cursor: mail.id });
    const onEvent = vi.mocked(client.streamEvents).mock.calls[0][0];
    await act(async () => onEvent({ id: 8, type: "moved", ts: Date.now(), project: "trantor", by: "orch:trantor", taskId: 42 }));
    expect(host.querySelector('[data-inbox-key="message-7050"]')).toBeNull();
    expect(host.querySelector("[data-page-header] p")?.textContent).toBe("0 need you");
  });

  it("shows no quick answers for a guardian dry-run alert that says no action is needed (#15751)", async () => {
    const client = new HubClient("http://test");
    const alert: Message = { ...message(7101, "claude:trantor-duty", [], Date.now()), project: "ibkr", kind: "alert",
      text: "DRY RUN: nothing was stopped. No action needed; the guardian is observing." };
    vi.spyOn(client, "inbox").mockResolvedValue({ messages: [alert], cursor: 7101 });
    vi.spyOn(client, "tasks").mockResolvedValue([]);
    vi.spyOn(client, "policy").mockResolvedValue({ autonomy: { "*": 4 }, links: [] });
    vi.spyOn(client, "peers").mockResolvedValue([]);
    vi.spyOn(client, "proposals").mockResolvedValue({ proposals: [], pendingCount: 0 });
    vi.spyOn(client, "holds").mockResolvedValue({ holds: [] });
    vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
    await act(async () => { root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />); });
    expect([...host.querySelectorAll("button")].some(button => button.textContent === "Go ahead")).toBe(false);
    expect(host.querySelector('[data-inbox-key="message-7101"]')).toBeNull();
    expect(host.textContent).toContain("Nothing waiting on you.");
  });
  const keyOn = (el: Element | null, k: string) => act(async () => { (el ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
    const stub = (client: HubClient, over: { messages?: Message[]; proposals?: Proposal[] }) => {
    vi.spyOn(client, "inbox").mockResolvedValue({ messages: over.messages ?? [], cursor: 1 });
    vi.spyOn(client, "tasks").mockResolvedValue([]);
    vi.spyOn(client, "policy").mockResolvedValue({ autonomy: { "*": 4 }, links: [] });
    vi.spyOn(client, "peers").mockResolvedValue([]);
    vi.spyOn(client, "proposals").mockResolvedValue({ proposals: over.proposals ?? [], pendingCount: 0 });
    vi.spyOn(client, "holds").mockResolvedValue({ holds: [] });
    vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
    vi.spyOn(client, "delivered").mockResolvedValue();
  };

  it("Deny has a Cancel and Escape backs out of the note without deciding (#14268)", async () => {
    const client = new HubClient("http://test");
    stub(client, { proposals: [{ id: 3, session: "kimi-9", project: "trantor", scope: "restart", condition: "dead", exclusions: "live", status: "pending", ts: 300 }] });
    const decide = vi.spyOn(client, "decideProposal");
    await act(async () => { root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />); });
    const byText = (t: string) => [...host.querySelectorAll("button")].find(b => b.textContent === t);
    const actions = [...host.querySelectorAll('[data-decision-actions] button')];
    expect(actions.map(b => [b.textContent, b.getAttribute("data-variant")])).toEqual([["Open", "quiet"], ["Deny", "secondary"], ["Approve", "primary"]]);
    await act(async () => { byText("Deny")?.click(); });
    expect(host.querySelector("#v2-deny-note")).not.toBeNull();
    expect(byText("Cancel")).toBeDefined();
    await keyOn(document.body, "Escape");
    expect(host.querySelector("#v2-deny-note")).toBeNull();
    expect(byText("Approve")).toBeDefined();
    expect(decide).not.toHaveBeenCalled();
  });

  it("arrow keys move focus between rows and Escape clears the search (#14268)", async () => {
    const client = new HubClient("http://test");
    const now = Date.now();
    stub(client, { messages: [{ ...message(1, "codex-8:trantor", [], now), text: "First?" }, { ...message(2, "glm-5:trantor", [], now - 5000), text: "Second?" }] });
    await act(async () => { root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />); });
    const rows = [...host.querySelectorAll<HTMLElement>("[data-inbox-key]")];
    expect(rows.length).toBe(2);
    rows[0]?.focus();
    await keyOn(rows[0] ?? null, "ArrowDown");
    expect(document.activeElement).toBe(rows[1]);
    await keyOn(rows[1] ?? null, "ArrowUp");
    expect(document.activeElement).toBe(rows[0]);
    const box = host.querySelector<HTMLInputElement>("#v2-inbox-search")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(box, "zzz");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelectorAll("[data-inbox-key]").length).toBe(0);
    await keyOn(box, "Escape");
    expect(box.value).toBe("");
    expect(host.querySelectorAll("[data-inbox-key]").length).toBe(2);
  });

  it("shows a skeleton while the first inbox read is pending, not a blank panel", async () => {
    vi.useFakeTimers();
    const client = new HubClient("http://test");
    stub(client, {});
    vi.mocked(client.inbox).mockReturnValue(new Promise(() => {}));
    await act(async () => { root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />); });
    expect(host.querySelector("[data-inbox-loading] [aria-busy=\"true\"]")).not.toBeNull();
    expect(host.textContent).not.toContain("Nothing waiting on you.");
    act(() => { vi.advanceTimersByTime(1000); });
    expect(host.querySelector('[data-inbox-loading] [data-loading-phase="loading"] [aria-hidden="true"]')).not.toBeNull();
  });

  it("closes a non-empty list with a quiet end-of-list line", async () => {
    const client = new HubClient("http://test");
    stub(client, { messages: [{ ...message(1, "codex-8:trantor", [], Date.now()), text: "Ship the fix?" }] });
    await act(async () => { root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />); });
    expect(host.querySelectorAll("[data-inbox-key]")).toHaveLength(1);
    expect(host.querySelector("[data-inbox-end]")?.textContent).toBe("Nothing else needs you");
  });

  it("shows a connection failure without claiming the Inbox is empty, and retries", async () => {
    const client = new HubClient("http://test");
    stub(client, {});
    const inbox = vi.mocked(client.inbox).mockRejectedValueOnce(new Error("Connection refused"));
    await act(async () => { root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Connection refused");
    expect(host.textContent).not.toContain("Nothing waiting on you.");
    await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent === "Retry")?.click(); });
    expect(inbox).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain("Nothing waiting on you.");
  });

  it.each(["peers", "proposals", "holds"] as const)("reports a failed %s request and retries instead of showing an empty Inbox", async endpoint => {
    const client = new HubClient("http://test");
    stub(client, {});
    vi.mocked(client[endpoint]).mockRejectedValueOnce(new Error(`${endpoint} offline`));
    await act(async () => root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(`${endpoint} offline`);
    expect(host.textContent).not.toContain("Nothing waiting on you.");
    expect(host.textContent).not.toContain("Reading your inbox…");
    await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent === "Retry")?.click(); });
    expect(client[endpoint]).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain("Nothing waiting on you.");
  });

  it("retries identity lookup through the same hook", async () => {
    const identity = vi.fn().mockRejectedValueOnce(new Error("Identity offline")).mockResolvedValue("owner");
    mockIPC(command => command === "identity_name" ? identity() : command === "plugin:event|listen" ? 1 : null);
    const client = new HubClient("http://test");
    stub(client, {});
    await act(async () => root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Identity offline");
    expect(client.inbox).not.toHaveBeenCalled();
    await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent === "Retry")?.click(); });
    expect(identity).toHaveBeenCalledTimes(2);
    expect(client.inbox).toHaveBeenCalledWith("owner");
    expect(host.textContent).toContain("Nothing waiting on you.");
  });

  it("retains a proposal and its denial draft across a failed refresh and Retry", async () => {
    const client = new HubClient("http://test");
    stub(client, { proposals: [{ id: 3, session: "kimi-9", project: "trantor", scope: "restart", condition: "dead", exclusions: "live", status: "pending", ts: 300 }] });
    let emit: (event: HubEvent) => void = () => {};
    vi.mocked(client.streamEvents).mockImplementation(handler => { emit = handler; return () => {}; });
    await act(async () => root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />));
    await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent === "Deny")?.click(); });
    const field = host.querySelector<HTMLTextAreaElement>("#v2-deny-note")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, "Keep it running");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    vi.mocked(client.holds).mockRejectedValueOnce(new Error("Holds offline"));
    await act(async () => emit({ type: "hold.created", ts: Date.now() }));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Showing last known data.");
    expect(host.querySelector<HTMLTextAreaElement>("#v2-deny-note")?.value).toBe("Keep it running");
    await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent === "Retry")?.click(); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>("#v2-deny-note")?.value).toBe("Keep it running");
  });

  it("publishes completed reads while sustained bus events keep newer reads pending", async () => {
    const client = new HubClient("http://test");
    stub(client, {});
    let emit: (event: HubEvent) => void = () => {};
    vi.mocked(client.streamEvents).mockImplementation(handler => { emit = handler; return () => {}; });
    const finishes: Array<(value: { messages: Message[]; cursor: number }) => void> = [];
    vi.mocked(client.inbox).mockImplementation(() => new Promise(resolve => { finishes.push(resolve); }));
    await act(async () => root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />));
    expect(host.querySelector('[data-inbox-loading] [aria-busy="true"]')).not.toBeNull();
    for (let i = 0; i < 20; i++) {
      await act(async () => emit({ type: "message", ts: Date.now() }));
      expect(finishes).toHaveLength(i + 2);
      await act(async () => finishes[i]({ messages: [message(i + 1, "busy-seat")], cursor: i + 1 }));
      expect(host.querySelector(`[data-inbox-key="message-${i + 1}"]`)).not.toBeNull();
      expect(host.textContent).not.toContain("Reading your inbox…");
      if (i > 0) expect(host.querySelector(`[data-inbox-key="message-${i}"]`)).toBeNull();
    }
    await act(async () => finishes[20]({ messages: [message(21, "busy-seat")], cursor: 21 }));
    expect(host.querySelector('[data-inbox-key="message-21"]')).not.toBeNull();
  });

  it.each(["success", "failure"])("ignores an older request's %s after the latest stream refresh", async outcome => {
    const client = new HubClient("http://test");
    stub(client, {});
    let emit: (event: HubEvent) => void = () => {};
    vi.mocked(client.streamEvents).mockImplementation(handler => { emit = handler; return () => {}; });
    let finish: (value: { messages: Message[]; cursor: number }) => void = () => {};
    let fail: (reason: Error) => void = () => {};
    vi.mocked(client.inbox).mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    await act(async () => root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />));
    expect(host.querySelector('[data-inbox-loading] [aria-busy="true"]')).not.toBeNull();
    expect(host.textContent).not.toContain("Nothing waiting on you.");
    await act(async () => emit({ type: "message", ts: Date.now() }));
    expect(host.textContent).toContain("Nothing waiting on you.");
    await act(async () => {
      if (outcome === "success") finish({ messages: [message(999, "old-seat")], cursor: 999 });
      else fail(new Error("Older request failed"));
    });
    expect(host.querySelector('[data-inbox-key="message-999"]')).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  // #14495: the conversation opens on the sender's thread, not an arbitrary one.
  it.each(["codex-8:trantor", "claude:other"])("Open the conversation focuses sender %s (#14495)", async sender => {
    const client = new HubClient("http://test");
    stub(client, { messages: [{ ...message(7002, sender, [], Date.now()), text: "Where is the ring?" }] });
    const gone: string[] = [];
    await act(async () => { root.render(<InboxScreen client={client} project="" onNavigate={s => gone.push(s)} />); });
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Open the conversation"]')?.click(); });
    expect(takeMessagesFocus()).toEqual({ session: sender, messageId: 7002 });
    expect(gone).toEqual(["messages"]);
    takeMessagesFocus();
  });

  it("shows the question but excludes idle notices and completion reports", async () => {
    const client = new HubClient("http://test");
    const now = Date.now();
    const idleMsg: Message = { ...message(8001, "kimi-9:trantor", [], now - 1_000), kind: "status", text: "Idle seat note" };
    const doneMsg: Message = { ...message(8002, "glm-5:trantor", [], now - 2_000), kind: "delivery", text: "Finished card report" };
    const waitMsg: Message = { ...message(8003, "codex-8:trantor", [], now - 3_000), kind: "ask", text: "Approve deploy?" };
    vi.spyOn(client, "inbox").mockResolvedValue({ messages: [idleMsg, doneMsg, waitMsg], cursor: 8003 });
    vi.spyOn(client, "tasks").mockResolvedValue([]);
    vi.spyOn(client, "policy").mockResolvedValue({ autonomy: { "*": 4 }, links: [] });
    vi.spyOn(client, "peers").mockResolvedValue([
      { session: "kimi-9:trantor", project: "trantor", online: true, status: "idle", lastSeen: now - 1_000 },
      { session: "glm-5:trantor", project: "trantor", online: true, status: "done", lastSeen: now - 2_000 },
      { session: "codex-8:trantor", project: "trantor", online: true, status: "blocked: asking", lastSeen: now - 3_000 },
    ]);
    vi.spyOn(client, "proposals").mockResolvedValue({ proposals: [], pendingCount: 0 });
    vi.spyOn(client, "holds").mockResolvedValue({ holds: [] });
    vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
    vi.spyOn(client, "delivered").mockResolvedValue();

    await act(async () => { root.render(<InboxScreen client={client} project="" onNavigate={vi.fn()} />); });
    const keys = [...host.querySelectorAll<HTMLElement>("[data-inbox-key]")].map(el => el.getAttribute("data-inbox-key"));
    expect(keys).toEqual(["message-8003"]);
    expect(host.querySelector('[aria-label="Quick answers"]')).toBeNull();
    expect(host.querySelector("textarea")).not.toBeNull();
  });
});

// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient, type Card, type FileHold, type Message, type Peer, type Proposal } from "../../shared/api/client";
import { markSeatSeen, resetSeenSeats } from "../../shared/attention";
import { writeSavedPrompts } from "../../features/chat/savedPrompts";
import { clearPrCache, prStatus } from "../screens/Code/prApi";
import { formatShortcut } from "./shortcuts";
import * as seatIntent from "./seatIntent";
import { buildJumpRows, filterJumpRows, formatJumpAge, type JumpSeatRow } from "./jumpPaletteModel";
import { JumpPalette } from "./JumpPalette";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const NOW = 1_800_000_000_000;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  clearPrCache();
  resetSeenSeats();
  writeSavedPrompts([]);
  mockIPC(command => {
    if (command === "machine_id") return "host-a";
    if (command === "machine_list") return JSON.stringify({ machines: [{ label: "host-b", name: "Builder Box" }] });
    if (command === "local_sessions") return [];
    if (command === "identity_name") return "owner";
    return null;
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearMocks();
  clearPrCache();
  resetSeenSeats();
  vi.restoreAllMocks();
});

const typeInto = (input: HTMLInputElement, value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});

const press = (init: KeyboardEventInit, target: EventTarget = window) => act(() => {
  target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
});

const options = () => [...document.querySelectorAll<HTMLButtonElement>('[role="listbox"] [role="option"]')];
const inputEl = () => document.querySelector<HTMLInputElement>("input[data-jump-palette-input]");

function sampleRows(): JumpSeatRow[] {
  const peers: Peer[] = [
    { session: "kimi-3:proj-a", project: "proj-a", online: true, lastSeen: NOW - 4 * 60_000, status: "idle", machine: "host-a", kind: "agent" },
    { session: "glm-7:proj-a", project: "proj-a", online: true, lastSeen: NOW - 2 * 60_000, status: "working · card 16259", machine: "host-b", kind: "agent" },
    { session: "codex-9:proj-b", project: "proj-b", online: true, lastSeen: NOW - 45_000, status: "blocked: needs approval", machine: "host-b", kind: "agent" },
    { session: "deepseek-2:proj-a", project: "proj-a", online: true, lastSeen: NOW - 90_000, status: "done", machine: "host-a", kind: "agent" },
    { session: "qwen-4:proj-c", project: "proj-c", online: true, lastSeen: NOW - 3 * 60_000, status: "working · PR #42", machine: "host-c", kind: "agent" },
    { session: "claude-5:proj-b", project: "proj-b", online: false, lastSeen: NOW - 2 * 3600_000, status: "idle", machine: "host-a", kind: "agent" },
    { session: "codex-2:proj-c", project: "proj-c", online: true, lastSeen: NOW - 10 * 60_000, status: "idle", machine: "host-c", kind: "agent" },
  ];
  const cards: Card[] = [
    { id: 16259, project: "proj-a", title: "Jump palette (Cmd-J)", status: "doing", assignee: "glm-7:proj-a", updated: NOW - 2 * 60_000 },
    { id: 16258, project: "proj-a", title: "Unified attention ordering", status: "testing", assignee: "deepseek-2:proj-a", updated: NOW - 90_000 },
    { id: 16261, project: "proj-b", title: "Fix auth flow", status: "blocked", assignee: "codex-9:proj-b", updated: NOW - 30_000 },
    { id: 16262, project: "proj-c", title: "Release prep PR #42", status: "doing", assignee: "qwen-4:proj-c", updated: NOW - 3 * 60_000 },
  ];
  const holds: FileHold[] = [
    { id: 1, project: "proj-b", file: "src/auth.ts", session: "codex-9:proj-b", other: "glm-7:proj-b", status: "pending", ts: NOW - 20_000 },
  ];
  const proposals: Proposal[] = [];
  const messages: Message[] = [];
  return buildJumpRows({
    peers,
    cards,
    holds,
    proposals,
    messages,
    orchestratorStates: { "proj-a": "blocked" },
    orchestratorLastSeen: { "proj-a": NOW - 10_000 },
    ownMachine: "host-a",
    machineName: label => (label === "host-b" ? "Builder Box" : label),
    prNumbers: { "glm-7:proj-a": 77 },
    now: NOW,
  });
}

describe("jumpPaletteModel", () => {
  it("orders seats using the shared attention helper (needs-you > done > working > idle, most recent first)", () => {
    const rows = sampleRows();
    expect(rows.map(r => `${r.project}/${r.label}:${r.attention.rank}`)).toEqual([
      "proj-a/orchestrator:needs-you",
      "proj-b/codex-9:needs-you",
      "proj-a/deepseek-2:done",
      "proj-a/glm-7:working",
      "proj-c/qwen-4:working",
      "proj-a/kimi-3:idle",
      "proj-c/codex-2:idle",
      "proj-b/claude-5:idle",
    ]);
  });

  it("filters by seat name, project, machine (raw and display), card number (#id or id), and PR number", () => {
    const rows = sampleRows();

    expect(filterJumpRows(rows, "codex").map(r => r.label)).toEqual(["codex-9", "codex-2"]);
    expect(filterJumpRows(rows, "proj-b").map(r => r.label)).toEqual(["codex-9", "claude-5"]);
    expect(filterJumpRows(rows, "host-b").map(r => r.label)).toEqual(["codex-9", "glm-7"]);
    expect(filterJumpRows(rows, "builder box").map(r => r.label)).toEqual(["codex-9", "glm-7"]);
    expect(filterJumpRows(rows, "#16259").map(r => r.label)).toEqual(["glm-7"]);
    expect(filterJumpRows(rows, "16259").map(r => r.label)).toEqual(["glm-7"]);
    expect(filterJumpRows(rows, "PR #42").map(r => r.label)).toEqual(["qwen-4"]);
    expect(filterJumpRows(rows, "pr 42").map(r => r.label)).toEqual(["qwen-4"]);
    expect(filterJumpRows(rows, "#42").map(r => r.label)).toEqual(["qwen-4"]);
    expect(filterJumpRows(rows, "pr 77").map(r => r.label)).toEqual(["glm-7"]);
    expect(filterJumpRows(rows, "orchestrator").map(r => r.project)).toEqual(["proj-a"]);
    expect(filterJumpRows(rows, "codex proj-c").map(r => r.label)).toEqual(["codex-2"]);
    expect(filterJumpRows(rows, "no-such-seat")).toEqual([]);
  });

  it("picks up PR numbers cached by prStatus", async () => {
    mockIPC(command => {
      if (command === "gh_pr_status") {
        return JSON.stringify({
          branch: "seat/glm-7",
          repo: "owner/repo",
          pr: { number: 314, title: "Jump palette", state: "OPEN", isDraft: false, url: "https://github.com/owner/repo/pull/314" },
          checks: [],
          hasRemote: true,
          ghMissing: false,
          ghError: null,
        });
      }
      return null;
    });
    await prStatus("proj-a", "glm-7");
    const rows = buildJumpRows({
      peers: [{ session: "glm-7:proj-a", project: "proj-a", online: true, lastSeen: NOW - 5_000, status: "working", kind: "agent" }],
      now: NOW,
    });
    expect(rows[0]?.prNumbers).toEqual([314]);
    expect(filterJumpRows(rows, "314")).toHaveLength(1);
    expect(filterJumpRows(rows, `PR #${rows[0].prNumbers[0]}`)).toHaveLength(1);
  });

  it("formats relative age honestly", () => {
    expect(formatJumpAge(0, NOW)).toBe("");
    expect(formatJumpAge(NOW - 2_000, NOW)).toBe("just now");
    expect(formatJumpAge(NOW - 35_000, NOW)).toBe("35s ago");
    expect(formatJumpAge(NOW - 7 * 60_000, NOW)).toBe("7m ago");
    expect(formatJumpAge(NOW - 3 * 3600_000, NOW)).toBe("3h ago");
    expect(formatJumpAge(NOW - 72 * 3600_000, NOW)).toBe("3d ago");
  });

  it("lists a seat with an Inbox question first with its waiting reason, and leaves rows without one alone (#16267)", () => {
    const peers: Peer[] = [
      { session: "kimi-3:proj-a", project: "proj-a", online: true, lastSeen: NOW - 4 * 60_000, status: "idle", machine: "host-a", kind: "agent" },
      { session: "glm-7:proj-a", project: "proj-a", online: true, lastSeen: NOW - 2 * 60_000, status: "working · card 16259", machine: "host-b", kind: "agent" },
      { session: "trantor-duty:proj-b", project: "proj-b", online: true, lastSeen: NOW - 60_000, status: "idle", machine: "host-c", kind: "agent" },
    ];
    const question: Message = {
      id: 162661, ts: NOW - 13 * 3600_000, from: "trantor-duty:proj-b", to: "owner", kind: "ask", project: "proj-b",
      text: "Please choose the next step\nIt has waited since the last drill.",
    };
    const rows = buildJumpRows({ peers, messages: [question], now: NOW });
    expect(rows.map(r => `${r.label}:${r.attention.rank}`)).toEqual(["trantor-duty:needs-you", "glm-7:working", "kimi-3:idle"]);
    expect(rows[0]).toMatchObject({ reason: "question waiting 13h", detail: "Please choose the next step" });
    expect(rows.slice(1).every(r => r.reason === undefined)).toBe(true);

    // The card a question is about stays on the row next to the reason.
    const cards: Card[] = [{ id: 16267, project: "proj-b", title: "Rank questions first", status: "blocked", assignee: "trantor-duty:proj-b", updated: NOW - 13 * 3600_000 }];
    expect(buildJumpRows({ peers, messages: [question], cards, now: NOW })[0]).toMatchObject({ cardNumber: 16267, reason: "question waiting 13h" });

    // No open Inbox item: same seats, same order, no reason.
    const plain = buildJumpRows({ peers, now: NOW });
    expect(plain.map(r => r.label)).toEqual(["glm-7", "trantor-duty", "kimi-3"]);
    expect(plain.every(r => r.reason === undefined && r.doing !== "")).toBe(true);
  });

  it("carries the Inbox reason for held edits and proposals too", () => {
    const rows = sampleRows();
    const codex = rows.find(r => r.label === "codex-9");
    expect(codex).toMatchObject({ reason: "needs you: approve edit auth.ts", detail: "src/auth.ts" });

    const proposal: Proposal = { id: 7, project: "proj-c", session: "qwen-4:proj-c", scope: "push", condition: "green", exclusions: "force", status: "pending", ts: NOW - 90_000 };
    const proposed = buildJumpRows({ peers: [], proposals: [proposal], now: NOW });
    expect(proposed[0]).toMatchObject({ session: "qwen-4:proj-c", reason: "needs you: approve push", attention: { rank: "needs-you", reason: "pending-proposal" } });
  });
});

describe("JumpPalette component", () => {
  const mountPalette = async (props: Parameters<typeof JumpPalette>[0]) => {
    await act(async () => {
      root.render(<JumpPalette {...props} />);
    });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  };

  it("renders attention dot, seat, project, machine, doing, age, and Cmd-1..6 badges on the first 6 rows only", async () => {
    const rows = sampleRows();
    await mountPalette({ rows, onClose: vi.fn(), now: NOW });

    const rendered = options();
    expect(rendered).toHaveLength(8);
    expect(rendered.map(el => el.getAttribute("data-jump-row"))).toEqual(rows.map(r => r.session));

    // Row 2 is codex-9 (needs-you) in proj-b on Builder Box with card #16261.
    const codexRow = rendered[1];
    expect(codexRow.querySelector('[data-attention-dot="needs-you"]')).not.toBeNull();
    expect(codexRow.textContent).toContain("codex-9");
    expect(codexRow.textContent).toContain("proj-b");
    expect(codexRow.textContent).toContain("Builder Box");
    expect(codexRow.textContent).toContain("#16261");
    expect(codexRow.textContent).toContain("Fix auth flow");
    expect(codexRow.querySelector("[data-jump-age]")?.textContent).toBe("20s ago");

    // First 6 rows show Cmd-1..Cmd-6 badges; rows 7 and 8 do not.
    for (let i = 0; i < 6; i++) {
      expect(rendered[i].querySelector(`[data-jump-shortcut="${i + 1}"]`)?.textContent).toBe(formatShortcut(`Mod+${i + 1}`));
    }
    expect(rendered[6].querySelector("[data-jump-shortcut]")).toBeNull();
    expect(rendered[7].querySelector("[data-jump-shortcut]")).toBeNull();
  });

  it("filters live as the user types and shows a single 'No seat matches' row with no fake actions when empty", async () => {
    const rows = sampleRows();
    const openSpy = vi.spyOn(seatIntent, "openWorkspaceSeat");
    const onClose = vi.fn();
    await mountPalette({ rows, onClose, now: NOW });

    typeInto(inputEl()!, "#16259");
    expect(options().map(el => el.getAttribute("data-jump-row"))).toEqual(["glm-7:proj-a"]);

    typeInto(inputEl()!, "does-not-exist");
    expect(options()).toHaveLength(0);
    const empty = document.querySelector("[data-jump-empty]");
    expect(empty?.textContent).toBe("No seat matches");
    // No fake action buttons inside the listbox.
    expect(document.querySelectorAll('[role="listbox"] button')).toHaveLength(0);

    // Enter and Cmd-1 do nothing on empty list.
    press({ key: "Enter" }, inputEl()!);
    press({ key: "1", metaKey: true }, inputEl()!);
    expect(openSpy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("moves selection with Arrow keys and jumps with Enter via openWorkspaceSeat", async () => {
    const rows = sampleRows();
    const openSpy = vi.spyOn(seatIntent, "openWorkspaceSeat");
    const onJump = vi.fn();
    const onClose = vi.fn();
    await mountPalette({ rows, onJump, onClose, now: NOW });

    expect(options()[0].getAttribute("aria-selected")).toBe("true");
    press({ key: "ArrowDown" }, inputEl()!);
    press({ key: "ArrowDown" }, inputEl()!);
    expect(options()[2].getAttribute("aria-selected")).toBe("true");
    press({ key: "ArrowUp" }, inputEl()!);
    expect(options()[1].getAttribute("aria-selected")).toBe("true");

    press({ key: "Enter" }, inputEl()!);
    expect(openSpy).toHaveBeenCalledWith("proj-b", "codex-9:proj-b");
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ project: "proj-b", seatKey: "codex-9:proj-b" }));
    expect(onClose).toHaveBeenCalledOnce();
    seatIntent.takeWorkspaceSeat("proj-b");
  });

  it("jumps directly to seats 1..6 on Cmd-1..6 and Ctrl-1..6 while open", async () => {
    const rows = sampleRows();
    const openSpy = vi.spyOn(seatIntent, "openWorkspaceSeat");
    const onJump = vi.fn();
    const onClose = vi.fn();

    // Cmd-2 jumps to the second seat (codex-9 in proj-b).
    await mountPalette({ rows, onJump, onClose, now: NOW });
    press({ key: "2", metaKey: true }, inputEl()!);
    expect(openSpy).toHaveBeenCalledWith("proj-b", "codex-9:proj-b");
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ project: "proj-b", seatKey: "codex-9:proj-b" }));
    expect(onClose).toHaveBeenCalledOnce();
    seatIntent.takeWorkspaceSeat("proj-b");

    // Ctrl-1 jumps to the first seat (orchestrator in proj-a).
    openSpy.mockClear();
    onJump.mockClear();
    onClose.mockClear();
    await mountPalette({ rows, onJump, onClose, now: NOW });
    press({ key: "1", ctrlKey: true }, inputEl()!);
    expect(openSpy).toHaveBeenCalledWith("proj-a", "__orchestrator__");
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ project: "proj-a", seatKey: "__orchestrator__", isOrchestrator: true }));
    expect(onClose).toHaveBeenCalledOnce();
    seatIntent.takeWorkspaceSeat("proj-a");

    // Cmd-6 jumps to the 6th seat (kimi-3 in proj-a).
    openSpy.mockClear();
    onClose.mockClear();
    await mountPalette({ rows, onClose, now: NOW });
    press({ key: "6", metaKey: true }, inputEl()!);
    expect(openSpy).toHaveBeenCalledWith("proj-a", "kimi-3:proj-a");
    expect(onClose).toHaveBeenCalledOnce();
    seatIntent.takeWorkspaceSeat("proj-a");

    // Cmd-7 does not jump.
    openSpy.mockClear();
    onClose.mockClear();
    await mountPalette({ rows, onClose, now: NOW });
    press({ key: "7", metaKey: true }, inputEl()!);
    expect(openSpy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes on Escape without jumping", async () => {
    const rows = sampleRows();
    const openSpy = vi.spyOn(seatIntent, "openWorkspaceSeat");
    const onClose = vi.fn();
    await mountPalette({ rows, onClose, now: NOW });
    press({ key: "Escape" }, inputEl()!);
    expect(onClose).toHaveBeenCalledOnce();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("finds and runs a saved prompt from Cmd-J", async () => {
    const prompt = { id: "review", name: "Review diff", text: "Review the current diff." };
    writeSavedPrompts([prompt]);
    const onRunPrompt = vi.fn();
    const onClose = vi.fn();
    await mountPalette({ rows: [], activeProject: "proj-a", onRunPrompt, onClose, now: NOW });
    typeInto(inputEl()!, "review");
    expect(options()).toHaveLength(1);
    expect(options()[0].getAttribute("data-saved-prompt")).toBe("review");
    press({ key: "Enter" }, inputEl()!);
    expect(onRunPrompt).toHaveBeenCalledWith(prompt);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("loads live fleet data from HubClient and ranks via the shared attention helper", async () => {
    const peers: Peer[] = [
      { session: "kimi-1:proj-a", project: "proj-a", online: true, lastSeen: NOW - 10_000, status: "idle", machine: "host-a", kind: "agent" },
      { session: "glm-7:proj-a", project: "proj-a", online: true, lastSeen: NOW - 5_000, status: "done", machine: "host-b", kind: "agent" },
      { session: "codex-9:proj-b", project: "proj-b", online: true, lastSeen: NOW - 15_000, status: "working · card 16259", machine: "host-b", kind: "agent" },
    ];
    const cards: Card[] = [
      { id: 16259, project: "proj-b", title: "Jump palette", status: "doing", assignee: "codex-9:proj-b", updated: NOW - 15_000 },
    ];
    const holds: FileHold[] = [
      { id: 1, project: "proj-b", file: "src/app.ts", session: "codex-9:proj-b", other: "glm-7:proj-b", status: "pending", ts: NOW - 3_000 },
    ];
    const client = new HubClient("http://127.0.0.1:4477", async ({ path }) => {
      if (path.startsWith("/peers")) return { status: 200, body: JSON.stringify({ peers }) };
      if (path.startsWith("/holds")) return { status: 200, body: JSON.stringify({ holds }) };
      if (path.startsWith("/proposals")) return { status: 200, body: JSON.stringify({ proposals: [], pendingCount: 0 }) };
      if (path.startsWith("/tasks")) return { status: 200, body: JSON.stringify({ tasks: cards }) };
      if (path.startsWith("/inbox")) return { status: 200, body: JSON.stringify({ messages: [], cursor: 0 }) };
      return { status: 200, body: "{}" };
    });

    await mountPalette({ client, orchestratorStates: { "proj-a": "idle" }, onClose: vi.fn(), now: NOW });

    expect(options().map(el => el.getAttribute("data-jump-row"))).toEqual([
      "codex-9:proj-b",
      "glm-7:proj-a",
      "kimi-1:proj-a",
      "__orchestrator__:proj-a",
    ]);

    // Marking the done seat seen demotes it from done to idle immediately.
    await act(async () => { markSeatSeen("glm-7:proj-a", NOW); });
    expect(options()[1]?.getAttribute("data-attention-rank")).toBe("idle");
  });

  it("shows a seat with an Inbox question first, needs-you, with the reason on the row (#16267)", async () => {
    const peers: Peer[] = [
      { session: "kimi-1:proj-a", project: "proj-a", online: true, lastSeen: NOW - 10_000, status: "idle", machine: "host-a", kind: "agent" },
      { session: "codex-9:proj-b", project: "proj-b", online: true, lastSeen: NOW - 15_000, status: "working · card 16259", machine: "host-b", kind: "agent" },
      { session: "trantor-duty:proj-c", project: "proj-c", online: true, lastSeen: NOW - 5_000, status: "idle", machine: "host-c", kind: "agent" },
    ];
    const cards: Card[] = [
      { id: 16267, project: "proj-c", title: "Rank questions first", status: "blocked", assignee: "trantor-duty:proj-c", updated: NOW - 13 * 3600_000 },
    ];
    const client = new HubClient("http://127.0.0.1:4477", async ({ path }) => {
      if (path.startsWith("/peers")) return { status: 200, body: JSON.stringify({ peers }) };
      if (path.startsWith("/holds")) return { status: 200, body: JSON.stringify({ holds: [] }) };
      if (path.startsWith("/proposals")) return { status: 200, body: JSON.stringify({ proposals: [], pendingCount: 0 }) };
      if (path.startsWith("/tasks")) return { status: 200, body: JSON.stringify({ tasks: cards }) };
      if (path.startsWith("/inbox")) {
        return { status: 200, body: JSON.stringify({ messages: [
          { id: 162661, from: "trantor-duty:proj-c", to: "owner", kind: "ask", project: "proj-c", text: "Please choose the next step", ts: NOW - 13 * 3600_000 },
        ], cursor: 0 }) };
      }
      return { status: 200, body: "{}" };
    });

    await mountPalette({ client, onClose: vi.fn(), now: NOW });

    const rendered = options();
    expect(rendered.map(el => el.getAttribute("data-jump-row"))).toEqual(["trantor-duty:proj-c", "codex-9:proj-b", "kimi-1:proj-a"]);
    const duty = rendered[0];
    expect(duty?.getAttribute("data-attention-rank")).toBe("needs-you");
    expect(duty?.querySelector('[data-attention-dot="needs-you"]')).not.toBeNull();
    expect(duty?.querySelector("[data-jump-reason]")?.textContent).toBe("question waiting 13h");
    expect(duty?.textContent).toContain("#16267");
    expect(duty?.querySelector("[data-jump-reason]")?.parentElement?.getAttribute("title")).toBe("question waiting 13h — Please choose the next step");
    expect(rendered[1]?.querySelector("[data-jump-reason]")).toBeNull();
  });
});

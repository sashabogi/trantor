// @vitest-environment happy-dom
// #13989: the Board screen against a fake hub client: lanes, filters, the Done gate, the drawer.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HubClient, type Card, type Peer } from "../../../shared/api/client";
import { openBoardCard, takeBoardCard } from "../../shell/boardIntent";
import { BoardScreen } from "./index";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DAY = 864e5;
type Row = Card & { drill?: string };
const row = (id: number, status: string, extra: Partial<Row> = {}): Row =>
  ({ id, project: "p", title: `card number ${id}`, status, updated: Date.now() - 60_000, ...extra });

const CARDS: Row[] = [
  row(1, "todo"),
  row(2, "doing", { assignee: "codex-8" }),
  row(3, "testing", { assignee: "glm-5", drill: "open the app" }),
  row(4, "testing", { assignee: "codex-8" }),
  row(5, "testing", { assignee: "glm-5", updated: Date.now() - 10 * DAY }),
  row(6, "done"),
  row(7, "failed"),
];
const PEERS: Peer[] = [{ session: "codex-8", project: "p", lastSeen: Date.now() }, { session: "glm-5", project: "p", lastSeen: Date.now() - 120_000 }];

type Reply = { tasks: Row[] } | { peers: Peer[] } | { task: Row } | { task: Row | Partial<Row> | undefined; events: []; messages: [] } | { ok: boolean; task?: Row } | Record<string, never>;
type Call ={ method: string; path: string; body: unknown };
/** A REAL HubClient over a fake transport: only the event stream is stubbed (it needs Tauri). */
class TestHub extends HubClient {
  streamEvents() { return () => {}; }
}

function fakeClient(over: { first?: Partial<Row>; full?: Partial<Row>; createError?: string; tasksError?: string; empty?: boolean } = {}) {
  const calls: Call[] = [];
  const tasks = over.empty ? [] : CARDS.map(task => task.id === 1 ? { ...task, ...over.first } : task);
  const transport = async ({ method, path, body }: { method: string; path: string; body: string | null }) => {
    calls.push({ method, path, body: body ? JSON.parse(body) : null });
    const ok = (v: Reply) => ({ status: 200, body: JSON.stringify(v) });
    if (path.startsWith("/tasks")) {
      if (over.tasksError) return { status: 500, body: JSON.stringify({ error: over.tasksError }) };
      return ok({ tasks });
    }
    if (path === "/task") {
      if (over.createError) return { status: 400, body: JSON.stringify({ error: over.createError }) };
      const input = JSON.parse(body ?? "{}");
      const task: Row = { ...input, id: 100, project: "p", title: String(input.title), status: "todo" };
      tasks.push(task);
      return ok({ task });
    }
    if (path.startsWith("/peers")) return ok({ peers: PEERS });
    if (path.startsWith("/card?id=")) {
      const id = Number(path.split("=")[1]);
      return ok({ task: { ...CARDS.find(c => c.id === id), checklist: [{ text: "first item", done: false }], ...over.full }, events: [], messages: [] });
    }
    if (path === "/task/checklist-toggle") return ok({ ok: true, task: CARDS[0] });
    return ok({});
  };
  const client = new TestHub("http://hub.test", transport);
  const posted = (path: string) => calls.filter(c => c.method === "POST" && c.path === path).map(c => c.body);
  return { client, posted, calls };
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
async function mount(client: HubClient) {
  await act(async () => { root.render(<BoardScreen client={client} project="p" onNavigate={() => {}} />); });
  await flush();
}
const q = (sel: string) => host.querySelector<HTMLElement>(sel);
const buttonByText = (t: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.trim().startsWith(t));
const click = (el: Element | undefined | null) => act(async () => { el?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const type = (el: HTMLInputElement | HTMLTextAreaElement, v: string) => act(async () => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, v);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});

describe("BoardScreen lanes", () => {
  it("replaces Start with owner approval for a waiting Capture card", async () => {
    const capture = { needsApproval: true, source: "capture", recorded_by: { name: "Sam" }, machine: "relay-mac" };
    const { client, posted } = fakeClient({ first: capture, full: capture });
    await mount(client);
    expect(q('[data-card="1"]')?.textContent).toContain("Sam recorded this ticket via relay-mac");
    await openCard(1);
    const drawer = q('aside[aria-label="Card #1"]');
    expect(drawer?.textContent).toContain("Sam recorded this ticket via relay-mac");
    const buttons = [...(drawer?.querySelectorAll("button") ?? [])];
    expect(buttons.some(button => button.textContent === "Start")).toBe(false);
    await click(buttons.find(button => button.textContent === "Approve"));
    expect(posted("/capture/approve")).toEqual([{ id: 1 }]);
    expect(posted("/task/update")).toEqual([]);
  });

  it("renders the four lanes, splits testing in three groups and collapses failed to a strip", async () => {
    await mount(fakeClient().client);
    for (const l of ["To do", "Doing", "Testing", "Done"]) expect(q(`section[aria-label="${l}"]`)).not.toBeNull();
    const testing = q('section[aria-label="Testing"]')!;
    expect(testing.textContent).toContain("NEEDS YOUR DRILL");
    expect(testing.textContent).toContain("GATE RUNNING");
    expect(testing.textContent).toContain("OLDER THAN 7 DAYS");
    expect(testing.querySelector('[data-card="3"]')).not.toBeNull();
    expect(testing.querySelector('[data-card="4"]')).not.toBeNull();
    expect(testing.querySelector('[data-card="5"]')).toBeNull();
    expect(q('button[aria-label="Failed, 1"]')).not.toBeNull();
    expect(q('section[aria-label="Blocked"]')).toBeNull();
    await click([...host.querySelectorAll("button")].find(b => b.textContent?.includes("OLDER THAN")));
    expect(q('[data-card="5"]')).not.toBeNull();
  });

  it("puts the one next-step button on the card face", async () => {
    await mount(fakeClient().client);
    expect(q('[data-card="1"]')?.textContent).toContain("Open");
    expect(q('[data-card="2"]')?.textContent).toContain("Watch");
    expect(q('[data-card="3"]')?.textContent).toContain("Run drill");
    expect(q('[data-card="3"]')?.textContent).toContain("drill");
  });

  it("keeps status, identity, age and action together on a density-aware card", async () => {
    await mount(fakeClient().client);
    const card = q('[data-card="2"]')!;
    const meta = card.querySelector<HTMLElement>("[data-card-meta]")!;
    expect(card.className).toContain("v2-density-card");
    expect(meta).not.toBeNull();
    expect(meta.textContent).toContain("doing");
    expect(meta.textContent).toContain("Watch");
    expect(meta.querySelector('[role="img"][aria-label*="codex-8"]')).not.toBeNull();
    expect(card.querySelector('[aria-label="Open card #2"]')?.className).toContain("leading-[var(--v2-density-leading)]");
  });

  it("keeps one primary New card, secondary lane actions and shaped lane statuses", async () => {
    await mount(fakeClient().client);
    expect(host.querySelectorAll('button[data-variant="primary"]')).toHaveLength(1);
    expect(buttonByText("New card")?.getAttribute("data-variant")).toBe("primary");
    expect(q('[data-card="3"] button[data-variant="secondary"]')?.textContent).toBe("Run drill");
    expect(q('section[aria-label="Doing"] [data-status-glyph="working"]')).not.toBeNull();
    expect(q('button[aria-label="Failed, 1"] [data-status-glyph="failed"]')).not.toBeNull();
  });

  it("keeps the selected card's leading bar and core action visible", async () => {
    await mount(fakeClient().client);
    await openCard(3);
    expect(q('[data-card="3"][data-selected] [data-selection-bar]')).not.toBeNull();
    expect(q('[data-card="3"] button[data-variant="secondary"]')?.textContent).toBe("Run drill");
    await click(buttonByText("List"));
    expect(q('tr[data-row="3"] [data-selection-bar]')).not.toBeNull();
  });

  it("offers New card on an empty board without adding a second primary", async () => {
    await mount(fakeClient({ empty: true }).client);
    expect(host.textContent).toContain("No cards on this board yet");
    expect(host.querySelectorAll('button[data-variant="primary"]')).toHaveLength(1);
    expect(buttonByText("New card")).not.toBeUndefined();
  });

  it("shows an inline board failure with a working Retry", async () => {
    const { client, calls } = fakeClient({ tasksError: "hub offline" });
    await mount(client);
    expect(q('[role="alert"]')?.textContent).toContain("Board unavailable");
    expect(q('[role="alert"]')?.textContent).toContain("hub offline");
    await click(buttonByText("Retry"));
    await flush();
    expect(calls.filter(call => call.path.startsWith("/tasks"))).toHaveLength(2);
  });

  it("opens New card, posts its required fields, and puts the created card in todo", async () => {
    const { client, posted } = fakeClient();
    await mount(client);
    expect(buttonByText("Has a PR")).toBeUndefined();
    await click(buttonByText("New card"));
    const dialog = q('[role="dialog"][aria-label="New card"]')!;
    expect(dialog).not.toBeNull();
    await type(dialog.querySelector<HTMLInputElement>("input")!, "Ship the board");
    await type(dialog.querySelector<HTMLTextAreaElement>("textarea")!, "Open the board and see the new card");
    await click([...dialog.querySelectorAll("button")].find(b => b.textContent === "Create card"));
    await flush();
    expect(posted("/task")).toEqual([{ project: "p", title: "Ship the board", drill: "Open the board and see the new card", assignee: "", difficulty: "medium" }]);
    expect(q('section[aria-label="To do"] [data-card="100"]')?.textContent).toContain("Ship the board");
    expect(q('[role="dialog"][aria-label="New card"]')).toBeNull();
  });

  it("keeps the sheet open with the hub's refusal text", async () => {
    const { client } = fakeClient({ createError: "title and drill required" });
    await mount(client);
    await click(buttonByText("New card"));
    await type(host.querySelector<HTMLInputElement>('[role="dialog"] input')!, "Bad card");
    await type(host.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!, "Run it");
    await click(buttonByText("Create card"));
    await flush();
    expect(q('[role="dialog"] [role="alert"]')?.textContent).toContain("title and drill required");
    expect(q('[role="dialog"][aria-label="New card"]')).not.toBeNull();
  });

  it("groups By seat with workedBy first and Unassigned last", async () => {
    CARDS[1].workedBy = "kimi-9:p";
    try {
      await mount(fakeClient().client);
      await click(buttonByText("By seat"));
      const sections = [...host.querySelectorAll("section[aria-label$='cards']")];
      expect(sections.map(s => s.getAttribute("aria-label"))).toEqual(["codex-8 cards", "glm-5 cards", "kimi-9 cards", "Unassigned cards"]);
      expect(q('section[aria-label="kimi-9 cards"] [data-card="2"]')).not.toBeNull();
    } finally { delete CARDS[1].workedBy; }
  });
});

describe("BoardScreen filters", () => {
  it("filters by #id text search", async () => {
    await mount(fakeClient().client);
    await type(host.querySelector<HTMLInputElement>("#v2-board-search")!, "#4");
    expect(q('[data-card="4"]')).not.toBeNull();
    expect(q('[data-card="2"]')).toBeNull();
  });

  it("Needs you keeps the idle testing card and drops the busy one", async () => {
    await mount(fakeClient().client);
    const filter = buttonByText("Needs you");
    await click(filter);
    expect(filter?.getAttribute("aria-pressed")).toBe("true");
    expect(filter?.getAttribute("data-selected")).toBe("true");
    expect(q('[data-card="3"]')).not.toBeNull();
    expect(q('[data-card="4"]')).toBeNull();
    expect(q('[data-card="2"]')).toBeNull();
  });

  it("names each seat filter so identical provider marks remain distinguishable", async () => {
    await mount(fakeClient().client);
    expect(q('button[aria-label="Filter by codex-8"]')?.textContent?.trim()).toBe("codex-8");
    await click(q('button[aria-label="Filter by codex-8"]'));
    expect(q('[data-card="2"]')).not.toBeNull();
    expect(q('[data-card="3"]')).toBeNull();
  });

  it("shows 8 seat avatars and a +N that expands the rest (#13984 drill)", async () => {
    const many = Array.from({ length: 11 }, (_, i) => row(100 + i, "todo", { assignee: `seat-${i + 1}` }));
    CARDS.push(...many);
    try {
      await mount(fakeClient().client);
      const avatars = () => host.querySelectorAll('[aria-label="Filter by seat"] button[aria-pressed]').length;
      const plus = [...host.querySelectorAll("button")].find(b => /^\+\d+$/.test(b.textContent ?? ""));
      expect(avatars()).toBe(8);
      expect(plus?.textContent).toBe("+5");
      expect(q('button[aria-label="Filter by codex-8"]')?.getAttribute("title")).toBe("codex-8, 2 open cards");
      await click(plus ?? null);
      expect(avatars()).toBe(13);
    } finally { CARDS.length -= many.length; }
  });

  it("List works as a table and Dependencies draws both directions between open cards", async () => {
    const linked = [row(20, "todo", { title: "foundation" }), row(21, "doing", { title: "follow-up", deps: [20] }), row(22, "done", { title: "old", deps: [20] })];
    CARDS.push(...linked);
    try {
      await mount(fakeClient().client);
      await click(buttonByText("List"));
      expect(host.querySelectorAll("tr[data-row]").length).toBe(CARDS.length);
      await click(buttonByText("Dependencies"));
      expect(q('section[aria-label="Dependencies for card 20"]')?.textContent).toContain("Unblocks");
      expect(q('section[aria-label="Dependencies for card 20"]')?.textContent).toContain("follow-up");
      expect(q('section[aria-label="Dependencies for card 21"]')?.textContent).toContain("foundation");
      expect(q('section[aria-label="Dependencies for card 22"]')).toBeNull();
      expect(host.textContent).not.toMatch(/not wired/i);
    } finally { CARDS.length -= linked.length; }
  });
});

describe("BoardScreen drawer", () => {
  it("opens the drawer for a card with its tabs", async () => {
    const { client } = fakeClient();
    await mount(client);
    await click(q('[data-card="3"] button[aria-label="Open card #3"]'));
    await flush();
    const drawer = q('aside[aria-label="Card #3"]');
    expect(drawer).not.toBeNull();
    for (const t of ["Overview", "Code", "Story", "Timeline"]) expect([...drawer!.querySelectorAll('[role="tab"]')].some(b => b.textContent?.startsWith(t))).toBe(true);
    expect(drawer!.textContent).toContain("open the app");
  });

  it("refuses Done with its reason when the card has no drill line", async () => {
    const { client, posted } = fakeClient({ full: { drill: undefined } });
    await mount(client);
    await click(q('[data-card="4"] button[aria-label="Open card #4"]'));
    await flush();
    const done = [...q('aside[aria-label="Card #4"]')!.querySelectorAll("button")].find(b => b.textContent === "Done");
    expect(done?.disabled).toBe(true);
    expect(done?.title).toMatch(/drill line/);
    await click(done);
    expect(posted("/task/update")).toEqual([]);
  });

  it("moves to done when a drill line exists, and toggles acceptance items", async () => {
    const { client, posted } = fakeClient();
    await mount(client);
    await click(q('[data-card="3"] button[aria-label="Open card #3"]'));
    await flush();
    const drawer = q('aside[aria-label="Card #3"]')!;
    await click(drawer.querySelector('input[type="checkbox"]'));
    expect(posted("/task/checklist-toggle")).toEqual([{ id: 3, index: 0, done: true }]);
    await click([...drawer.querySelectorAll("button")].find(b => b.textContent === "Done"));
    expect(posted("/task/update")).toEqual([{ id: 3, status: "done" }]);
  });

  it("closes from the labelled close button", async () => {
    await mount(fakeClient().client);
    await click(q('[data-card="1"] button[aria-label="Open card #1"]'));
    await flush();
    await click(q('button[aria-label="Close card"]'));
    expect(q('aside[aria-label="Card #1"]')).toBeNull();
  });
});

// #14495: a palette card result opens the board with that card's drawer, not a board to re-search.
describe("BoardScreen palette focus (#14495)", () => {
  afterEach(() => { takeBoardCard("p"); takeBoardCard("other"); });

  it("a card asked for before the mount opens with its drawer", async () => {
    openBoardCard("p", 3);
    await mount(fakeClient().client);
    await flush();
    const drawer = q('aside[aria-label="Card #3"]');
    expect(drawer).not.toBeNull();
    expect(drawer?.textContent).toContain("open the app");
  });

  it("a card asked for while the board is already showing opens without a remount", async () => {
    const { client } = fakeClient();
    await mount(client);
    expect(q('aside[aria-label="Card #3"]')).toBeNull();
    await act(async () => { openBoardCard("p", 3); });
    await flush();
    expect(q('aside[aria-label="Card #3"]')).not.toBeNull();
  });

  it("a card asked for in another project opens nothing here", async () => {
    openBoardCard("other", 1);
    await mount(fakeClient().client);
    await flush();
    expect(host.querySelector("aside")).toBeNull();
  });
});

const key = (el: Element | null | undefined, k: string) => act(async () => { (el ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
const openCard = async (id: number) => { await click(q(`[data-card="${id}"] button[aria-label="Open card #${id}"]`)); await flush(); };

describe("BoardScreen keyboard and confirms (#14268)", () => {
  it("Escape closes the drawer", async () => {
    await mount(fakeClient().client);
    await openCard(1);
    expect(q('aside[aria-label="Card #1"]')).not.toBeNull();
    await key(document.body, "Escape");
    expect(q('aside[aria-label="Card #1"]')).toBeNull();
  });

  it("Escape closes the New card sheet and leaves the open drawer alone", async () => {
    await mount(fakeClient().client);
    await openCard(1);
    await click(buttonByText("New card"));
    await key(document.body, "Escape");
    expect(q('[role="dialog"][aria-label="New card"]')).toBeNull();
    expect(q('aside[aria-label="Card #1"]')).not.toBeNull();
  });

  it("Failed asks inline first; Escape cancels it without a move, Yes moves", async () => {
    const { client, posted } = fakeClient();
    await mount(client);
    await openCard(3);
    const drawer = () => q('aside[aria-label="Card #3"]')!;
    await click([...drawer().querySelectorAll("button")].find(b => b.textContent === "Failed"));
    expect(drawer().textContent).toContain("Mark this card failed?");
    expect(posted("/task/update")).toEqual([]);
    await key(document.body, "Escape");
    expect(drawer().textContent).not.toContain("Mark this card failed?");
    expect(q('aside[aria-label="Card #3"]')).not.toBeNull();
    await click([...drawer().querySelectorAll("button")].find(b => b.textContent === "Failed"));
    await click([...drawer().querySelectorAll("button")].find(b => b.textContent === "Yes, failed"));
    expect(posted("/task/update")).toEqual([{ id: 3, status: "failed" }]);
  });

  it("Keep it cancels the destructive failure confirmation", async () => {
    const { client, posted } = fakeClient();
    await mount(client);
    await openCard(3);
    const drawer = () => q('aside[aria-label="Card #3"]')!;
    await click([...drawer().querySelectorAll("button")].find(b => b.textContent === "Failed"));
    await click([...drawer().querySelectorAll("button")].find(b => b.textContent === "Keep it"));
    expect(drawer().textContent).not.toContain("Mark this card failed?");
    expect(posted("/task/update")).toEqual([]);
    expect(drawer()).not.toBeNull();
  });

  it("arrow keys walk the cards of a lane and hop between lanes", async () => {
    await mount(fakeClient().client);
    const todo = q('[data-card="1"] button[aria-label="Open card #1"]')!;
    todo.focus();
    await key(todo, "ArrowRight");
    expect(document.activeElement).toBe(q('[data-card="2"] button[aria-label="Open card #2"]'));
    const t3 = q('[data-card="3"] button[aria-label="Open card #3"]')!;
    t3.focus();
    await key(t3, "ArrowDown");
    expect(document.activeElement).toBe(q('[data-card="4"] button[aria-label="Open card #4"]'));
    await key(document.activeElement, "ArrowUp");
    expect(document.activeElement).toBe(t3);
  });

  it("Clear filters and Escape in the search box both reset the filter", async () => {
    await mount(fakeClient().client);
    expect(buttonByText("Clear filters")).toBeUndefined();
    const box = host.querySelector<HTMLInputElement>("#v2-board-search")!;
    await type(box, "#4");
    expect(q('[data-card="2"]')).toBeNull();
    await click(buttonByText("Clear filters"));
    expect(q('[data-card="2"]')).not.toBeNull();
    await type(box, "#4");
    await key(box, "Escape");
    expect(box.value).toBe("");
    expect(q('[data-card="2"]')).not.toBeNull();
  });

  it("arrow keys move between drawer tabs", async () => {
    await mount(fakeClient().client);
    await openCard(1);
    const tabs = [...host.querySelectorAll<HTMLElement>('aside [role="tab"]')];
    tabs[0]?.focus();
    await key(tabs[0], "ArrowRight");
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[1]);
  });
});

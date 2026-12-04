// @vitest-environment happy-dom
// #14621: Mixed mode reviews a seat's changes per hunk against the hub's review endpoints.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient, type Card, type ReviewDecisionInput, type ReviewHunk, type SeatReview } from "../../../shared/api/client";
import { MixedReview } from "./MixedReview";
import { nextPending, publishErrors, useMixedReviews } from "./reviewState";
import type { SeatView } from "./seatModel";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project = "alpha";
const seat = (agent: string, isOrchestrator = false): SeatView => {
  const base = { key: `${agent}:${project}`, label: agent, agent, brand: "test", session: `${agent}:${project}` };
  return { ...base, presence: "ready", words: "ready", isOrchestrator, target: { ...base, online: true, isOrchestrator } };
};
const SEATS = [seat("orchestrator", true), seat("codex-8"), seat("kimi-9")];
const card: Card = { id: 77, project, title: "theme pass", status: "doing", assignee: "codex-8:alpha" };

const hunk = (path: string, text: string): ReviewHunk => ({ id: `${path}-${text}`.padEnd(64, "0"), path, body: ` ctx\n-old\n+${text}\n`, decision: null });
const tally = (r: SeatReview): SeatReview => {
  const pendingCount = r.hunks.filter(h => h.decision?.action !== "approve").length;
  return { ...r, pendingCount, approvedTip: pendingCount === 0 ? r.approvedTip : null, reapprove: false };
};

type Store = { "codex-8": SeatReview; "kimi-9": SeatReview };
let store: Store;
const inStore = (name: string | null): name is keyof Store => name === "codex-8" || name === "kimi-9";
let decisions: ReviewDecisionInput[];
let publishes: number;
let host: HTMLDivElement;
let root: Root;

const transport = async ({ method, path, body }: { method: string; path: string; body: string | null }) => {
  if (method === "GET" && path.startsWith("/review?")) {
    const name = new URLSearchParams(path.slice(8)).get("seat");
    const r = inStore(name) ? store[name] : undefined;
    return r ? { status: 200, body: JSON.stringify(r) } : { status: 404, body: '{"error":"review snapshot not found"}' };
  }
  if (method === "POST" && path === "/review/decision") {
    const input: ReviewDecisionInput = JSON.parse(body ?? "{}");
    decisions.push(input);
    if (!inStore(input.seat)) return { status: 400, body: "{}" };
    const r = store[input.seat];
    if (r.tip !== input.tip || !r.hunks.some(h => h.id === input.id)) return { status: 409, body: JSON.stringify({ error: "stale review", review: r }) };
    const hunks = r.hunks.map(h => (h.id === input.id ? { ...h, decision: { action: input.decision, by: "operator", at: 1 } } : h));
    store[input.seat] = tally({ ...r, hunks, approvedTip: r.tip });
    return { status: 200, body: JSON.stringify(store[input.seat]) };
  }
  return { status: 404, body: "{}" };
};
const client = new HubClient("http://hub.test", transport);

function Harness({ selected, onFocus = () => {} }: { selected: SeatView; onFocus?: (s: SeatView) => void }) {
  const state = useMixedReviews(client, project, SEATS);
  return <MixedReview client={client} project={project} seats={SEATS} selected={selected} cards={[card]} onFocus={onFocus} state={state} />;
}

const flush = async () => { await act(async () => { for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0)); }); };
const render = async (selected: SeatView, onFocus?: (s: SeatView) => void) => {
  await act(async () => { root.render(<Harness selected={selected} onFocus={onFocus} />); });
  await flush();
};
const hunks = () => [...host.querySelectorAll<HTMLElement>("[data-hunk]")];
const button = (scope: ParentNode, name: string) => [...scope.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === name);
const click = async (b: HTMLElement | undefined) => { await act(async () => { b?.click(); }); await flush(); };
const footer = () => host.querySelector("[data-review-footer]")?.textContent;

beforeEach(() => {
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  store = {
    "codex-8": tally({ project, seat: "codex-8", tip: "a".repeat(40), base: "b".repeat(40), approvedTip: null, pendingCount: 0, reapprove: false,
      hunks: [hunk("theme.css", "one"), hunk("theme.css", "two"), hunk("strip.tsx", "three")] }),
    "kimi-9": tally({ project, seat: "kimi-9", tip: "c".repeat(40), base: "b".repeat(40), approvedTip: null, pendingCount: 0, reapprove: false,
      hunks: [hunk("chip.css", "four")] }),
  };
  decisions = [];
  publishes = 0;
  mockIPC(async command => {
    if (command === "review_publish") { publishes++; return JSON.stringify({ project, seats: [{ seat: "codex-8" }, { seat: "kimi-9" }] }); }
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove(); clearMocks(); vi.unstubAllGlobals();
});

describe("Mixed review", () => {
  it("publishes the seats' diffs, then shows every hunk with Approve, Reject and Ask", async () => {
    await render(SEATS[1]);
    expect(publishes).toBe(1);
    expect(hunks()).toHaveLength(3);
    for (const h of hunks()) expect(["Approve", "Reject", "Ask"].every(name => button(h, name))).toBe(true);
    expect(hunks()[0].textContent).toContain("theme.css");
    expect(footer()).toBe("0 of 3 hunks approved · nothing lands until all are approved · base bbbbbbbb");
  });

  it("approves a hunk at the review's tip and counts down to an approval integrate accepts", async () => {
    await render(SEATS[1]);
    for (const h of store["codex-8"].hunks) {
      await click(button(host.querySelector(`[data-hunk="${h.id}"]`)!, "Approve"));
    }
    expect(decisions.map(d => [d.decision, d.tip, d.id])).toEqual(store["codex-8"].hunks.map(h => ["approve", "a".repeat(40), h.id]));
    expect(hunks().every(h => h.getAttribute("data-decision") === "approve")).toBe(true);
    expect(footer()).toBe("All 3 hunks approved at aaaaaaaa · trantor integrate will merge this seat");
  });

  it("sends Reject and Ask to the seat with the seat's card and the operator's words", async () => {
    await render(SEATS[1]);
    await click(button(hunks()[1], "Reject"));
    const note = hunks()[1].querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(note, "keep the 86px height");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button(hunks()[1], "Send reject"));
    expect(decisions[decisions.length - 1]).toMatchObject({ decision: "reject", card: 77, note: "keep the 86px height", id: store["codex-8"].hunks[1].id });
    expect(hunks()[1].querySelector("[data-status]")?.textContent).toBe("Rejected, sent to the seat");
    await click(button(hunks()[2], "Ask"));
    expect(hunks()[2].querySelector("textarea")?.getAttribute("aria-label")).toBe("Question for the seat");
  });

  it("refuses Reject and Ask when the seat has no open card, and says why", async () => {
    await render(SEATS[2]);
    expect(button(hunks()[0], "Reject")?.disabled).toBe(true);
    expect(button(hunks()[0], "Ask")?.title).toContain("no open card");
  });

  it("marks a hunk the seat changed after approval as having lost it", async () => {
    await render(SEATS[1]);
    await click(button(hunks()[0], "Approve"));
    // The seat commits: hunk one's text changes, so the hub drops its approval and shows a new id pending.
    const [, two, three] = store["codex-8"].hunks;
    store["codex-8"] = tally({ ...store["codex-8"], tip: "d".repeat(40), approvedTip: null, hunks: [hunk("theme.css", "one revised"), two, three] });
    await click(button(host, "Refresh"));
    expect(hunks()[0].getAttribute("data-decision")).toBe("lost");
    expect(hunks()[0].querySelector("[data-status]")?.textContent).toBe("Changed since you approved it");
    expect(hunks()[1].getAttribute("data-decision")).toBe("pending");
    await click(button(host, "Refresh"));
    expect(hunks()[0].getAttribute("data-decision")).toBe("lost");
    await click(button(hunks()[0], "Approve"));
    expect(hunks()[0].getAttribute("data-decision")).toBe("approve");
  });

  it("re-reads the review when a decision hits an older tip, instead of failing", async () => {
    await render(SEATS[1]);
    store["codex-8"] = { ...store["codex-8"], tip: "e".repeat(40) };
    await click(button(hunks()[0], "Approve"));
    expect(host.querySelector('[role="status"]')?.textContent).toContain("committed since you opened this review");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain("seat/codex-8 · eeeeeeee");
  });

  it("walks Next pending to the next seat with hunks waiting", async () => {
    const onFocus = vi.fn();
    await render(SEATS[1], onFocus);
    await click(button(host, "Next pending ›"));
    expect(onFocus).toHaveBeenCalledWith(SEATS[2]);
  });

  it("explains an orchestrator has nothing to review", async () => {
    await render(SEATS[0]);
    expect(host.textContent).toContain("orchestrator has no seat branch to review");
  });
});

describe("review state", () => {
  it("nextPending wraps and skips seats with nothing pending", () => {
    const crew = SEATS.slice(1);
    const reviews = { "codex-8": { ...store["codex-8"], pendingCount: 2 }, "kimi-9": { ...store["kimi-9"], pendingCount: 0 } };
    expect(nextPending(crew, reviews, "kimi-9")?.agent).toBe("codex-8");
    expect(nextPending(crew, reviews, "codex-8")?.agent).toBe("codex-8");
    expect(nextPending(crew, { "codex-8": null, "kimi-9": null }, "codex-8")).toBeUndefined();
  });

  it("publishErrors keeps only the seats that failed", () => {
    expect(publishErrors(JSON.stringify({ seats: [{ seat: "a" }, { seat: "b", error: "Cannot review non-text change: x.png" }] }))).toEqual({ b: "Cannot review non-text change: x.png" });
    expect(publishErrors("not json")).toEqual({});
  });
});

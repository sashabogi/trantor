// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CONFLICT_NOTICE, DEFAULT_RANKING, SCHEDULE_KEY, WEIGHT_CAP_PPM, formatPpm, localScheduleClient, moveName,
  priorityRows, r14Weight, usePrioritySchedule, weightTitle, type ScheduleClient,
} from "./priority";
import { adoptOrder } from "../shell/openProjects";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const H = 3_600_000;
const NOW = 1_800_000_000_000;

function memStorage(): Storage {
  const mem = new Map<string, string>();
  return {
    getItem: k => mem.get(k) ?? null, setItem: (k, v) => { mem.set(k, v); }, removeItem: k => { mem.delete(k); },
    clear: () => mem.clear(), key: () => null, get length() { return mem.size; },
  };
}
/** An event target that never fires: an editor that has not yet heard about the other's write. */
const deaf = { addEventListener: () => {}, removeEventListener: () => {} };

describe("r14Weight (PRD R14, TDD §4 step 4)", () => {
  it("takes the base from the sidebar position, 0.25 for every position past the fifth", () => {
    const at = (i: number) => r14Weight({ sidebarIndex: i, deadlineMs: null, readySinceMs: null }, NOW).weightPpm;
    expect([0, 1, 2, 3, 4, 5, 12].map(at)).toEqual([1_000_000, 700_000, 500_000, 350_000, 250_000, 250_000, 250_000]);
  });

  it("doubles inside the 48h horizon, at the boundary itself and when overdue, and not one ms earlier", () => {
    const w = (deadlineMs: number) => r14Weight({ sidebarIndex: 0, deadlineMs, readySinceMs: null }, NOW).deadlineFactor;
    expect(w(NOW + 48 * H)).toBe(2);
    expect(w(NOW + 48 * H + 1)).toBe(1);
    expect(w(NOW - 5 * H)).toBe(2);
  });

  it("ages 5% per hour waited, capped at 2, and multiplies exactly in integer ppm", () => {
    const w = r14Weight({ sidebarIndex: 1, deadlineMs: NOW + 10 * H, readySinceMs: NOW - 4 * H }, NOW);
    expect(w).toEqual({ basePpm: 700_000, deadlineFactor: 2, agingPpm: 1_200_000, weightPpm: 1_680_000, capped: false });
    expect(weightTitle(w)).toBe("0.7 base × 2 deadline × 1.2 aging = 1.68");
    expect(r14Weight({ sidebarIndex: 0, deadlineMs: null, readySinceMs: NOW - 90 * H }, NOW).agingPpm).toBe(2_000_000);
    expect(r14Weight({ sidebarIndex: 0, deadlineMs: null, readySinceMs: NOW - 90 * 60_000 }, NOW).agingPpm).toBe(1_075_000);
  });

  it("caps the product at 4", () => {
    const loose = { ...DEFAULT_RANKING, agingCapPpm: 3_000_000 };
    const w = r14Weight({ sidebarIndex: 0, deadlineMs: NOW, readySinceMs: NOW - 100 * H }, NOW, loose);
    expect(w.weightPpm).toBe(WEIGHT_CAP_PPM);
    expect(w.capped).toBe(true);
    expect(weightTitle(w)).toMatch(/= 4 \(capped at 4\)$/);
  });

  it("formats ppm exactly", () => {
    expect([1_000_000, 1_680_000, 1_234_567, 250_000, 0].map(formatPpm)).toEqual(["1", "1.68", "1.234567", "0.25", "0"]);
  });
});

describe("schedule CAS", () => {
  it("lets the first writer win and hands the second the current state with schedule_changed", async () => {
    const storage = memStorage();
    const a = localScheduleClient(storage, deaf);
    const b = localScheduleClient(storage, deaf);
    const seenA = await a.read();
    const seenB = await b.read();
    const won = await a.writeOrder(seenA.revision, ["alpha", "beta", "gamma"]);
    expect(won.ok).toBe(true);
    const lost = await b.writeOrder(seenB.revision, ["gamma", "alpha", "beta"]);
    expect(lost).toMatchObject({ ok: false, code: "schedule_changed" });
    if (lost.ok) throw new Error("unreachable");
    expect(lost.current.revision).toBe(1);
    expect(lost.current.projects.map(p => [p.project, p.sidebarIndex])).toEqual([["alpha", 0], ["beta", 1], ["gamma", 2]]);
    expect(JSON.parse(storage.getItem(SCHEDULE_KEY) ?? "{}").revision).toBe(1);
  });

  it("bumps priorityRevision on first schedule and then only when position or deadline changes", async () => {
    const c = localScheduleClient(memStorage(), deaf);
    const r1 = await c.writeOrder(0, ["a", "b", "c"]);
    if (!r1.ok) throw new Error("first write refused");
    const r2 = await c.writeOrder(1, ["a", "c", "b"]);
    if (!r2.ok) throw new Error("second write refused");
    expect(r2.state.projects.map(p => [p.project, p.priorityRevision])).toEqual([["a", 1], ["c", 2], ["b", 2]]);
    const r3 = await c.writeDeadline(2, "a", NOW + H);
    if (!r3.ok) throw new Error("deadline write refused");
    expect(r3.state.projects.find(p => p.project === "a")).toMatchObject({ deadlineMs: NOW + H, priorityRevision: 2 });
    expect(await c.writeDeadline(2, "a", null)).toMatchObject({ ok: false, code: "schedule_changed" });
  });

  it("orders rows by the committed order, then newly opened projects, and weights by visible position", () => {
    const state = { revision: 1, projects: [
      { project: "b", priorityRevision: 0, sidebarIndex: 0, deadlineMs: NOW + H, readySinceMs: null, fairnessWaitSinceMs: null },
      { project: "a", priorityRevision: 0, sidebarIndex: 1, deadlineMs: null, readySinceMs: null, fairnessWaitSinceMs: null },
      { project: "closed", priorityRevision: 0, sidebarIndex: 2, deadlineMs: null, readySinceMs: null, fairnessWaitSinceMs: null },
    ] };
    const rows = priorityRows(state, ["a", "new", "b"], NOW);
    expect(rows.map(r => [r.project, r.weight.weightPpm])).toEqual([["b", 2_000_000], ["a", 700_000], ["new", 500_000]]);
  });

  it("moves names and rejects out-of-range moves without copying", () => {
    const names = ["a", "b", "c"];
    expect(moveName(names, 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveName(names, 0, 3)).toBe(names);
  });

  it("puts the rail's open set in the committed order without adding or dropping projects", () => {
    expect(adoptOrder(["a", "b", "c", "d"], ["c", "x", "a"])).toEqual(["c", "a", "b", "d"]);
    const same = ["a", "b"];
    expect(adoptOrder(same, ["a", "b"])).toBe(same);
  });
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

type Api = ReturnType<typeof usePrioritySchedule>;
function Editor({ client, open, expose, label }: { client: ScheduleClient; open: string[]; expose: (api: Api) => void; label: string }) {
  const api = usePrioritySchedule(client, open, NOW);
  expose(api);
  return (
    <section aria-label={label}>
      <ol>{api.rows.map(r => <li key={r.project}>{r.project}:{formatPpm(r.weight.weightPpm)}</li>)}</ol>
      {api.notice && <p role="status">{api.notice}</p>}
    </section>
  );
}

const texts = (label: string) => [...host.querySelectorAll(`section[aria-label="${label}"] li`)].map(li => li.textContent);
const flush = () => act(async () => { await Promise.resolve(); });

describe("two editors drag at once (D14)", () => {
  it("one wins, the other reloads the winner's order and says so", async () => {
    const storage = memStorage();
    const open = ["alpha", "beta", "gamma"];
    let a: Api | undefined;
    let b: Api | undefined;
    await act(async () => root.render(<>
      <Editor label="A" client={localScheduleClient(storage, deaf)} open={open} expose={x => { a = x; }} />
      <Editor label="B" client={localScheduleClient(storage, deaf)} open={open} expose={x => { b = x; }} />
    </>));
    await flush();
    expect(texts("A")).toEqual(["alpha:1", "beta:0.7", "gamma:0.5"]);
    await act(async () => { await a?.move(2, 0); });
    await act(async () => { await b?.move(0, 2); });
    expect(texts("A")).toEqual(["gamma:1", "alpha:0.7", "beta:0.5"]);
    expect(texts("B")).toEqual(["gamma:1", "alpha:0.7", "beta:0.5"]);
    expect(host.querySelector('section[aria-label="B"] [role="status"]')?.textContent).toBe(CONFLICT_NOTICE);
    expect(host.querySelector('section[aria-label="A"] [role="status"]')).toBeNull();
    expect(b?.revision).toBe(1);
  });

  it("reloads when another window's write arrives as a storage event", async () => {
    const storage = memStorage();
    const target = new EventTarget();
    const listening = localScheduleClient(storage, target);
    await act(async () => root.render(<Editor label="A" client={listening} open={["x", "y"]} expose={() => {}} />));
    await flush();
    await localScheduleClient(storage, deaf).writeOrder(0, ["y", "x"]);
    await act(async () => { target.dispatchEvent(Object.assign(new Event("storage"), { key: SCHEDULE_KEY })); });
    await flush();
    expect(texts("A")).toEqual(["y:1", "x:0.7"]);
  });

  it("a near deadline shows the doubled weight once set", async () => {
    const storage = memStorage();
    let a: Api | undefined;
    await act(async () => root.render(<Editor label="A" client={localScheduleClient(storage, deaf)} open={["x", "y"]} expose={x => { a = x; }} />));
    await flush();
    await act(async () => { await a?.setDeadline("y", NOW + 3 * H); });
    expect(texts("A")).toEqual(["x:1", "y:1.4"]);
  });
});

import { describe, expect, it } from "vitest";
import type { Card, JsonValue, Peer } from "../../shared/api/client";
import { createLiveApi } from "../live/api";
import recorded from "./liveAnswers.fixture.json";
import { cardsInWork, fullestPlans, newAt, placeThings, roomMachines, roomPlans, roomThings, startOf, workingProjects } from "./roomData";
import { readRoomLive } from "./roomLive";
import { namePath, shortName } from "./ringLabels";
import { spent } from "./spent";

const NOW = new Date(2026, 5, 10, 15, 0).getTime(), MINUTE = 60_000, HOUR = 60 * MINUTE;
const peer = (session: string, status = "working", more: Partial<Peer> = {}): Peer => ({ session, project: session.split(":")[1], status, online: true, lastSeen: NOW, ...more });
const card = (id: number, project: string, more: Partial<Card> = {}): Card => ({ id, project, title: `Card ${id}`, status: "doing", ...more });

describe("projects at work", () => {
  it("takes only who works now, and the card that seat holds", () => {
    const peers = [peer("claude-1:harbor"), peer("claude-2:quarry", "idle"), peer("codex-1:lantern", "working", { online: false })];
    const inWork = cardsInWork(peers, {}, [card(1, "harbor", { workedBy: "kimi-1:harbor", updated: 9 }), card(2, "harbor", { workedBy: "claude-1:harbor", updated: 1 }), card(3, "quarry")], NOW);
    expect([...inWork].map(([name, held]) => [name, held?.id])).toEqual([["harbor", 2]]);
  });
  it("counts from the last time the card went into work", () => {
    const history = [{ from: "todo", to: "doing", ts: NOW - 9 * HOUR }, { from: "doing", to: "failed", ts: NOW - 8 * HOUR }, { from: "failed", to: "doing", ts: NOW - 5 * MINUTE }];
    expect(startOf(card(1, "harbor", { history }))).toBe(NOW - 5 * MINUTE);
    expect(startOf(card(1, "harbor"))).toBeNull();
  });
  it("gives no minutes and no task when no card says them", () => {
    const peers = [peer("claude-1:harbor"), peer("claude-2:harbor")];
    expect(workingProjects(cardsInWork(peers, {}, [], NOW), new Map(), peers, NOW)).toMatchObject([{ name: "harbor", task: "", minutes: null, agents: ["Claude"] }]);
    expect(workingProjects(new Map([["harbor", card(4, "harbor")]]), new Map([[4, null]]), peers, NOW)[0].minutes).toBeNull();
  });
  it("does not say there is no card before the board was read", () => {
    const peers = [peer("claude-1:harbor")];
    expect(workingProjects(cardsInWork(peers, {}, [], NOW), new Map(), peers, NOW, false)[0].task).toBeNull();
  });
  it("says a time in one unit", () => expect([0, 119, 120, 47 * 60, 49 * 60].map(spent)).toEqual(["0 min", "119 min", "2 h", "47 h", "2 days"]));
});

describe("plans", () => {
  it("shows the fullest window and when it is new, and leaves out a plan that says nothing", () => {
    const windows = [{ name: "5h", usedPct: 12, resetsAt: NOW + HOUR }, { name: "week", usedPct: 41, resetsAt: NOW + 50 * HOUR }];
    expect(roomPlans([{ provider: "claude", ok: true, low: false, kind: "windows", windows }, { provider: "codex", ok: false, low: false, kind: "windows" }], NOW)).toMatchObject([{ key: "claude", used: 41, value: "41%", reset: "new on Friday" }]);
  });
  it("keeps the fullest ones where only some have room", () => {
    const plan = (key: string, used: number) => ({ key, label: key, used, value: "", reset: "" });
    expect(fullestPlans([plan("a", 41), plan("b", 11), plan("c", 90)], 2).map(one => one.key)).toEqual(["a", "c"]);
  });
  it("says the time today, the day this week, and nothing for a time that has passed", () => {
    expect([NOW + 2 * HOUR, NOW + 10 * 24 * HOUR, NOW - 1, null].map(at => newAt(at, NOW))).toEqual(["new at 5:00 PM", "new on Jun 20", "", ""]);
  });
});

describe("things in Live, from what a hub really answers", () => {
  const { now, answers } = recorded, known = new Map<string, JsonValue>(Object.entries(answers));
  const api = (missing: string[] = []) => createLiveApi("http://hub.test", async ({ path }) => {
    const body = missing.some(part => path.startsWith(part)) ? undefined : known.get(path);
    return body === undefined ? { status: 404, body: "" } : { status: 200, body: JSON.stringify(body) };
  });
  it("puts the newest first, with its time, its mark, and how far it is", async () => {
    const things = roomThings(await readRoomLive(api()), now);
    expect(things.map(thing => thing.id)).toEqual(["count", "walk", "waiting", "oldest"]);
    expect(things.map(thing => thing.waits)).toEqual([false, false, true, false]);
    expect(things.map(thing => thing.progress)).toEqual([.67, .45, null, null]);
    expect(things[0].step).toBe("Step 8 of 12, Counting August");
    expect(things.every(thing => /\d:\d\d\u00a0[AP]M$/.test(thing.about))).toBe(true);
    expect(things.map(thing => thing.about).join()).not.toContain("19");
  });
  it("leaves a time out when it isn't known, and never says 1969 or 1970", async () => {
    const things = roomThings(await readRoomLive(api(["/live/finished", "/live/item"])), now);
    expect(things.map(thing => thing.about).sort()).toEqual(["Being made, lantern", "Picture, harbor", "Picture, harbor", "Picture, quarry"]);
  });
  it("gives the large place to the newest thing with a picture, else to one that is being made", async () => {
    const things = roomThings(await readRoomLive(api()), now);
    expect(placeThings(things, 3)).toMatchObject({ large: { id: "walk" }, list: [{ id: "count" }, { id: "waiting" }, { id: "oldest" }] });
    expect(placeThings(things.filter(thing => !thing.pictured), 3)).toMatchObject({ large: { id: "count" }, list: [] });
    expect(placeThings([], 3)).toEqual({ large: null, list: [] });
  });
});
it("leaves out a machine that has said nothing for long", () => {
  const row = (machine: string, cpuPct: number, ts: number) => ({ machine, cpuPct, ts });
  // SAFETY: the room reads only these fields.
  const rows = [row("studio-mac", 400, NOW), row("linuxbox", 5, NOW - HOUR)] as Parameters<typeof roomMachines>[0];
  expect(roomMachines(rows, 10 * MINUTE, NOW)).toEqual([{ name: "studio-mac", busy: true }]);
});
describe("the names on the ring", () => {
  it("turn round in the lower half, so none stands on its head", () => {
    const way = (index: number) => /0 0 (\d)/.exec(namePath(index, 5))?.[1];
    expect([0, 1, 2, 3, 4].map(way)).toEqual(["1", "1", "0", "0", "1"]);
  });
  it("are shortened at their end, and only when they don't fit", () => {
    expect(shortName("ferry-times", "16 min", 0, 5)).toBe("ferry-times");
    const short = shortName("tool-library-lending-and-returns", "2 days", 3, 5);
    expect(short).toMatch(/^tool-library-.*…$/);
    // More projects leave less room, a longer time too.
    expect(shortName("tool-library-lending-and-returns", "2 days", 3, 9).length).toBeLessThan(short.length);
    expect(shortName("tool-library-lending-and-returns", "", 3, 5).length).toBeGreaterThan(short.length);
  });
});

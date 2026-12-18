import { describe, expect, it } from "vitest";
import { HubClient } from "./client";

describe("conditional board reads", () => {
  it("reuses unchanged cards, refreshes changed cards and scopes revisions to a project", async () => {
    const calls: string[] = [];
    const replies = [
      { tasks: [{ id: 1, title: "first" }], rev: "a" },
      { unchanged: true, rev: "a" },
      { tasks: [{ id: 1, title: "changed" }], rev: "b" },
      { tasks: [], rev: "c" },
    ];
    const client = new HubClient("http://hub", async ({ path }) => {
      calls.push(path);
      return { status: 200, body: JSON.stringify(replies.shift()) };
    });
    const first = await client.tasks("one");
    expect(await client.tasks("one")).toBe(first);
    expect((await client.tasks("one"))[0].title).toBe("changed");
    await client.tasks("two");
    expect(calls).toEqual([
      "/tasks?project=one&fields=slim", "/tasks?project=one&fields=slim&since=a",
      "/tasks?project=one&fields=slim&since=a", "/tasks?project=two&fields=slim",
    ]);
  });

  it("keeps old hubs compatible and coalesces simultaneous reads", async () => {
    let count = 0;
    const client = new HubClient("http://hub", async ({ path }) => {
      expect(path).not.toContain("since=");
      count++;
      return { status: 200, body: '{"tasks":[]}' };
    });
    await Promise.all([client.tasks("one"), client.tasks("one")]);
    expect(count).toBe(1);
    await client.tasks("one");
    expect(count).toBe(2);
  });

  it("does not replace a cached board when a request fails", async () => {
    let count = 0;
    const client = new HubClient("http://hub", async () => {
      count++;
      if (count === 2) return { status: 403, body: '{}' };
      return { status: 200, body: count === 1 ? '{"tasks":[{"id":1}],"rev":"a"}' : '{"rev":"a","unchanged":true}' };
    });
    const cards = await client.tasks("one");
    await expect(client.tasks("one")).rejects.toThrow("403");
    expect(await client.tasks("one")).toBe(cards);
  });
});

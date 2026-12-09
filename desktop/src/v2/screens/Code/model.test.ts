// #13988: the pure rules of the Code screen.
import { describe, expect, it } from "vitest";
import { deriveSeat, filterHistory, changeSide, groupBranches, parseCardRef, parseSearch, pickChange, toRow, type SeatInfo } from "./model";
import { pairHunk, parseUnifiedDiff } from "./diff";
import { countConflicts, parseConflicts, resolveChunks } from "./conflicts";
import { closeTab, openTab } from "./useTabs";

describe("parseCardRef", () => {
  it("reads the first #card in a subject", () => {
    expect(parseCardRef("#13970 Restore opted-in projects")).toBe(13970);
    expect(parseCardRef("fix the bug (#13968) and #13969")).toBe(13968);
  });
  it("ignores short numbers and subjects without a card", () => {
    expect(parseCardRef("release #12")).toBeNull();
    expect(parseCardRef("plain subject")).toBeNull();
  });
});

describe("deriveSeat", () => {
  const ctx = { seats: ["codex-8", "kimi-9"], branch: "main" };
  it("prefers a Seat trailer, then the author, then the seat branch", () => {
    expect(deriveSeat({ author: "sashabogi", subject: "x", trailers: "Seat: glm-5" }, ctx)).toBe("glm-5");
    expect(deriveSeat({ author: "codex-8 (codex)", subject: "x" }, ctx)).toBe("codex-8");
    expect(deriveSeat({ author: "sashabogi", subject: "x" }, { ...ctx, branch: "seat/kimi-9" })).toBe("kimi-9");
  });
  it("answers null for a human on a non-seat branch", () => {
    expect(deriveSeat({ author: "sashabogi", subject: "x" }, ctx)).toBeNull();
  });
});

describe("history search", () => {
  const ctx = { seats: ["codex-8"], branch: "main" };
  const rows = [
    toRow({ sha: "a1", author: "codex-8", when: "1h", subject: "#13970 Restore at login" }, ctx),
    toRow({ sha: "b2", author: "sashabogi", when: "2h", subject: "Tidy the bar" }, ctx),
  ];
  it("parses keyed words and free text", () => {
    expect(parseSearch("restore card:13970 author:Cod")).toEqual({ text: "restore", card: 13970, author: "cod" });
  });
  it("filters by card, seat, author and text together", () => {
    expect(filterHistory(rows, parseSearch("card:13970")).map(r => r.sha)).toEqual(["a1"]);
    expect(filterHistory(rows, parseSearch("seat:codex")).map(r => r.sha)).toEqual(["a1"]);
    expect(filterHistory(rows, parseSearch("author:sashabogi tidy")).map(r => r.sha)).toEqual(["b2"]);
  });
  it("parses native file and whole-message filters without dropping rows locally", () => {
    const query = parseSearch("file:a.ts message:needle");
    expect(query).toMatchObject({ file: "a.ts", message: "needle" });
    expect(filterHistory(rows, query)).toHaveLength(2);
  });
});

describe("branch picker grouping", () => {
  const seat = (name: string, extra: Partial<SeatInfo> = {}): SeatInfo => ({ seat: name, presence: "ready", branch: `seat/${name}`, ahead: null, machine: null, hasWorktree: true, ...extra });
  const seats = [seat("kimi-9"), seat("codex-8", { ahead: 3 }), seat("orchestrator", { hasWorktree: false, branch: null })];
  it("puts the checkout in its own section and only worktree seats under Seats", () => {
    const g = groupBranches({ seats, filter: "", show: "all", sort: "recent" });
    expect(g.checkout).toHaveLength(1);
    expect(g.seats.map(s => s.branchLabel)).toEqual(["seat/kimi-9", "seat/codex-8"]);
  });
  it("sorts A to Z, filters, and drops the checkout under Seats only", () => {
    expect(groupBranches({ seats, filter: "", show: "all", sort: "name" }).seats.map(s => s.seat)).toEqual(["codex-8", "kimi-9"]);
    expect(groupBranches({ seats, filter: "codex", show: "all", sort: "recent" }).seats).toHaveLength(1);
    expect(groupBranches({ seats, filter: "", show: "seats", sort: "recent" }).checkout).toHaveLength(0);
  });
});

describe("pickChange (#14044)", () => {
  const paths = ["bin/a.mjs", "src/a.ts"];
  it("the operator's pick wins, then the intent's focus, then the first chip", () => {
    expect(pickChange(paths, "src/a.ts", "bin/a.mjs")).toBe("src/a.ts");
    expect(pickChange(paths, null, "bin/a.mjs")).toBe("bin/a.mjs");
    expect(pickChange(paths, null, null)).toBe("bin/a.mjs");
    expect(pickChange([], null, null)).toBeNull();
  });
  it("a pick or focus that left the list falls through instead of showing nothing", () => {
    expect(pickChange(paths, "gone.ts", "bin/a.mjs")).toBe("bin/a.mjs");
    expect(pickChange(paths, "gone.ts", "also-gone.ts")).toBe("bin/a.mjs");
  });
});

describe("tabs", () => {
  // #14619: no permanent Source control tab, so the last close leaves an empty strip.
  it("falls back to the left neighbour, then to nothing, and refreshes an open tab in place", () => {
    const diff = { id: "d", kind: "diff" as const, label: "b.ts", scope: null, path: "b.ts" };
    const file = { id: "f", kind: "file" as const, label: "a.ts", scope: null, path: "a.ts" };
    const tabs = openTab(openTab([], diff), file);
    expect(closeTab(tabs, "f", "f")).toEqual({ tabs: [diff], activeId: "d" });
    expect(closeTab([file], "f", "f")).toEqual({ tabs: [], activeId: null });
    expect(openTab(tabs, file)).toBe(tabs);
    const history = { id: "h", kind: "history" as const, label: "History", scope: null };
    expect(openTab([history], { ...history, sha: "abc" })[0].sha).toBe("abc");
  });
});

describe("unified diff parsing", () => {
  const patch = ["diff --git a/x.ts b/x.ts", "index 1..2 100644", "--- a/x.ts", "+++ b/x.ts", "@@ -1,3 +1,3 @@ fn", " keep", "-old", "+new", " tail", "diff --git a/n.ts b/n.ts", "new file mode 100644", "@@ -0,0 +1 @@", "+hello"].join("\n");
  it("reads files, statuses, counts and line numbers", () => {
    const files = parseUnifiedDiff(patch);
    expect(files.map(f => [f.path, f.status, f.plus, f.minus])).toEqual([["x.ts", "M", 1, 1], ["n.ts", "A", 1, 0]]);
    expect(files[0].hunks[0].lines[2]).toMatchObject({ kind: "add", newNo: 2, oldNo: null });
  });
  it("pairs a deletion with its addition side by side", () => {
    const rows = pairHunk(parseUnifiedDiff(patch)[0].hunks[0]);
    expect(rows[1].left?.text).toBe("old");
    expect(rows[1].right?.text).toBe("new");
  });
});

describe("conflict markers", () => {
  const text = ["a", "<<<<<<< HEAD", "mine", "=======", "theirs", ">>>>>>> main", "z", ""].join("\n");
  it("finds the conflict and resolves each choice", () => {
    const chunks = parseConflicts(text);
    expect(countConflicts(chunks)).toBe(1);
    expect(resolveChunks(chunks, new Map([[0, "ours"]]))).toBe("a\nmine\nz\n");
    expect(resolveChunks(chunks, new Map([[0, "theirs"]]))).toBe("a\ntheirs\nz\n");
    expect(resolveChunks(chunks, new Map([[0, "both"]]))).toBe("a\nmine\ntheirs\nz\n");
  });
  it("keeps the markers on a conflict nobody picked", () => {
    expect(resolveChunks(parseConflicts(text), new Map())).toBe(text);
  });
});

// #14268: which side of the index a changed path is on decides whether Stage or Unstage is offered.
describe("changeSide", () => {
  const status = [
    { path: "staged.ts", x: "M", y: " " }, { path: "work.ts", x: " ", y: "M" }, { path: "new.ts", x: "?", y: "?" },
    { path: "both.ts", x: "M", y: "M" }, { path: "added.ts", x: "A", y: " " },
  ];
  it("tells staged, unstaged and both apart", () => {
    expect(changeSide(status, "staged.ts")).toBe("staged");
    expect(changeSide(status, "added.ts")).toBe("staged");
    expect(changeSide(status, "work.ts")).toBe("unstaged");
    expect(changeSide(status, "new.ts")).toBe("unstaged");
    expect(changeSide(status, "both.ts")).toBe("both");
    expect(changeSide(status, "unknown.ts")).toBe("both");
  });
});

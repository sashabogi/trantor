// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { composeReviewPrompt, contentHash, loadReview, saveReview, makeAnchor, reanchor, sideLines, type ReviewComment } from "./reviewComments";
import { parseUnifiedDiff } from "./diff";
const lines = (text: string) => text.split("\n").map((text, i) => ({ number: i + 1, text }));
const anchor = makeAnchor(lines("before\nalpha\nbeta\nafter"), 2, 3, "new");
const comment: ReviewComment = { id: "one", project: "project-a", scope: null, path: "src/a.ts", anchor, text: "Handle the empty case.", resolved: false, outdated: false };
describe("review anchors", () => {
  it("captures a reversed range, content hash and surrounding context", () => {
    expect(makeAnchor(lines("before\nalpha\nbeta\nafter"), 3, 2, "new")).toEqual(anchor);
    expect(anchor).toEqual({ start: 2, end: 3, side: "new", excerpt: "alpha\nbeta", hash: contentHash("alpha\nbeta"), before: ["before"], after: ["after"] });
  });
  it("follows unchanged code after inserted lines", () => {
    expect(reanchor(anchor, lines("inserted\nbefore\nalpha\nbeta\nafter"))).toEqual({ ...anchor, start: 3, end: 4 });
  });
  it("uses context to distinguish identical blocks", () => {
    expect(reanchor(anchor, lines("alpha\nbeta\nother\nbefore\nalpha\nbeta\nafter"))?.start).toBe(5);
  });
  it("does not attach missing or ambiguous code to another line", () => {
    expect(reanchor(anchor, lines("before\nchanged\nafter"))).toBeNull();
    expect(reanchor(anchor, lines("before\nalpha\nbeta\nafter\nbefore\nalpha\nbeta\nafter"))).toBeNull();
  });
  it("never joins code across a gap in a partial patch", () => {
    expect(reanchor(anchor, [{ number: 2, text: "alpha" }, { number: 12, text: "beta" }])).toBeNull();
  });
  it("keeps deleted lines and added lines in separate coordinate systems", () => {
    const h = parseUnifiedDiff("diff --git a/a b/a\n@@ -8,2 +8,2 @@\n-old\n+new\n context")[0].hunks[0];
    expect(sideLines(h, "old")).toEqual([{ number: 8, text: "old" }, { number: 9, text: "context" }]);
    expect(sideLines(h, "new")).toEqual([{ number: 8, text: "new" }, { number: 9, text: "context" }]);
  });
});
describe("review prompt", () => {
  it("composes one exact prompt with every open comment and excludes resolved comments", () => {
    expect(composeReviewPrompt([comment, { ...comment, id: "two", path: "old.ts", outdated: true, text: "Explain this removal.", anchor: { ...anchor, side: "old" } }, { ...comment, id: "three", resolved: true }])).toBe(
      "Please address these code review comments:\n\nsrc/a.ts:2-3 (new lines)\n```\nalpha\nbeta\n```\nHandle the empty case.\n\nold.ts:2-3 (old lines; outdated)\n```\nalpha\nbeta\n```\nExplain this removal.");
  });
  it("uses a longer fence when the excerpt contains backticks", () => {
    expect(composeReviewPrompt([{ ...comment, anchor: { ...anchor, excerpt: "```js" } }])).toContain("\n````\n```js\n````\n");
  });
});

describe("stored review boundary", () => {
  afterEach(() => localStorage.clear());
  it("round-trips every comment field and isolates projects", () => {
    saveReview("project-a", [comment]);
    expect(loadReview("project-a")).toEqual([comment]);
    expect(loadReview("project-b")).toEqual([]);
  });
  it("keeps valid comments beside malformed rows", () => {
    const invalid = [
      null, [], "comment", { ...comment, project: "project-b" },
      { ...comment, id: 123 }, { ...comment, scope: 12 }, { ...comment, resolved: "false" },
      { ...comment, text: { toString: null } }, { ...comment, anchor: null },
      { ...comment, anchor: { ...anchor, start: "2" } },
      { ...comment, anchor: { ...anchor, side: "both" } },
      { ...comment, anchor: { ...anchor, before: [1] } },
      { ...comment, anchor: { ...anchor, after: {} } },
    ];
    localStorage.setItem("trantor.diff-review.v1:project-a", JSON.stringify([...invalid, comment]));
    expect(loadReview("project-a")).toEqual([comment]);
  });
  it.each(["{", "null", "{}", "42"])("ignores corrupt or non-array storage: %s", raw => {
    localStorage.setItem("trantor.diff-review.v1:project-a", raw);
    expect(loadReview("project-a")).toEqual([]);
  });
});

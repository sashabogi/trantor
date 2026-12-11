// @vitest-environment happy-dom
// #14803: a narrow column clipped a Landed row's stats because the subject would not shrink. happy-dom has no
// layout, so this pins the flex contract: truncating subject, non-shrinking nowrap stats, a droppable "files".
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GitLandedCommit } from "../../../features/code/gitApi";
import { LandedSection, SeatIdle, seatIsIdle } from "./LandedSection";

// SAFETY: React reads this global flag to know act() is in use; adding it to globalThis changes nothing else.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const commit: GitLandedCommit = {
  sha: "a1b2c3d4", author: "glm-5", when: "1 minute ago", merge: false,
  subject: "#14803 a commit subject long enough that a narrow column cannot fit it beside the stats",
  files: [{ path: "a.ts", status: "M", plus: 3, minus: 8 }, { path: "b.ts", status: "A", plus: 2, minus: 0 }],
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  host.style.width = "180px";
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const classes = (el: Element | null | undefined): string[] => (el?.getAttribute("class") ?? "").split(/\s+/);

describe("a Landed row in a narrow column (#14803)", () => {
  it("lets the subject truncate and keeps the stats whole", () => {
    act(() => root.render(<LandedSection commits={[commit]} truncated={false} log={[]} onOpenCommit={() => {}} onSeen={() => {}} />));
    const row = host.querySelector('[data-landed="a1b2c3d4"]');
    expect(row?.textContent).toContain("2 files");
    expect(row?.textContent).toContain("+5");
    expect(row?.textContent).toContain("−8");

    const subject = row?.querySelector("[data-row-name]");
    expect(subject?.textContent).toBe(commit.subject);
    expect(classes(subject)).toEqual(expect.arrayContaining(["min-w-0", "truncate"]));
    expect(classes(subject)).not.toContain("shrink-0");

    const stats = row?.querySelector("[data-landed-stats]");
    expect(stats?.contains(row?.querySelector("[data-landed-count]") ?? null)).toBe(true);
    expect(classes(stats)).toEqual(expect.arrayContaining(["shrink-0", "whitespace-nowrap"]));
  });

  it("drops the files word, not the numbers, when the row's container is narrow", () => {
    act(() => root.render(<LandedSection commits={[commit]} truncated={false} log={[]} onOpenCommit={() => {}} onSeen={() => {}} />));
    const row = host.querySelector('[data-landed="a1b2c3d4"]');
    expect(classes(row)).toContain("@container");
    const word = row?.querySelector("[data-landed-word]");
    expect(word?.textContent).toBe(" files");
    expect(classes(word).some(c => /^@max-\[[^\]]+\]:hidden$/.test(c))).toBe(true);
    expect(row?.querySelector("[data-landed-count]")?.firstChild?.textContent).toBe("2");
  });
});

describe("a seat with nothing of its own (#15773)", () => {
  const quiet = { status: [], ahead: 0, landed: [] };
  it("names the seat instead of showing main's commits", () => {
    act(() => root.render(<SeatIdle name="glm-7" />));
    const idle = host.querySelector("[data-seat-idle]");
    expect(idle?.textContent).toContain("glm-7 has nothing in progress");
    expect(host.querySelector("[data-landed]")).toBeNull();
  });
  it("is idle only in a seat scope with no files, no unlanded commits and nothing landed", () => {
    expect(seatIsIdle(true, quiet)).toBe(true);
    expect(seatIsIdle(false, quiet)).toBe(false);
    expect(seatIsIdle(true, { ...quiet, ahead: 2 })).toBe(false);
    expect(seatIsIdle(true, { ...quiet, landed: [commit] })).toBe(false);
    expect(seatIsIdle(true, { ...quiet, status: [{ path: "a.ts", x: " ", y: "M" }] })).toBe(false);
  });
});

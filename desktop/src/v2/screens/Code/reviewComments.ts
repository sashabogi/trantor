import type { DiffHunk, DiffLine } from "./diff";

export type ReviewAnchor = {
  start: number; end: number; side: "old" | "new"; excerpt: string;
  hash: string; before: string[]; after: string[];
};
export type ReviewComment = {
  id: string; project: string; scope: string | null; path: string;
  anchor: ReviewAnchor; text: string; resolved: boolean; outdated: boolean;
};
export type AnchorLine = { number: number; text: string };

// Stable FNV-1a, with exact text comparison too so collisions never move a comment.
export function contentHash(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16).padStart(8, "0");
}
export function sideLines(hunk: DiffHunk, side: ReviewAnchor["side"]): AnchorLine[] {
  return hunk.lines.flatMap(l => {
    const number = side === "old" ? l.oldNo : l.newNo;
    return number === null ? [] : [{ number, text: l.text }];
  });
}
export function lineSide(line: DiffLine): ReviewAnchor["side"] { return line.kind === "del" ? "old" : "new"; }
export function makeAnchor(lines: AnchorLine[], start: number, end: number, side: ReviewAnchor["side"]): ReviewAnchor {
  const lo = Math.min(start, end), hi = Math.max(start, end);
  const first = lines.findIndex(l => l.number === lo), last = lines.findIndex(l => l.number === hi);
  if (first < 0 || last < first) throw new Error("Select lines on the same side of the diff.");
  const excerpt = lines.slice(first, last + 1).map(l => l.text).join("\n");
  return { start: lo, end: hi, side, excerpt, hash: contentHash(excerpt),
    before: lines.slice(Math.max(0, first - 3), first).map(l => l.text), after: lines.slice(last + 1, last + 4).map(l => l.text) };
}

/** Context breaks ties between repeated code. An ambiguous match is outdated, never guessed. */
export function reanchor(anchor: ReviewAnchor, lines: AnchorLine[]): ReviewAnchor | null {
  const length = anchor.excerpt.split("\n").length;
  const candidates: { start: number; end: number; score: number }[] = [];
  for (let i = 0; i + length <= lines.length; i++) {
    const block = lines.slice(i, i + length);
    if (block.some((l, n) => l.number !== block[0].number + n)) continue;
    const text = block.map(l => l.text).join("\n");
    if (contentHash(text) !== anchor.hash || text !== anchor.excerpt) continue;
    let score = 0;
    for (let j = 1; j <= anchor.before.length; j++) if (lines[i - j]?.text === anchor.before[anchor.before.length - j]) score++;
    for (let j = 0; j < anchor.after.length; j++) if (lines[i + length + j]?.text === anchor.after[j]) score++;
    candidates.push({ start: block[0].number, end: block[length - 1].number, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  if (!candidates.length || (candidates[1] && candidates[0].score === candidates[1].score)) return null;
  return { ...anchor, start: candidates[0].start, end: candidates[0].end };
}
export function composeReviewPrompt(comments: ReviewComment[]): string {
  const open = comments.filter(c => !c.resolved);
  return ["Please address these code review comments:", ...open.map(c => {
    const a = c.anchor;
    const fence = "`".repeat(Math.max(3, ...[...a.excerpt.matchAll(/`+/g)].map(m => m[0].length + 1)));
    return `${c.path}:${a.start}-${a.end} (${a.side} lines${c.outdated ? "; outdated" : ""})\n${fence}\n${a.excerpt}\n${fence}\n${c.text}`;
  })].join("\n\n");
}
const key = (project: string) => `trantor.diff-review.v1:${project}`;
export function loadReview(project: string): ReviewComment[] {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(key(project)) ?? "[]");
    if (!Array.isArray(rows)) return [];
    return rows.filter((c): c is ReviewComment => c && c.project === project && typeof c.id === "string" && typeof c.path === "string"
      && (c.scope === null || typeof c.scope === "string") && typeof c.text === "string" && typeof c.resolved === "boolean"
      && typeof c.outdated === "boolean" && c.anchor && Number.isInteger(c.anchor.start) && Number.isInteger(c.anchor.end)
      && ["old", "new"].includes(c.anchor.side) && typeof c.anchor.excerpt === "string" && typeof c.anchor.hash === "string"
      && Array.isArray(c.anchor.before) && c.anchor.before.every((s: unknown) => typeof s === "string")
      && Array.isArray(c.anchor.after) && c.anchor.after.every((s: unknown) => typeof s === "string"));
  } catch { return []; }
}
export function saveReview(project: string, comments: ReviewComment[]): void {
  localStorage.setItem(key(project), JSON.stringify(comments));
}

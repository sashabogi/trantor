import type { JsonValue } from "../../../shared/api/client";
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
type ReviewJson = { [key: string]: JsonValue };
const isRecord = (value: JsonValue | undefined): value is ReviewJson => value instanceof Object && !Array.isArray(value);
const isText = (value: JsonValue | undefined): value is string => !(value instanceof Object) && String(value) === value;
const isInteger = (value: JsonValue | undefined): value is number => Number.isInteger(value);
const isTexts = (value: JsonValue | undefined): value is string[] => Array.isArray(value) && value.every(isText);

// Decode local storage before comments enter the review state; retain valid rows independently.
function parseReview(value: JsonValue, project: string): ReviewComment | null {
  if (!isRecord(value) || value.project !== project || !isText(value.id) || !isText(value.path)
    || !(value.scope === null || isText(value.scope)) || !isText(value.text)
    || !(value.resolved === true || value.resolved === false) || !(value.outdated === true || value.outdated === false)) return null;
  const a = value.anchor;
  if (!isRecord(a) || !isInteger(a.start) || !isInteger(a.end) || !(a.side === "old" || a.side === "new")
    || !isText(a.excerpt) || !isText(a.hash) || !isTexts(a.before) || !isTexts(a.after)) return null;
  return {
    id: value.id, project, scope: value.scope, path: value.path, text: value.text, resolved: value.resolved, outdated: value.outdated,
    anchor: { start: a.start, end: a.end, side: a.side, excerpt: a.excerpt, hash: a.hash, before: a.before, after: a.after },
  };
}
export function loadReview(project: string): ReviewComment[] {
  try {
    const rows: JsonValue = JSON.parse(localStorage.getItem(key(project)) ?? "[]");
    if (!Array.isArray(rows)) return [];
    return rows.flatMap(row => {
      const comment = parseReview(row, project);
      return comment ? [comment] : [];
    });
  } catch { return []; }
}
export function saveReview(project: string, comments: ReviewComment[]): void {
  localStorage.setItem(key(project), JSON.stringify(comments));
}

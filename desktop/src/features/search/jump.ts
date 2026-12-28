// #14592: the palette's "jump" group: open projects, known-but-not-open projects and crew seats,
// matched by name. Pure, so the ranking and the Needs-you filter are tested without the palette.
import type { Presence } from "../../v2/ui/identity";

export type JumpSeat = { project: string; name: string; presence: Presence; words: string };

export type JumpHit =
  | { kind: "jump-project"; project: string; open: boolean; live: boolean; decisions: number }
  | { kind: "jump-seat"; project: string; seat: string; presence: Presence; words: string };

export type JumpInput = {
  query: string;
  projects: string[];
  /** Projects already open in the shell; the rest are "not open". */
  open: string[];
  /** Projects whose orchestrator is live (live_orchestrators). */
  live: string[];
  seats: JumpSeat[];
  decisionsFor: (project: string) => number;
  needsYou: boolean;
  cap?: number;
};

const rankOf = (name: string, q: string): number | null => {
  const n = name.toLowerCase();
  if (!q) return 4;
  if (n === q) return 0;
  if (n.startsWith(q)) return 1;
  return n.includes(q) ? 2 : null;
};

/** Cards (#id) and @assignee queries belong to the card search, not to the jump group. */
export const isJumpQuery = (query: string): boolean => !/^[#@]/.test(query.trim());

export function jumpHits(input: JumpInput): JumpHit[] {
  const q = input.query.trim().toLowerCase();
  if (!isJumpQuery(input.query)) return [];
  const ranked: { hit: JumpHit; rank: number; tie: string }[] = [];
  for (const project of input.projects) {
    const rank = rankOf(project, q);
    if (rank === null) continue;
    const decisions = input.decisionsFor(project);
    if (input.needsYou && decisions <= 0) continue;
    const open = input.open.includes(project);
    // Open projects lead the not-open ones at equal match quality.
    ranked.push({ hit: { kind: "jump-project", project, open, live: input.live.includes(project), decisions }, rank: rank * 2 + (open ? 0 : 1), tie: project });
  }
  // A seat is a jump target by name; with no query the group stays a short list of projects.
  if (q || input.needsYou) {
    for (const s of input.seats) {
      if (!input.projects.includes(s.project)) continue;
      if (input.needsYou && (input.decisionsFor(s.project) <= 0 || s.presence !== "needs-you")) continue;
      const rank = rankOf(s.name, q) ?? rankOf(`${s.name} ${s.project}`, q);
      if (rank === null) continue;
      ranked.push({ hit: { kind: "jump-seat", project: s.project, seat: s.name, presence: s.presence, words: s.words }, rank: rank * 2 + 1, tie: `${s.project}:${s.name}` });
    }
  }
  return ranked.sort((a, b) => a.rank - b.rank || a.tie.localeCompare(b.tie)).map(r => r.hit).slice(0, input.cap ?? 8);
}

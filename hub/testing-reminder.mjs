import { drainMaintenance } from "./maintenance.mjs";
import { standingAge } from "../lib/doctor-standing.mjs";
import { captureWaiting } from "./capture-waiting.mjs";
import { projectOrchestrator } from "./project-lead.mjs";
import { waitsForTry } from "./card-try.mjs";

const TESTING_WAIT_MS = 4 * 60 * 60 * 1000;

// #17326 A move opens the episode. Notes, same-status history and presence changes
// leave it standing. A new entry timestamp catches even a round trip between scans.
export function staleTesting(ctx, task) {
  if (task.status !== "testing" || task.needsApproval || task.kind === "request" || waitsForTry(task)) return null;
  const entered = task.history?.findLast(row => row.to === "testing" && row.from !== row.to)?.ts ?? task.ts;
  // #17891: while the operator had it, nobody else was late. The wait starts over with their answer.
  const since = Math.max(entered, task.tryAnswer?.at || 0);
  const now = ctx.now();
  if (!Number.isFinite(since) || now - since <= TESTING_WAIT_MS) return null;
  const presence = projectOrchestrator(ctx, task.project);
  if (presence.state === "absent") return null;
  if (task.source === "capture" && captureWaiting(ctx, task).waiting_on !== "orchestrator") return null;
  return { since, session: presence.session, age: standingAge(now - since) };
}

// Persist membership and the send time in project metadata so restarting the hub
// cannot turn an unchanged backlog into another wake.
export function remindStaleTesting(ctx) { return drainMaintenance(remindStaleTestingSteps(ctx)); }

export function* remindStaleTestingSteps(ctx) {
  const groups = new Map();
  for (const task of ctx.state.tasks) {
    yield;
    const episode = staleTesting(ctx, task);
    if (!episode) continue;
    const key = JSON.stringify([task.project, episode.session]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ task, ...episode });
  }
  let changed = false;
  for (const cards of groups.values()) {
    yield;
    const { task, session } = cards[0];
    const meta = (ctx.state.projectMeta[task.project] ||= {});
    const previous = meta.testingDigests?.[session];
    const additions = cards.filter(card => previous?.seen?.[card.task.id] !== card.since);
    const time = ctx.now();
    if (!additions.length || (previous && time - previous.sentAt < TESTING_WAIT_MS)) continue;
    const lines = [];
    let length = 0;
    for (const card of additions.slice(0, 30)) {
      const title = String(card.task.title || "").replace(/\s+/g, " ").trim().slice(0, 200);
      const days = ((time - card.since) / 86400000).toFixed(1);
      const line = `#${card.task.id} ${title}, ${days} days in testing`;
      // hubSend caps messages at 2000 characters; reserve room for both counts.
      if (length + line.length + 1 > 1800) break;
      lines.push(line);
      length += line.length + 1;
    }
    if (additions.length > lines.length) lines.push(`and ${additions.length - lines.length} more`);
    const rest = cards.length - additions.length;
    if (rest) lines.push(`${rest} other stale testing cards already reported.`);
    ctx.hubSend(session, ["Stale testing cards awaiting your review:", ...lines].join("\n"), task.project);
    (meta.testingDigests ||= {})[session] = {
      sentAt: time, seen: Object.fromEntries(cards.map(card => [card.task.id, card.since])),
    };
    changed = true;
  }
  return changed;
}

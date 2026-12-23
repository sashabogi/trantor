import { registeredOrchestrator } from "../lib/orchestrator-target.mjs";

const STALE_MS = 3 * 60 * 60_000;

function sameSha(a, b) {
  return a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
}

function namesCommit(task, commit) {
  if (commit.cards.includes(task.id)) return true;
  return (task.log || []).some(entry => [...String(entry.text || "").matchAll(/\bverified at\s+([a-f0-9]{7,40})\b/gi)]
    .some(match => sameSha(match[1], commit.sha)));
}

function checkFailing(task, commitSha) {
  if (!task || !["doing", "failed"].includes(task.status)) return false;
  for (const entry of (task.log || []).slice().reverse()) {
    const match = /^checks (passed|failed) at ([a-f0-9]{7,40})\b/i.exec(String(entry.text || ""));
    if (match && sameSha(match[2], commitSha)) return match[1].toLowerCase() === "failed";
  }
  return false;
}

function alertSeat(ctx, session, peer) {
  const current = peer.unmerged;
  const stale = current.commits.filter(commit => commit.finished && !commit.wip && ctx.now() - commit.committedAt >= STALE_MS);
  const alerted = new Set(current.alerted || []);
  const eligible = [];
  for (const commit of stale) {
    if (alerted.has(commit.sha)) continue;
    const failing = ctx.state.tasks.some(task => task.project === current.project && namesCommit(task, commit) && checkFailing(task, commit.sha));
    if (!failing) eligible.push(commit);
  }
  const to = registeredOrchestrator(ctx.state.peers, { project: current.project, session });
  if (!to || !eligible.length) return false;
  const work = eligible.slice(0, 8).map(commit => `${commit.sha.slice(0, 7)}${commit.cards.length ? ` (${commit.cards.map(id => `#${id}`).join(", ")})` : ""}`).join(", ");
  ctx.hubSend(to, `Finished commits on ${session} are older than 3 hours and not on main yet: ${work}. Merge or harvest them.`, current.project);
  current.alerted = [...alerted, ...eligible.map(commit => commit.sha)].slice(-500);
  return true;
}

export function remindUnmerged(ctx) {
  let changed = false;
  for (const [session, peer] of Object.entries(ctx.state.peers)) {
    if (Array.isArray(peer.unmerged?.commits) && alertSeat(ctx, session, peer)) changed = true;
  }
  return changed;
}

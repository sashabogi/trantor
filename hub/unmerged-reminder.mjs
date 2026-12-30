import { drainMaintenance } from "./maintenance.mjs";
import { projectOrchestrator } from "./project-lead.mjs";

const STALE_MS = 3 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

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

function formatDuration(ms) {
  const totalMinutes = Math.max(0, Math.floor(ms / 60_000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  return days > 0 ? `${days}d ${hours}h` : `${hours}h ${minutes}m`;
}

function* alertSeatSteps(ctx, session, peer) {
  const current = peer.unmerged;
  const now = ctx.now();
  const stale = current.commits.filter(commit => commit.finished && !commit.wip && now - commit.committedAt >= STALE_MS);
  const eligible = [];
  for (const commit of stale) {
    let failing = false;
    for (const task of ctx.state.tasks) {
      yield;
      // Most retained cards are done or testing; neither can suppress this alert.
      if (task.project === current.project && checkFailing(task, commit.sha) && namesCommit(task, commit)) {
        failing = true;
        break;
      }
    }
    if (!failing) eligible.push(commit);
  }
  if (!eligible.length) {
    if (!current.episode) return false;
    delete current.episode;
    current.alerted = [];
    return true;
  }
  const episode = current.episode;
  const lastAlertAt = episode?.lastAlertAt || episode?.notifiedAt || 0;
  if (lastAlertAt) {
    const named = new Set(episode.namedShas || current.alerted || []);
    if (!eligible.some(commit => !named.has(commit.sha)) || now - lastAlertAt < DAY_MS) return false;
  }
  const to = projectOrchestrator(ctx, current.project, { except: session }).session;
  if (!to) return false;
  const oldestAt = Math.min(...eligible.map(commit => commit.committedAt));
  const duration = formatDuration(now - oldestAt);
  const work = eligible.map(commit => `${commit.sha.slice(0, 7)}${commit.cards.length ? ` (${commit.cards.map(id => `#${id}`).join(", ")})` : ""}`).join(", ");
  ctx.hubSend(to, `Finished commits on ${session} are older than 3 hours and not on main yet (waiting ${duration}): ${work}. Merge or harvest them.`, current.project);
  current.episode = { startedAt: episode?.startedAt || now, oldestAt, lastAlertAt: now, namedShas: eligible.map(commit => commit.sha) };
  current.alerted = [...new Set([...(current.alerted || []), ...eligible.map(commit => commit.sha)])].slice(-500);
  return true;
}

export function remindUnmerged(ctx) { return drainMaintenance(remindUnmergedSteps(ctx)); }

export function* remindUnmergedSteps(ctx) {
  let changed = false;
  for (const [session, peer] of Object.entries(ctx.state.peers)) {
    yield;
    if (Array.isArray(peer.unmerged?.commits) && (yield* alertSeatSteps(ctx, session, peer))) changed = true;
  }
  return changed;
}

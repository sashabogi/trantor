// The doctor under the monitoring doctrine (#15475): a standing condition is reported ONCE, with
// how long it has stood — never once per event. Both rows below turn a pile of repeated findings
// into state, so the one current problem stays visible.
import { asNumber, asRecord, asString } from "./decode.mjs";

// How long a duty-reach episode stays news. The hub escalates only ids younger than a day, so past
// this the doctor stops repeating a failure that has simply been standing.
export const DUTY_EPISODE_MS = 24 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;

export function standingAge(ms) {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (24 * 60))}d`;
}

// The projects with a session the fleet hub counts as online. null means the roster could not be
// read: unknown is never the same as "nobody is live".
export function liveProjects(roster) {
  const peers = asRecord(roster)?.peers;
  if (!Array.isArray(peers)) return null;
  const live = new Set();
  for (const entry of peers) {
    const peer = asRecord(entry);
    const project = peer ? asString(peer.project) : null;
    if (peer?.online === true && project) live.add(project);
  }
  return live;
}

// frozenProjects in the machine config is the operator's "this one is quiet on purpose".
export function pausedProjects(config) {
  const listed = asRecord(config)?.frozenProjects;
  return (Array.isArray(listed) ? listed : []).map(asString).filter(Boolean);
}

// One pass over the hub's duty-reach failures. `live` rows are red and say how long the episode has
// stood; `dormant` projects are named once, quietly; everything else has stopped being news.
export function dutyEpisodeRows({ failures, now = Date.now(), episodeMs = DUTY_EPISODE_MS, live = null, hasCheckout = () => false, paused = [] }) {
  const rows = { live: [], dormant: [], expired: 0 };
  for (const entry of Array.isArray(failures) ? failures : []) {
    const failure = asRecord(entry);
    const project = failure ? asString(failure.project) || "" : "";
    if (!failure || !project) continue;
    // A hub that predates the episode record stamps only the last report.
    const reportedAt = asNumber(failure.ts);
    const age = asNumber(failure.ageMs);
    const ageMs = Math.max(0, Number.isFinite(age) ? age : now - (Number.isFinite(reportedAt) ? reportedAt : now));
    // Paused on purpose is dormant whatever else is true of the project, and whatever its age.
    if (paused.includes(project)) { rows.dormant.push({ project, ageMs, paused: true }); continue; }
    // Dormant is proven by TWO absences, so an unreadable roster never talks the doctor out of a
    // real failure: with no roster only the age applies.
    if (live && !live.has(project) && !hasCheckout(project)) { rows.dormant.push({ project, ageMs, paused: false }); continue; }
    if (ageMs > episodeMs) { rows.expired++; continue; }
    const focusCard = asNumber(failure.focusCard);
    rows.live.push({
      project, ageMs,
      message: `${asString(failure.text) || `duty seat cannot reach project ${project}`} — failing for ${standingAge(ageMs)}`,
      fix: focusCard ? `open focus card #${focusCard} in ${project}` : `open the ${project} project board; no active focus card was found`,
    });
  }
  rows.dormant.sort((a, b) => b.ageMs - a.ageMs);
  return rows;
}

export function dormantLine(dormant) {
  const names = dormant.map(({ project, ageMs, paused }) => `${project} ${standingAge(ageMs)}${paused ? " (paused on purpose)" : ""}`).join(", ");
  const one = dormant.length === 1;
  return `${dormant.length} dormant project${one ? "" : "s"} (duty cannot reach ${one ? "it" : "them"}, which is not a failure — no live session and no checkout here, or paused on purpose in frozenProjects): ${names}`;
}

// Every identity with an orchestrator row and no checkout, on ONE line, each with the command that
// reclaims it — a rename is repaired by claiming the id inside the renamed checkout.
export function orphanLine(orphans, { pinned = [] } = {}) {
  const names = orphans.map(id => (pinned.includes(id) ? `${id} (pinned)` : id)).join(", ");
  const commands = orphans.map(id => `trantor project ${id}`).join("; ");
  const one = orphans.length === 1;
  return `${orphans.length} orphaned identit${one ? "y" : "ies"} (an orchestrator session row with no checkout on this machine carrying the id): ${names} — reclaim ${one ? "it" : "each"} inside its checkout, where the pin, board and orchestrator row then follow the id: ${commands}`;
}

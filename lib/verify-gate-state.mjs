import { questionRefs } from "./inbox-question.mjs";

const CLOSED = new Set(["done", "failed", "stale", "cancelled"]);
const IDLE_MS = 14 * 24 * 60 * 60 * 1000;

// This is a read projection only: an old gate stays open until someone resolves it.
export function verifyGateStale(gate, { cards = [], frozenProjects = [], projectMeta = {}, now = Date.now() } = {}) {
  if (gate.status !== "open") return null;
  const meta = projectMeta[gate.project];
  if (frozenProjects.includes(gate.project) || meta?.paused === true || meta?.phase === "paused") {
    return { reason: "project paused" };
  }
  const refs = gate.taskId ? [Number(gate.taskId)] : questionRefs({
    text: [gate.claim, gate.why, gate.howToVerify].filter(Boolean).join("\n"),
  });
  const linked = cards.filter(card => card.project === gate.project && refs.includes(card.id));
  if (refs.length > 0 && linked.length === refs.length && linked.every(card => CLOSED.has(card.status))) {
    return { reason: "card closed" };
  }
  const activity = Math.max(gate.ts || 0, gate.updated || 0, ...linked.map(card => card.updated || 0));
  if (activity > 0 && now - activity > IDLE_MS) return { reason: "no activity for 14 days" };
  return null;
}

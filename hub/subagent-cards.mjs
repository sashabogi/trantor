// Helpers whose start and stop pair by agent id leave one card per run. Keep one finished card per project and title.
const TOKENS = ["input", "output", "cacheWrite", "cacheRead"];
// A stale card can go back to doing when its owner returns, so only done counts as finished.
const finished = task => task?.source === "cc-subagent" && task.status === "done" && !(task._inflight > 0);

function merged(group) {
  const costs = group.map(t => t.costUsd).filter(usd => Number.isFinite(usd));
  const counted = group.filter(t => t.tokens);
  return {
    ...group[0],
    count: group.reduce((sum, t) => sum + (t.count || 1), 0),
    costUsd: costs.length ? +costs.reduce((sum, usd) => sum + usd, 0).toFixed(6) : null,
    tokens: counted.length
      ? Object.fromEntries(TOKENS.map(key => [key, counted.reduce((sum, t) => sum + (t.tokens[key] || 0), 0)])) : null,
    model: group.find(t => t.model)?.model || "",
    updated: Math.max(...group.map(t => t.updated || t.ts || 0)),
  };
}

// Kept cards are replaced, never edited in place: the last saved snapshot shares the old object.
export function mergeFinishedSubagents(state, subFp) {
  const groups = new Map();
  for (const task of state.tasks.filter(finished)) {
    const key = JSON.stringify([task.project, task._fp || subFp(task.title)]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(task);
  }
  const kept = new Map();
  const removed = new Set();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.id - b.id);
    kept.set(group[0].id, merged(group));
    for (const task of group.slice(1)) removed.add(task.id);
  }
  if (!removed.size) return 0;
  state.tasks = state.tasks.filter(t => !removed.has(t?.id)).map(t => kept.get(t?.id) ?? t);
  state.events = state.events.filter(e => !removed.has(e.taskId));
  return removed.size;
}

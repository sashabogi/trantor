// What a Claude session that cannot reach its API tells the phone (#18754). Every field is optional and
// comes from a desktop app of any age: a value of another shape is left out, never refused.
const CAUSES = new Set(["connection", "overloaded", "limit", "server", "unknown"]);
const LEFT_QUEUE = new Set(["delivered", "taken_back"]);
const TRIES_MAX = 1000;
const isCount = value => Number.isInteger(value) && value >= 1 && value <= TRIES_MAX;

export function retryMeta(meta) {
  const { cause, attempt, of } = meta.retry || {};
  const known = !!meta.working && CAUSES.has(cause) && isCount(attempt) && isCount(of);
  const clean = { retry: known ? { cause, attempt, of } : null };
  if (Number.isSafeInteger(meta.turnStarted) && meta.turnStarted > 0) clean.turnStarted = meta.turnStarted;
  return clean;
}

export function retryTurn(turn) {
  const clean = {};
  if (turn.from_queue === true) clean.from_queue = true;
  if (CAUSES.has(turn.gave_up)) clean.gave_up = turn.gave_up;
  return clean;
}

// A marker that a message left the queue. Without a known `tool` it reads as taken into the running turn.
export function queueMarker(block) {
  if (block?.kind !== "dequeue" || LEFT_QUEUE.has(block.tool)) return block;
  const { tool: _unknown, ...taken } = block;
  return taken;
}

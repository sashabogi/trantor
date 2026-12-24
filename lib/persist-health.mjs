// Persistence is a standing health condition, not a stream of retry errors. This tracker keeps the
// retry schedule and the operator-facing state together so they cannot disagree.
export const PERSIST_RETRY_BASE_MS = 1000;
export const PERSIST_RETRY_MAX_MS = 60_000;
export const PERSIST_LOG_INTERVAL_MS = 60_000;
export const PERSIST_STUCK_MS = 10_000;

const positive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export function createPersistHealth(options = {}) {
  const baseMs = positive(options.baseMs, PERSIST_RETRY_BASE_MS);
  const maxMs = Math.max(baseMs, positive(options.maxMs, PERSIST_RETRY_MAX_MS));
  const logIntervalMs = positive(options.logIntervalMs, PERSIST_LOG_INTERVAL_MS);
  let failedAt = 0;
  let lastError = "";
  let retries = 0;
  let retryMs = baseMs;
  let nextAttemptAt = 0;
  let lastLogAt = -Infinity;
  let startedAt = 0;
  let open = "";   // why nobody knows yet whether the running save went through

  const view = (at = Date.now()) => {
    const running = startedAt ? Math.max(0, Number(at) - startedAt) : 0;
    const stuck = !!open || running >= PERSIST_STUCK_MS;
    return {
      ok: retries === 0 && !stuck,
      failingSinceMs: retries ? Math.max(0, Number(at) - failedAt) : stuck ? Math.max(1, running) : 0,
      lastError: open || (stuck ? `a save has been waiting for the database for ${Math.round(running / 1000)} s` : lastError),
      retries,
    };
  };

  return {
    started(at = Date.now()) { startedAt = Number(at); },
    unknown(why) { open = why; },
    canAttempt(at = Date.now()) {
      return retries === 0 || Number(at) >= nextAttemptAt;
    },
    failed(error, at = Date.now()) {
      const when = Number(at);
      startedAt = 0;
      open = "";
      if (retries === 0) failedAt = when;
      retries += 1;
      lastError = String(error?.message || error || "persist failed").replace(/\u0000/g, "").replace(/\s+/g, " ").slice(0, 500);
      const delayMs = retryMs;
      nextAttemptAt = when + delayMs;
      retryMs = Math.min(maxMs, retryMs * 2);
      const shouldLog = when - lastLogAt >= logIntervalMs;
      if (shouldLog) lastLogAt = when;
      return { delayMs, shouldLog, health: view(when) };
    },
    succeeded() {
      startedAt = 0;
      open = "";
      failedAt = 0;
      lastError = "";
      retries = 0;
      retryMs = baseMs;
      nextAttemptAt = 0;
      lastLogAt = -Infinity;
    },
    view,
  };
}

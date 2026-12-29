import { monitorEventLoopDelay } from "node:perf_hooks";

// Long-lived by design (long-poll, SSE): never "slow", and never the cause of a stall.
const LONG_LIVED = new Set(["/poll", "/stream"]);

const clean = value => String(value || "unknown").replace(/[\r\n]/g, " ").slice(0, 160);

export function createHubDiagnostics({
  lagThresholdMs = 500,
  slowRequestThresholdMs = 1000,
  sampleIntervalMs = 100,
  logIntervalMs = 1000,
  now = Date.now,
  log = line => process.stdout.write(`${line}\n`),
  histogram = null,
} = {}) {
  const delay = histogram || monitorEventLoopDelay({ resolution: 20 });
  const inFlight = new Map();
  let lastStep = null;
  let slowestSync = null;
  let lastLagLog = -Infinity;
  let lastSlowLog = -Infinity;
  let timer = null;

  const recordStep = (name, bytes) => {
    lastStep = { name: clean(name), bytes: Math.max(0, Number(bytes) || 0), at: now() };
  };

  const checkLag = () => {
    const work = slowestSync;
    slowestSync = null;
    const durationMs = delay.max / 1e6;
    delay.reset();
    const at = now();
    const requests = [...inFlight.values()];
    for (const [req, detail] of inFlight) if (detail.endedAt) inFlight.delete(req);
    if (durationMs <= lagThresholdMs || at - lastLagLog < logIntervalMs) return;
    lastLagLog = at;
    const routes = requests
      .map(req => `${req.method} ${req.path} (${Math.max(0, Math.round((req.endedAt || at) - req.startedAt))}ms)`)
      .slice(0, 3)
      .join(", ");
    const step = lastStep
      ? `${lastStep.name} bytes=${lastStep.bytes} age=${Math.max(0, at - lastStep.at)}ms`
      : "none";
    log(`[trantor] event-loop stall ${Math.round(durationMs)}ms (>${lagThresholdMs}ms); inFlight=${routes || "none"}; lastStep=${step}; slowestSync=${work ? `${work.name} ${Math.round(work.durationMs)}ms bytes=${work.bytes}` : "none"}`);
  };

  return {
    recordStep,
    recordDuration(name, durationMs, bytes = 0) {
      if (!slowestSync || durationMs > slowestSync.durationMs) {
        slowestSync = { name: clean(name), durationMs, bytes: Math.max(0, Number(bytes) || 0) };
      }
    },
    checkLag,
    beginRequest(req) {
      let path = "unknown";
      try { path = new URL(req.url, "http://x").pathname; } catch {}
      if (LONG_LIVED.has(path)) return;
      const key = String(req.headers?.["x-trantor-pubkey"] || "").slice(0, 8);
      const who = clean(`${req.socket?.remoteAddress || "unknown"}${key ? ` key:${key}` : ""}`);
      inFlight.set(req, { method: clean(req.method), path: clean(path), who, startedAt: now() });
    },
    endRequest(req, res) {
      const detail = inFlight.get(req);
      if (!detail) return;
      const endedAt = now();
      detail.endedAt = endedAt;
      const durationMs = endedAt - detail.startedAt;
      if (durationMs > slowRequestThresholdMs && endedAt - lastSlowLog >= logIntervalMs) {
        lastSlowLog = endedAt;
        const bodyBytes = Math.max(0, Number(req._bodyBytes ?? req.headers?.["content-length"]) || 0);
        log(`[trantor] slow request ${detail.method} ${detail.path} ${Math.round(durationMs)}ms (>${slowRequestThresholdMs}ms) body=${bodyBytes}B status=${res?.statusCode || 0} from=${detail.who}`);
      }
    },
    start() {
      if (timer) return;
      delay.enable();
      timer = setInterval(checkLag, sampleIntervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      delay.disable();
    },
  };
}

export function measureSync(diagnostics, name, operation, bytes = 0) {
  if (!diagnostics) return operation();
  diagnostics.recordStep(name, bytes);
  const started = performance.now();
  try { return operation(); }
  finally { diagnostics.recordDuration?.(name, performance.now() - started, bytes); }
}
